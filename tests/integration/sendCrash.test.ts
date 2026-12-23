// A normal send goes out exactly once, or the user is told that it may have gone out. The engine runs in
// its own process that is really killed between two steps of a send; then a new engine starts on the same
// data folder. The mail servers are the in-process fakes, so what was delivered is known for certain.
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { SendPoint } from '../../src/engine/context';
import type { ComposeDraft, OutboxItem, SendReq } from '../../src/shared/ipc';
import { BUILD_MS, bundled, startCrashEngine, type CrashEngine } from '../fakes/crashEngine';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpOptions, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
let child: CrashEngine | null = null;
const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(async () => {
  child?.kill();
  await child?.gone;
  child = null;
  for (const h of harnesses.splice(0)) await h.cleanup();
  await imap?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  imap = smtp = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const call = <T>(h: Harness, ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const midOf = (raw: unknown) => /^Message-ID:\s*(<[^>]+>)/im.exec(String(raw))![1]!;
const quiet = (ms = 400) => new Promise((r) => setTimeout(r, ms));

interface World {
  dir: string;
  secrets: Map<string, string>;
  accountId: string;
  sourceId: number;
}

/** An account that is synced, with one mail to answer. The engine that made it is closed again. */
async function world(account: Record<string, unknown> = {}, smtpOptions: FakeSmtpOptions = {}): Promise<World> {
  imap = await startFakeImap({
    inbox: [{ raw: rawMessage({ subject: 'Lunch?', messageId: '<lunch@fake.test>', from: 'Alice <alice@example.com>' }) }],
  });
  smtp = await startFakeSmtp(smtpOptions);
  const dir = await mkdtemp(join(tmpdir(), 'letterdock-crash-'));
  dirs.push(dir);
  const secrets = new Map<string, string>();
  const h = await createHarness(imap, { smtp, dbFile: join(dir, 'mail.db'), dataDir: dir, secrets });
  const acc = await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security }, ...account });
  await waitFor('synced', () => h.inboxMessages(acc.id).length === 1);
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(acc.id, 'sent') && h.engine.ctx.folders.rowByRole(acc.id, 'drafts'));
  const sourceId = h.inboxMessages(acc.id)[0]!.id;
  await h.engine.shutdown();
  return { dir, secrets, accountId: acc.id, sourceId };
}

const startChild = async (w: World, crashAt?: SendPoint, undoSendDelayMs = 0) =>
  (child = await startCrashEngine({
    dataDir: w.dir,
    passwords: Object.fromEntries(w.secrets),
    imapCa: imap!.ca,
    smtpCa: smtp!.ca,
    crashAt,
    undoSendDelayMs,
  }));

/** Answer the mail: the draft is saved (also on the server) and then sent. */
async function reply(c: CrashEngine, w: World, attachBytes = 0): Promise<SendReq> {
  const d = await c.call<ComposeDraft>('compose.prepare', { mode: 'reply', sourceMessageId: w.sourceId });
  const req: SendReq = {
    draftId: d.draftId,
    accountId: d.accountId,
    to: d.to,
    cc: [],
    bcc: [],
    subject: d.subject,
    html: '<p>Yes!</p>',
    attachmentTokens: [],
  };
  if (attachBytes > 0) {
    const data = new Uint8Array(randomBytes(attachBytes));
    const a = await c.call<{ tokenId: string }>('compose.attachData', { filename: 'big.bin', contentType: 'application/octet-stream', data });
    req.attachmentTokens = [a.tokenId];
  }
  await c.call('compose.saveDraft', req);
  await waitFor('draft on the server', () => imap!.mailbox('Drafts').messages.length === 1);
  void c.call('compose.send', req);
  return req;
}

async function restart(w: World): Promise<Harness> {
  const h = await createHarness(imap!, { smtp: smtp!, dbFile: join(w.dir, 'mail.db'), dataDir: w.dir, secrets: w.secrets });
  harnesses.push(h);
  h.engine.ctx.sentCheckDelaysMs = [0, 100, 100];
  h.engine.start();
  return h;
}

const online = (h: Harness) => waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
const outbox = (h: Harness) => call<OutboxItem[]>(h, 'outbox.list');
const outboxRows = (h: Harness) => (h.engine.ctx.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n;

/** The end state of every message that was sent: delivered once, one copy in Sent, no draft, marked as answered. */
async function expectFinished(h: Harness, w: World, deliveries = 1): Promise<void> {
  await waitFor('follow-up work done', () => outboxRows(h) === 0);
  await waitFor('server draft gone', () => imap!.mailbox('Drafts').messages.length === 0);
  await quiet();
  expect(smtp!.mails).toHaveLength(deliveries);
  expect(imap!.mailbox('Sent').messages).toHaveLength(1);
  expect(h.folderMessages(h.folderByRole(w.accountId, 'drafts').id)).toHaveLength(0);
  expect(h.engine.ctx.messages.row(w.sourceId)!.flag_answered).toBe(1);
  expect(await outbox(h)).toEqual([]);
  expect(await readdir(join(w.dir, 'outbox'))).toEqual([]);
}

describe('killed between two steps of a send', () => {
  beforeAll(bundled, BUILD_MS);

  it('(this test itself: when the process ends by itself, a call says so at once, with what it wrote)', async () => {
    const c = await startChild(await world());
    const open = expect(c.call('compose.prepare', { mode: 'new' })).rejects.toThrow('the engine process ended');
    process.kill(c.pid, 'SIGKILL');
    await open;
    await expect(c.call('compose.prepare', { mode: 'new' })).rejects.toThrow('the engine process ended');
  });

  it('before the connection: sent after the restart, once', async () => {
    const w = await world();
    await reply(await startChild(w, 'beforeConnect'), w);
    await child!.gone;
    expect(smtp!.mails).toHaveLength(0);
    await expectFinished(await restart(w), w);
  });

  it('in the middle of the message: the server has nothing, so it is sent after the restart, once', async () => {
    const w = await world();
    // The server cuts the connection inside the message; the engine is killed while it waits to try again.
    smtp!.nextData('dropInData');
    const c = await startChild(w);
    await reply(c, w, 6_000_000); // big enough that its end is far away when the connection breaks
    await waitFor('refused try', async () => (await c.call<OutboxItem[]>('outbox.list'))[0]?.attempts === 1);
    c.kill();
    await c.gone;
    expect(smtp!.mails).toHaveLength(0);
    const h = await restart(w);
    await online(h);
    expect((await outbox(h))[0]).toMatchObject({ state: 'queued', attempts: 1 });
    await call(h, 'outbox.retry', { outboxId: (await outbox(h))[0]!.id });
    await expectFinished(h, w);
  });

  it('right before the end of the message: nothing was delivered, the user decides, "Send again" sends once', async () => {
    const w = await world();
    await reply(await startChild(w, 'handedOver'), w);
    await child!.gone;
    const h = await restart(w);
    await online(h);
    await quiet();
    expect(smtp!.mails).toHaveLength(0); // nothing is sent behind the user's back
    const [item] = await outbox(h);
    expect(item).toMatchObject({ state: 'failed', maybeSent: true, lastError: expect.stringContaining('closed before') });
    expect(h.eventsOfType('send:result')[0]).toMatchObject({ ok: false, maybeSent: true });
    await call(h, 'outbox.retry', { outboxId: item!.id });
    await expectFinished(h, w);
  });

  it('the server has it but never answered: not sent again, "It was sent" finishes it', async () => {
    const w = await world();
    smtp!.nextData('acceptThenHold');
    const c = await startChild(w);
    await reply(c, w);
    await waitFor('delivered', () => smtp!.mails.length === 1);
    c.kill();
    await c.gone;
    const h = await restart(w);
    await online(h);
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
    const [item] = await outbox(h);
    expect(item).toMatchObject({ state: 'failed', maybeSent: true });
    await call(h, 'outbox.markSent', { outboxId: item!.id });
    await expectFinished(h, w);
    // One Message-ID from the first try to the copy in Sent.
    expect(midOf(imap!.mailbox('Sent').messages[0]!.raw)).toBe(midOf(smtp!.mails[0]!.raw));
  });

  it('the server said yes, but that was not written down yet: not sent again, the user is told', async () => {
    const w = await world();
    await reply(await startChild(w, 'accepted'), w);
    await child!.gone;
    expect(smtp!.mails).toHaveLength(1);
    const h = await restart(w);
    await online(h);
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
    expect((await outbox(h))[0]).toMatchObject({ maybeSent: true });
  });

  it('the same with a server that files sent mail itself: found in Sent, finished without a question', async () => {
    const w = await world();
    await reply(await startChild(w, 'accepted'), w);
    await child!.gone;
    imap!.deliver('Sent', { raw: smtp!.mails[0]!.raw.toString('utf8'), flags: ['\\Seen'] });
    await expectFinished(await restart(w), w);
  });

  for (const point of ['marked', 'settled'] as const) {
    it(`after "accepted" was written down (${point}): the rest is done after the restart, no second mail`, async () => {
      const w = await world();
      await reply(await startChild(w, point), w);
      await child!.gone;
      expect(smtp!.mails).toHaveLength(1);
      const h = await restart(w);
      expect(await outbox(h)).toEqual([]); // it was sent: never shown as waiting
      await expectFinished(h, w);
      const sent = h.engine.ctx.db.prepare("SELECT sent_count AS sent FROM contact WHERE address = 'alice@example.com'").get() as { sent: number };
      expect(sent.sent).toBe(1); // counted once
    });
  }

  for (const stored of [true, false]) {
    it(`while the copy goes to Sent (the server ${stored ? 'kept' : 'did not keep'} it): exactly one copy`, async () => {
      const w = await world();
      const isSent = (p: { attributes?: { value?: unknown }[] }) => String(p.attributes?.[0]?.value) === 'Sent';
      const hold = imap!.holdCommands(['APPEND'], isSent);
      const c = await startChild(w);
      await reply(c, w);
      await waitFor('copy on its way', () => hold.held() === 1);
      c.kill();
      await c.gone;
      if (stored) hold.release();
      else imap!.allowCommands();
      await waitFor('server state', () => imap!.mailbox('Sent').messages.length === (stored ? 1 : 0));
      await expectFinished(await restart(w), w);
    });
  }

  it('while the draft is deleted on the server: it is gone after the restart', async () => {
    const w = await world();
    const c = await startChild(w);
    const isDelete = () => true;
    const d = await c.call<ComposeDraft>('compose.prepare', { mode: 'reply', sourceMessageId: w.sourceId });
    const req = { draftId: d.draftId, accountId: d.accountId, to: d.to, cc: [], bcc: [], subject: d.subject, html: '<p>x</p>', attachmentTokens: [] };
    await c.call('compose.saveDraft', req);
    await waitFor('draft on the server', () => imap!.mailbox('Drafts').messages.length === 1);
    const hold = imap!.holdCommands(['UID STORE'], isDelete);
    void c.call('compose.send', req);
    await waitFor('delete on its way', () => hold.held() >= 1);
    c.kill();
    await c.gone;
    imap!.allowCommands();
    expect(imap!.mailbox('Drafts').messages).toHaveLength(1);
    await expectFinished(await restart(w), w);
  });

  it('refused addresses are still reported when the app died before it could say so', async () => {
    const w = await world({}, { rejectRcpt: ['bad@example.com'] });
    const c = await startChild(w, 'marked');
    const d = await c.call<ComposeDraft>('compose.prepare', { mode: 'new', accountId: w.accountId });
    void c.call('compose.send', { draftId: d.draftId, accountId: w.accountId, to: [{ address: 'ok@example.com' }, { address: 'bad@example.com' }], cc: [], bcc: [], subject: 'Two', html: '<p>x</p>', attachmentTokens: [] });
    await c.gone;
    const h = await restart(w);
    const r = await waitFor('told', () => h.eventsOfType('send:result')[0]);
    expect(r).toMatchObject({ ok: true, error: { message: expect.stringContaining('bad@example.com') } });
    await waitFor('finished', () => outboxRows(h) === 0);
    expect(smtp!.mails).toHaveLength(1);
  });

  it('inside the undo delay: sent after the restart, once', async () => {
    const w = await world();
    const c = await startChild(w, undefined, 60_000);
    await reply(c, w);
    await waitFor('queued', async () => (await c.call<OutboxItem[]>('outbox.list')).length === 1);
    c.kill();
    await c.gone;
    const h = await restart(w);
    expect((await outbox(h))[0]).toMatchObject({ state: 'queued', attempts: 0 });
    // The delay is over (its end is a fixed time): go.
    await call(h, 'outbox.retry', { outboxId: (await outbox(h))[0]!.id });
    await expectFinished(h, w);
  });
});
