// The whole engine in random use. At the end this PC has what the server has, and no text is lost. A failure
// names its seed.
import { afterEach, describe, expect, it } from 'vitest';
import type { ApplyActionRes, ComposeDraft, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { PLUGINS_NO_CONDSTORE, rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { random } from '../fakes/random';

let imap: FakeImapServer | null = null;
const open: Harness[] = [];
async function closeAll(): Promise<void> {
  for (const h of open.splice(0)) await h.cleanup().catch(() => undefined);
  await imap?.close().catch(() => undefined);
  imap = null;
}
afterEach(closeAll);

const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
const call = <T>(h: Harness, ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const midOf = (raw: unknown) => /^Message-ID:\s*(<[^>]+>)/im.exec(String(raw))![1]!;
const FOLDERS = ['INBOX', 'Archive', 'Trash'];

async function pc(gapCheckDelayMs = 5): Promise<{ h: Harness; acc: string }> {
  const h = await createHarness(imap!, { gapCheckDelayMs }); // the check for missing mail runs all the time
  open.push(h);
  h.engine.ctx.gapPauseMs = 0;
  h.engine.ctx.draftPushDelayMs = 0;
  h.engine.ctx.draftRetryMs = 50;
  const acc = (await h.addAccount()).id;
  await waitForInboxCursors(h, [acc]);
  await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
  await waitFor('synced', () => FOLDERS.concat('Drafts').every((p) => h.engine.ctx.folders.row(h.folderByPath(acc, p).id)!.uidnext !== null));
  return { h, acc };
}

async function useMail(seed: number, plugins?: string[]): Promise<void> {
  const r = random(seed);
  let n = 0;
  const mail = () => ({ raw: rawMessage({ subject: `S${++n}`, messageId: `<s${n}@x>` }) });
  imap = await startFakeImap({ plugins, inbox: Array.from({ length: 8 }, mail) });
  const { h, acc } = await pc(1);
  const db = h.engine.ctx.db;
  const inbox = h.folderByPath(acc, 'INBOX').id;
  const pick = <T>(list: T[]): T | undefined => list[Math.floor(r() * list.length)];
  const local = () =>
    db
      .prepare('SELECT f.path || \' \' || m.uid || \' \' || m.message_id FROM message m JOIN folder f ON f.id = m.folder_id WHERE m.flag_deleted = 0 ORDER BY 1')
      .pluck()
      .all() as string[];
  const server = () => FOLDERS.flatMap((p) => imap!.mailbox(p).messages.map((m) => `${p} ${m.uid} ${midOf(m.raw)}`)).sort();
  const undo: string[] = [];
  const act = async (type: 'archive' | 'delete') => {
    const m = pick(h.inboxMessages(acc));
    if (!m) return;
    // The server is slow at times: the change waits, and the server still has the mail where it was.
    if (r() < 0.7) setTimeout(imap!.holdCommands(['UID MOVE']).release, 50 + r() * 100);
    const res = await call<ApplyActionRes>(h, 'messages.apply', { messageIds: [m.id], action: { type } });
    if (res.undoToken) undo.push(res.undoToken);
  };
  for (let i = 0; i < 25; i++) {
    const what = r();
    if (what < 0.2) imap.deliver('INBOX', mail());
    else if (what < 0.4) await act('archive');
    else if (what < 0.55) await act('delete');
    else if (what < 0.7 && undo.length > 0) await call(h, 'messages.undo', { undoToken: undo.pop()! }).catch(() => undefined); // (gone meanwhile)
    else if (what < 0.8) {
      // A second device.
      const uid = pick(imap.mailbox('INBOX').messages)?.uid;
      if (uid !== undefined && r() < 0.5) await imap.expunge('INBOX', uid);
      else if (uid !== undefined) {
        await imap.withClient(async (c) => {
          await c.mailboxOpen('INBOX');
          await c.messageMove(String(uid), 'Archive', { uid: true });
        });
      }
    } else if (what < 0.9) {
      // Rows that are lost without a trace.
      const row = pick(h.engine.ctx.messages.serverRows(inbox));
      if (row && h.engine.ctx.pendingOps!.count(acc) === 0) h.engine.ctx.messages.deleteById(row.id);
    } else await call(h, 'sync.folder', { folderId: inbox });
    // Every folder is to be compared again.
    db.prepare("DELETE FROM kv WHERE k LIKE 'gap_check:%'").run();
    void h.engine.sessions.get(acc).syncFolderById(inbox).catch(() => undefined);
    await quiet(r() * 80);
    // A mail that is on its way out of the Inbox is not listed there again.
    const twice = db
      .prepare('SELECT message_id FROM message WHERE uid <= 0 AND folder_id <> @inbox AND message_id IN (SELECT message_id FROM message WHERE folder_id = @inbox)')
      .pluck()
      .all({ inbox });
    expect(twice, `seed ${seed}`).toEqual([]);
  }
  await h.engine.actions.drain();
  const same = async () => {
    for (const p of FOLDERS) await call(h, 'sync.folder', { folderId: h.folderByPath(acc, p).id });
    return JSON.stringify(local()) === JSON.stringify(server());
  };
  await waitFor(`seed ${seed}: the same as on the server`, same, 6000).catch(() => undefined);
  expect(local(), `seed ${seed}`).toEqual(server());
  await closeAll();
}

/** Two PCs have one draft open and save texts of the same length, often in the same second. */
async function useDrafts(seed: number): Promise<void> {
  const r = random(seed);
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'Hello', messageId: '<hello@x>' }) }] });
  const drafts = () => imap!.mailbox('Drafts').messages.map((m) => /TEXT-[AB]\d\d/.exec(String(m.raw))?.[0]).sort();
  const a = await pc();
  const b = await pc();
  const req = (d: ComposeDraft, acc: string, text: string): SendReq => ({ draftId: d.draftId, accountId: acc, to: [], cc: [], bcc: [], subject: 'Subject', html: `<p>${text}</p>`, attachmentTokens: [] });
  const last = { a: 'TEXT-A00', b: '' };
  const da = await call<ComposeDraft>(a.h, 'compose.prepare', { mode: 'new', accountId: a.acc });
  await call(a.h, 'compose.saveDraft', req(da, a.acc, last.a));
  await waitFor('uploaded', () => drafts().length === 1);
  await a.h.engine.compose.drain();
  const folder = (p: { h: Harness; acc: string }) => p.h.folderByPath(p.acc, 'Drafts').id;
  const sync = (p: { h: Harness; acc: string }) => p.h.engine.sessions.get(p.acc).syncFolderById(folder(p));
  await sync(b);
  const db = await call<ComposeDraft>(b.h, 'compose.prepare', { mode: 'new', draftMessageId: b.h.folderMessages(folder(b))[0]!.id });
  let n = 10;
  const saveA = () => call(a.h, 'compose.saveDraft', req(da, a.acc, (last.a = `TEXT-A${n++}`)));
  const saveB = () => call(b.h, 'compose.saveDraft', req(db, b.acc, (last.b = `TEXT-B${n++}`)));
  for (let i = 0; i < 12; i++) {
    const what = r();
    if (what < 0.35) await saveA();
    else if (what < 0.7) await saveB();
    else if (what < 0.85) await sync(a);
    else await sync(b);
    await quiet(r() * 60);
  }
  await saveA();
  await saveB();
  const both = () => [last.a, last.b].every((t) => drafts().includes(t));
  await waitFor(`seed ${seed}: both last texts are on the server`, both, 6000).catch(() => undefined);
  await a.h.engine.compose.drain();
  await b.h.engine.compose.drain();
  await quiet(200);
  expect(drafts(), `seed ${seed}`).toEqual(expect.arrayContaining([last.a, last.b]));
  for (const p of [a, b]) {
    await waitFor(`seed ${seed}: every draft is listed`, async () => {
      await sync(p);
      return p.h.folderMessages(folder(p)).length === drafts().length;
    }, 6000);
  }
  await closeAll();
}

describe('random use', () => {
  it('archive, delete, undo, a second device and lost rows, while the check for missing mail runs', async () => {
    for (let seed = 1; seed <= 8; seed++) await useMail(seed, seed % 2 ? undefined : PLUGINS_NO_CONDSTORE);
  }, 120_000);

  it('two PCs save the same draft with texts of the same length: the last text of both stays', async () => {
    for (let seed = 1; seed <= 6; seed++) await useDrafts(seed);
  }, 120_000);
});
