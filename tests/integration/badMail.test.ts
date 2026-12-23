// One mail that the server refuses to give out, with the real IMAP library: the folder goes on without it. And
// a pinned row whose place on the server is not known can still be opened and deleted.
import { afterEach, describe, expect, it } from 'vitest';
import type { MessageBody } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let imap: FakeImapServer | null = null;
let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  await imap?.close().catch(() => undefined);
  h = imap = null;
});
const mail = (n: number) => ({ raw: rawMessage({ subject: `M${n}`, messageId: `<m${n}@x>`, text: `text ${n}` }) });

/** Every FETCH of headers that covers this UID is answered with NO, as Gmail and Exchange do. */
function refuse(uid: number, on: () => boolean = () => true): void {
  const covers = (set: string) =>
    set.split(',').some((p) => {
      const [a, b] = p.split(':').map((x) => (x === '*' ? Infinity : Number(x)));
      return uid >= a! && uid <= (b ?? a!);
    });
  const original = imap!.raw.getCommandHandler('UID FETCH');
  if (!original) throw new Error('no UID FETCH');
  imap!.raw.setCommandHandler('UID FETCH', (conn, parsed, data, callback) => {
    const p = parsed as { tag: string; attributes?: { value?: unknown }[] };
    if (!covers(String(p.attributes?.[0]?.value)) || !JSON.stringify(p.attributes).includes('ENVELOPE') || !on()) return original(conn, parsed, data, callback);
    conn.send({ tag: p.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'Some messages could not be FETCHed (Failure)' }] }, 'REFUSED', parsed, data);
    callback();
  });
}

describe('one mail that the server refuses to give out', () => {
  it('the first sync ends by itself without it, and new mail comes in', async () => {
    imap = await startFakeImap({ inbox: [1, 2, 3, 4].map(mail) });
    refuse(2);
    h = await createHarness(imap, { connTimings: { recheckMs: [50] } });
    const acc = await h.addAccount();
    const subjects = () => h!.inboxMessages(acc.id).map((m) => m.subject).sort();
    await waitFor('the others', () => subjects().join() === 'M1,M3,M4', 20_000);
    await waitFor('first sync done', () => h!.engine.ctx.folders.rowByRole(acc.id, 'inbox')!.uidnext === 5);
    imap.deliver('INBOX', mail(5));
    await waitFor('new mail', () => subjects().includes('M5'), 20_000);
  });

  it('refused in a later sync: the mail around it comes in', async () => {
    imap = await startFakeImap({ inbox: [mail(1)] });
    refuse(3);
    h = await createHarness(imap, { connTimings: { recheckMs: [50] } });
    const acc = await h.addAccount();
    const inbox = await waitFor('synced', () => {
      const f = h!.engine.ctx.folders.rowByRole(acc.id, 'inbox');
      return f?.uidnext ? f : null;
    });
    for (const n of [2, 3, 4]) imap.deliver('INBOX', mail(n));
    await waitFor('the others', async () => {
      await h!.engine.handle('sync.folder', { folderId: inbox.id }).catch(() => undefined);
      return h!.inboxMessages(acc.id).length === 3;
    }, 20_000);
    expect(h.inboxMessages(acc.id).map((m) => m.subject).sort()).toEqual(['M1', 'M2', 'M4']);
  });
});

describe('a server that refuses new mail for a short time', () => {
  const told = () => h!.eventsOfType('notify:newMail').flatMap((e) => e.messages.map((m) => m.subject));

  it('the mail comes in soon after, with rules and a notification', async () => {
    imap = await startFakeImap({ inbox: [mail(1)] });
    h = await createHarness(imap, { connTimings: { recheckMs: [40, 80] } });
    const acc = await h.addAccount();
    await waitFor('synced', () => h!.engine.sessions.statuses()[0]?.state === 'online' && h!.engine.ctx.folders.rowByRole(acc.id, 'inbox')?.uidnext);
    // More often than the three tries after which the folder went on without the mail for hours.
    let left = 12;
    refuse(2, () => left-- > 0);
    imap.deliver('INBOX', mail(2));
    await waitFor('announced', () => told().length > 0, 10_000);
    expect(told()).toEqual(['M2']);
    const row = h.engine.ctx.db.prepare("SELECT rules_done FROM message WHERE subject = 'M2'").get();
    expect(row).toEqual({ rules_done: 1 });
  });

  it('good mail next to a refused one is announced at once', async () => {
    imap = await startFakeImap({ inbox: [mail(1)] });
    h = await createHarness(imap);
    const acc = await h.addAccount();
    await waitFor('synced', () => h!.engine.sessions.statuses()[0]?.state === 'online' && h!.engine.ctx.folders.rowByRole(acc.id, 'inbox')?.uidnext);
    refuse(3);
    imap.deliver('INBOX', mail(2));
    imap.deliver('INBOX', mail(3));
    await waitFor('announced', () => told().length > 0, 10_000);
    expect(told()).toEqual(['M2']);
  });
});

it('a pinned row without a place on the server is opened and deleted by its Message-ID', async () => {
  imap = await startFakeImap({ inbox: [1, 2].map(mail) });
  h = await createHarness(imap);
  const acc = await h.addAccount();
  await waitFor('mail', () => h!.inboxMessages(acc.id).length === 2 && h!.engine.sessions.statuses()[0]?.state === 'online');
  await waitFor('trash', () => h!.engine.ctx.folders.rowByRole(acc.id, 'trash')?.uidnext);
  const id = h.inboxMessages(acc.id).find((m) => m.subject === 'M1')!.id;
  h.engine.ctx.db.prepare('UPDATE message SET uid = -id, pinned_at = 5 WHERE id = ?').run(id);
  const body = (await h.engine.handle('messages.get', { messageId: id })) as MessageBody;
  expect(body.text).toContain('text 1');
  await h.engine.handle('messages.apply', { messageIds: [id], action: { type: 'delete' } });
  await h.engine.actions.drain();
  await waitFor('in Trash on the server', () => imap!.mailbox('Trash').messages.length === 1);
  expect(imap.mailbox('INBOX').messages).toHaveLength(1);
  expect(h.inboxMessages(acc.id).map((m) => m.subject)).toEqual(['M2']);
});
