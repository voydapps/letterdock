// A sync or background job whose connection gave nothing for a long time is ended when the user clicks, and is done
// again. What it had noted before that must not make the second run skip something.
import { afterEach, expect, it } from 'vitest';
import { fetchMails } from '../../src/engine/imap/findByMessageId';
import { mailId } from '../../src/engine/messages/identity';
import type { SyncResult } from '../../src/engine/imap/syncFolder';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { PLUGINS_GMAIL, rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';

let imap: FakeImapServer;
let h: Harness;
let acc: string;
let clicking: ReturnType<typeof setInterval> | null = null;
afterEach(async () => {
  if (clicking) clearInterval(clicking);
  clicking = null;
  await h.cleanup();
  await imap.close();
});

const mail = (n: number, hoursOld = 1) => {
  const date = new Date(Date.now() - hoursOld * 3_600_000 - n * 1000);
  return { raw: rawMessage({ subject: `M${n}`, messageId: `<m${n}@x>`, text: `body of ${n}`, date }), internaldate: date, gmThrid: String(1000 + n) };
};
const db = () => h.engine.ctx.db;
const count = (sql: string) => db().prepare(sql).pluck().get() as number;
const session = () => h.engine.sessions.get(acc);
const inboxId = () => h.folderByRole(acc, 'inbox').id;

async function boot(o: FakeImapOptions, ready = true) {
  imap = await startFakeImap(o);
  h = await createHarness(imap, {
    connTimings: { openSilenceMs: 100, aliveTimeoutMs: 400, watchdogTimeoutMs: 2000, readSilenceMs: 300, backgroundLongMs: 100, workSilenceMs: 60_000 },
  });
  h.settings.maxWorkConnectionsPerAccount = 1;
  if (ready) await add();
}
async function add() {
  acc = (await h.addAccount()).id;
  await waitForInboxCursors(h, [acc]);
  await waitFor('every folder', () => h.engine.ctx.folders.rowsForAccount(acc).every((f) => f.selectable !== 1 || f.uidnext !== null));
  await waitFor('online', () => session().getStatus().state === 'online');
}
/** The next command that fits (or the next `times`) gets no answer. The user clicks all the time, so its job is ended and done again. */
function loseOne(command: string, fits: (words: string) => boolean = () => true, times = 1) {
  const real = imap.raw.getCommandHandler(command);
  if (!real) throw new Error(`no ${command}`);
  const lost = { n: 0 };
  imap.raw.setCommandHandler(command, (c, parsed, data, callback) => {
    if (lost.n < times && fits(String(data))) lost.n++;
    else real(c, parsed, data, callback);
  });
  clicking = setInterval(() => {
    if (acc && h.engine.sessions.has(acc)) void session().run('user', (c) => c.noop()).catch(() => undefined);
  }, 50);
  return lost;
}

it('conversations of Gmail: every old mail gets its own', async () => {
  await boot({ plugins: PLUGINS_GMAIL, inbox: Array.from({ length: 400 }, (_, i) => mail(i)) });
  await new Promise((r) => setTimeout(r, 300));
  db().prepare("UPDATE message SET thread_id = 'old' || id").run();
  db().prepare("DELETE FROM kv WHERE k LIKE 'thrid_done%'").run();
  const lost = loseOne('UID FETCH');
  await (session() as unknown as { backfillThreadIds(): Promise<void> }).backfillThreadIds();
  expect(lost.n).toBe(1);
  expect(count("SELECT COUNT(*) FROM message WHERE thread_id LIKE 'g:%'")).toBe(400);
}, 60_000);

it.each([1, 2, 3])('the first sync of the Inbox, ended at the previews of step %i of 3: new mail is announced after it, and all mail counts', async (step) => {
  await boot({ inbox: Array.from({ length: 230 }, (_, i) => mail(i, 30)) }, false);
  let peeks = 0;
  const lost = loseOne('UID FETCH', (d) => /BODY\.PEEK\[1?\]/.test(d) && ++peeks === step);
  const seen: SyncResult[] = [];
  const light = h.engine.ctx.light!;
  const real = light.onNewMail.bind(light);
  light.onNewMail = (f, r) => (f.role === 'inbox' && seen.push(r as SyncResult), real(f, r));
  const choices: number[] = [];
  const senders = h.engine.ctx.senders!;
  const after = senders.afterSync.bind(senders);
  senders.afterSync = (f, r) => (f.role === 'inbox' && choices.push(r.added.length), after(f, r));
  await add();
  expect(lost.n).toBe(1);
  clearInterval(clicking!);
  expect(seen[0]).toMatchObject({ kind: 'initial' });
  expect(new Set(seen[0]!.added).size).toBe(230);
  expect(choices[0]).toBe(230);
  imap.deliver('INBOX', mail(999, 0));
  await session().syncFolderById(inboxId());
  await waitFor('told', () => h.eventsOfType('notify:newMail').length > 0);
  expect(h.eventsOfType('notify:newMail').flatMap((e) => e.messages.map((m) => m.subject))).toEqual(['M999']);
}, 60_000);

it('previews of older mail: none stays empty', async () => {
  await boot({ inbox: Array.from({ length: 30 }, (_, i) => mail(i)) });
  await waitFor('previews', () => count("SELECT COUNT(*) FROM message WHERE snippet LIKE 'body%'") === 30);
  await new Promise((r) => setTimeout(r, 300));
  for (const words of [/BODYSTRUCTURE/, /BODY\.PEEK\[/]) {
    db().prepare("UPDATE message SET snippet = '', snippet_checked = 0").run();
    const lost = loseOne('UID FETCH', (d) => words.test(d));
    await (session() as unknown as { backfillSnippets(): Promise<void> }).backfillSnippets();
    clearInterval(clicking!);
    expect(lost.n, String(words)).toBe(1);
    expect(count("SELECT COUNT(*) FROM message WHERE snippet LIKE 'body%'"), String(words)).toBe(30);
  }
}, 60_000);

it.each(['previews', 'conversations'])('%s: a new connection while the work of the old one still ends: it goes on', async (what) => {
  await boot({ plugins: PLUGINS_GMAIL, inbox: Array.from({ length: 5 }, (_, i) => mail(i)) });
  await waitFor('previews', () => count("SELECT COUNT(*) FROM message WHERE snippet LIKE 'body%'") === 5);
  await new Promise((r) => setTimeout(r, 300));
  db().prepare("UPDATE message SET snippet = '', snippet_checked = 0, thread_id = 'old' || id").run();
  db().prepare("DELETE FROM kv WHERE k LIKE 'thrid_done%'").run();
  const s = session() as unknown as { backfillSnippets(): Promise<void>; backfillThreadIds(): Promise<void>; pool: { dropAll(): void } };
  const start = () => (what === 'previews' ? s.backfillSnippets() : s.backfillThreadIds());
  const held = imap.holdCommands(['UID FETCH']);
  const first = start();
  await waitFor('asked', () => held.held() === 1);
  await start(); // as every new connection does
  s.pool.dropAll();
  imap.allowCommands();
  await first;
  const done = what === 'previews' ? "snippet LIKE 'body%'" : "thread_id LIKE 'g:%'";
  await waitFor('all of them', () => count(`SELECT COUNT(*) FROM message WHERE ${done}`) === 5, 4000);
});

it.each([1, 2, 3, 4])('the previews of the first sync are cut %i times: they come without a new connection', async (times) => {
  await boot({ inbox: Array.from({ length: 230 }, (_, i) => mail(i, 30)) }, false);
  const lost = loseOne('UID FETCH', (d) => /BODY\.PEEK\[1?\]/.test(d), times);
  await add();
  await waitFor('all cut', () => lost.n === times);
  clearInterval(clicking!);
  await waitFor('all previews', () => count("SELECT COUNT(*) FROM message WHERE snippet LIKE 'body%'") === 230, 6000);
}, 60_000);

it('rows that have the number of another mail, ended at any step of the repair: every mail is shown at its number', async () => {
  await boot({ inbox: Array.from({ length: 6 }, (_, i) => mail(i)) });
  await waitFor('previews', () => count("SELECT COUNT(*) FROM message WHERE snippet LIKE 'body%'") === 6);
  await new Promise((r) => setTimeout(r, 300));
  const truth = imap.mailbox('INBOX').messages.map((m) => [m.uid, /Subject: (.*)\r/.exec(String(m.raw))![1]]);
  const shown = () => db().prepare('SELECT uid, subject FROM message WHERE folder_id = ? ORDER BY uid').raw().all(inboxId());
  let ended = 0;
  for (let step = 1; ; step++) {
    // The rows of 1, 3 and 5 are gone, and 0 and 2 have the numbers of two of them. That of 3 was not noticed.
    const uid = (i: number) => truth[i]![0] as number;
    for (const i of [1, 3, 5]) db().prepare('DELETE FROM message WHERE folder_id = ? AND uid = ?').run(inboxId(), uid(i));
    for (const i of [0, 2]) {
      db().prepare("UPDATE message SET uid = ?, snippet = '' WHERE folder_id = ? AND uid = ?").run(uid(i + 1), inboxId(), uid(i));
    }
    let n = 0;
    const lost = [loseOne('UID FETCH', () => ++n === step), loseOne('UID SEARCH', () => ++n === step)];
    session().repairFolder(inboxId(), [uid(1), uid(5)]);
    await waitFor('repaired', () => count("SELECT COUNT(*) FROM kv WHERE k LIKE 'wrong_row%'") === 0);
    await waitFor('online', () => session().getStatus().state === 'online');
    clearInterval(clicking!);
    expect(shown(), `ended at command ${step}`).toEqual(truth);
    if (lost.every((l) => l.n === 0)) break;
    ended++;
  }
  expect(ended).toBeGreaterThan(3);
}, 120_000);

it('a mail that came back is read again, and the connection gives nothing: it is shown soon, without a click', async () => {
  await boot({ inbox: [mail(1, 24 * 400), mail(2)] });
  const shown = () => h.folderMessages(inboxId()).map((m) => m.subject).sort();
  await waitFor('older mail', async () => {
    await h.engine.handle('sync.loadOlder', { scope: { kind: 'folder', folderId: inboxId() } });
    return shown().length === 2;
  });
  // As after an undo in a folder that has new numbers. (The sync does not bring it: it is too old.)
  const row = h.engine.ctx.messages.row(h.folderMessages(inboxId()).find((m) => m.subject === 'M1')!.id)!;
  h.engine.ctx.messages.deleteById(row.id);
  const lost = loseOne('UID SEARCH', (d) => /MESSAGE-ID/i.test(d));
  clearInterval(clicking!);
  const actions = h.engine.actions as unknown as { fetchAgain(folder: unknown, mail: unknown): void };
  actions.fetchAgain(h.engine.ctx.folders.row(inboxId()), mailId(row));
  await waitFor('back', () => shown().length === 2);
  expect(lost.n).toBe(1);
}, 60_000);

it('many mails are read again, and the connection ends after the first part: the unread count is the one of what is shown', async () => {
  await boot({ inbox: Array.from({ length: 150 }, (_, i) => mail(i)) });
  clearInterval(clicking!);
  const { ctx } = h.engine;
  const rows = h.folderMessages(inboxId()).slice(0, 130).map((m) => ctx.messages.row(m.id)!);
  ctx.messages.deleteMany(rows.map((r) => r.id));
  ctx.folders.recomputeCounts(inboxId());
  let parts = 0;
  const fetch = imap.raw.getCommandHandler('UID FETCH') as (...a: unknown[]) => void;
  imap.raw.setCommandHandler('UID FETCH', ((...a: unknown[]) => {
    if (JSON.stringify((a[1] as { attributes?: unknown }).attributes).includes('BODYSTRUCTURE') && ++parts === 2) return imap.dropConnections();
    fetch(...a);
  }) as never);
  await expect(h.engine.sessions.get(acc).run('user', (c) => fetchMails(ctx, c, ctx.folders.row(inboxId())!, rows.map(mailId)))).rejects.toThrow();
  const n = (sql: string) => ctx.db.prepare(sql).pluck().get(inboxId()) as number;
  const shown = n('SELECT count(*) FROM message WHERE folder_id = ? AND flag_seen = 0');
  expect([shown > 20, n('SELECT unread_count FROM folder WHERE id = ?')]).toEqual([true, shown]);
}, 60_000);
