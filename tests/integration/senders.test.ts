// Senders, clean-up and choices with a real engine and a mail server (DESIGN-SPEC 0.8 C1 to C3).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/engine/db/connection';
import type { AppEvent, CleanupLogRes, CleanupPreview, CleanupServerRes, JobProgress, SenderUnsubscribe, SendersListRes, UndoRes } from '../../src/shared/ipc';
import { KNOWN_PROVIDERS } from '../../src/shared/providers';
import { BUILD_MS, bundled, startCrashEngine } from '../fakes/crashEngine';
import { createHarness, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';
import { changedIds, offlineMailbox } from '../fakes/offlineMailbox';

const DAY = 86_400_000;
const NEWS = 'news@shop.example';
let server: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
let h: Harness | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  h = server = smtp = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const mail = (subject: string, o: { from?: string; daysAgo?: number; head?: string; flags?: string[]; references?: string } = {}) => {
  const at = new Date(Date.now() - (o.daysAgo ?? 0) * DAY);
  const raw = rawMessage({ subject, messageId: `<${subject.replace(/\W/g, '')}@x>`, from: o.from ?? `News <${NEWS}>`, date: at, references: o.references });
  return { raw: o.head ? `${o.head}\r\n${raw}` : raw, internaldate: at, flags: o.flags ?? [] };
};
const on = (path: string) => server!.mailbox(path).messages.map((m) => /Subject: (.*)\r?\n/.exec(String(m.raw))![1]!).sort();
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const here = (accountId: string, role: string) => h!.folderMessages(h!.folderByRole(accountId, role).id).map((m) => m.subject).sort();
const history = () => call<CleanupLogRes>('cleanupLog.list', {});

async function ready(accountId: string): Promise<void> {
  await waitFor('all folders synced', () => {
    const f = h!.engine.ctx.folders.rowsForAccount(accountId).filter((x) => x.role !== 'all');
    return f.length > 5 && f.every((x) => x.uidvalidity !== null);
  });
  await waitForInboxCursors(h!, [accountId]);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
}
async function boot(o: FakeImapOptions, ho: HarnessOptions = {}, acc: object = {}, before?: () => Promise<void>) {
  server = await startFakeImap(o);
  h = await createHarness(server, ho);
  await before?.();
  const a = await h.addAccount(acc);
  await ready(a.id);
  return a;
}
const sent = (accountId: string) =>
  waitFor('queue empty', async () => {
    await h!.engine.actions.flush(accountId);
    return h!.engine.actions.count(accountId) === 0;
  });
let n = 0;
async function run(o: object = {}): Promise<JobProgress> {
  const jobId = `c${++n}`;
  await call('cleanup.run', { jobId, addresses: [NEWS], includeProtected: false, ...o });
  return waitFor('job finished', () => h!.events.find((e): e is AppEvent & { type: 'job:progress' } => e.type === 'job:progress' && e.jobId === jobId && e.finished));
}
const inTrash = (accountId: string, subject: string) => waitFor(`${subject} in Trash`, () => here(accountId, 'trash').includes(subject));

describe('choices, with a server', () => {
  it('new mail goes to Trash without a notification or an unread number; other mail notifies', async () => {
    const acc = await boot({ inbox: [mail('Old', { flags: ['\\Seen'] })] });
    await call('senderChoice.set', { addresses: [NEWS], choice: { mode: 'trash' } });
    h!.events.length = 0;
    server!.deliver('INBOX', mail('Fresh'));
    await inTrash(acc.id, 'Fresh');
    await waitFor('counts told', () => h!.eventsOfType('counts:changed').length > 0);
    const quiet = h!.eventsOfType('counts:changed');
    server!.deliver('INBOX', mail('Hello', { from: 'Bob <bob@x.example>' }));
    await waitFor('notified', () => h!.eventsOfType('notify:newMail').length > 0);
    expect(h!.eventsOfType('notify:newMail').flatMap((e) => e.messages.map((m) => m.subject))).toEqual(['Hello']);
    const inbox = h!.folderByRole(acc.id, 'inbox').id;
    expect(quiet.map((e) => e.unifiedInboxUnread)).toEqual(quiet.map(() => 0));
    const unread = () => Math.max(...h!.eventsOfType('counts:changed').map((e) => e.perFolder.find((f) => f.folderId === inbox)!.unread));
    await waitFor('"Hello" counted', () => unread() > 0);
    expect(unread()).toBe(1);
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['Hello', 'Old']);
    expect(on('Trash')).toEqual(['Fresh']);
    expect(await history()).toMatchObject({ today: 1, items: [{ kind: 'auto', count: 1 }] });
  });

  it('mail that came while the PC was off is handled after the first sync, also mail that got old', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-sender-'));
    dirs.push(dir);
    const o: HarnessOptions = { dbFile: join(dir, 'mail.db'), secrets: new Map() };
    const acc = await boot({ inbox: [mail('Old', { daysAgo: 2 }), mail('Bob', { from: 'bob@x.example' })] }, o);
    await call('senderChoice.set', { addresses: [NEWS], choice: { mode: 'trash' } });
    await call('senderChoice.set', { addresses: ['bob@x.example'], choice: { mode: 'age', days: 3 } });
    await h!.cleanup();
    server!.deliver('INBOX', mail('While off', { daysAgo: -4 })); // the server confirms the date
    h = await createHarness(server!, { ...o, now: () => Date.now() + 4 * DAY });
    // By the (moved) clock of this engine the choice was made 4 days ago and "While off" came after it.
    h.engine.start();
    await inTrash(acc.id, 'While off');
    await inTrash(acc.id, 'Bob');
    expect(h.eventsOfType('notify:newMail')).toEqual([]);
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['Old']);
  });

  it('runs after the rules: mail that a rule filed or flagged stays', async () => {
    const acc = await boot({ inbox: [mail('Old')] });
    const rule = (name: string, value: string, actions: object) =>
      call('rules.create', {
        name, enabled: true, accountId: acc.id, matchMode: 'all', trigger: 'inbox',
        conditions: [{ field: 'subject', value }],
        actions: { markRead: false, flag: false, delete: false, stop: false, ...actions },
      });
    await rule('file', 'invoice', { moveToFolderId: h!.folderByPath(acc.id, 'Projects').id });
    await rule('flag', 'urgent', { flag: true });
    await call('senderChoice.set', { addresses: [NEWS], choice: { mode: 'trash' } });
    for (const s of ['Your invoice', 'urgent news', 'Plain']) server!.deliver('INBOX', mail(s));
    await inTrash(acc.id, 'Plain');
    await sent(acc.id);
    expect(on('Projects')).toEqual(['Your invoice']);
    expect(on('INBOX')).toEqual(['Old', 'urgent news']);
  });

  it('a move that the server refuses is not in the History, and is not tried again', async () => {
    const acc = await boot({ inbox: [mail('One', { daysAgo: 5 }), mail('Today', { from: 'bob@x.example' })] });
    server!.rejectCommands(['UID MOVE']);
    await call('senderChoice.set', { addresses: [NEWS], choice: { mode: 'age', days: 3 } });
    await h!.engine.senders.choices.passAll();
    await waitFor('refused', () => h!.eventsOfType('action:failed').length === 1);
    expect(here(acc.id, 'inbox')).toEqual(['One', 'Today']);
    expect(await history()).toMatchObject({ items: [], today: 0 });
    expect(await call('senderChoice.list')).toMatchObject([{ moved: 0 }]);
    server!.allowCommands();
    await h!.engine.senders.choices.passAll();
    await h!.engine.actions.drain();
    expect(here(acc.id, 'inbox')).toEqual(['One', 'Today']);
    expect(on('INBOX')).toEqual(['One', 'Today']);
  });

  it('a new account: a choice from before does not touch the people the user writes to there', async () => {
    const acc = await boot({
      inbox: [mail('From Ana', { from: 'Ana <ana@x.example>', daysAgo: 6 }), mail('Old', { daysAgo: 6 }), mail('Today', { from: 'bob@x.example' })],
      folders: { Sent: [{ raw: rawMessage({ subject: 'Hi', messageId: '<hi@x>', from: 'me@example.com', to: 'ana@x.example', date: new Date() }), flags: ['\\Seen'] }] },
    }, {}, {}, async () => {
      await call('senderChoice.set', { addresses: [NEWS, 'ana@x.example'], choice: { mode: 'age', days: 3 } });
    });
    await inTrash(acc.id, 'Old');
    await h!.engine.senders.choices.idle();
    expect(here(acc.id, 'inbox')).toEqual(['From Ana', 'Today']);
    expect(await call('senderChoice.list')).toMatchObject([{ address: 'ana@x.example', paused: true, moved: 0 }, { address: NEWS, moved: 1 }]);
  });

  it('a rebuilt Inbox (new UIDVALIDITY) is no new mail', async () => {
    const [one, two] = [mail('One'), mail('Two')]; // (made once: another date line would be another mail)
    const acc = await boot({ inbox: [one, two] });
    await call('senderChoice.set', { addresses: [NEWS], choice: { mode: 'trash' } });
    server!.resetMailbox('INBOX', [two, one]);
    await h!.engine.sessions.get(acc.id).syncFolderById(h!.folderByRole(acc.id, 'inbox').id);
    await h!.engine.senders.choices.passAll();
    expect(here(acc.id, 'inbox')).toEqual(['One', 'Two']);
  });
});

describe('clean up, with a server', () => {
  it('moves, comes back after a restart, and says what is not in Trash any more', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-sender-'));
    dirs.push(dir);
    const o: HarnessOptions = { dbFile: join(dir, 'mail.db'), secrets: new Map() };
    const acc = await boot(
      { inbox: [mail('One'), mail('Two'), mail('Star', { flags: ['\\Flagged'] })], folders: { Projects: [mail('Three')], Junk: [mail('Spam')], Sent: [mail('Sent')] } },
      o,
    );
    const p = await call<CleanupPreview>('cleanup.preview', { addresses: [NEWS] });
    expect(p).toMatchObject({ total: 3, kept: { flaggedPinned: 1, snoozed: 0 }, perAccount: [{ inbox: 2, archive: 0, folders: [{ name: 'Projects', count: 1 }] }] });
    const end = await run();
    expect(end).toMatchObject({ done: 3, undoCount: 3 });
    await sent(acc.id);
    expect(on('Trash')).toEqual(['One', 'Three', 'Two']);
    await h!.cleanup();
    await server!.expunge('Trash', server!.mailbox('Trash').messages.find((m) => String(m.raw).includes('Subject: Two'))!.uid);

    h = await createHarness(server!, o);
    h.engine.start();
    await ready(acc.id);
    // (Before that, this PC does not know that one is gone: the undo would say 3, and correct it later.)
    await h.engine.sessions.get(acc.id).syncFolderById(h.engine.ctx.folders.rowByRole(acc.id, 'trash')!.id);
    expect(await call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 3, restored: 2, gone: 1, later: 0, unsure: 0 });
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['One', 'Star']);
    expect(on('Projects')).toEqual(['Three']);
    expect((await history()).items).toMatchObject([{ count: 3, restored: 2, gone: 1, undone: true }]);
  });

  it('mail that was flagged on another device while the move waited stays, here and on the server', async () => {
    const acc = await boot({ inbox: [mail('One'), mail('Two'), mail('Three')] });
    await call('system.networkChanged', { online: false });
    await waitFor('offline', () => h!.engine.sessions.statuses()[0]?.state === 'offline');
    const end = await run();
    expect(end).toMatchObject({ done: 3 });
    await server!.setFlags('INBOX', server!.mailbox('INBOX').messages.find((m) => String(m.raw).includes('Subject: Two'))!.uid, { add: ['\\Flagged'] });
    await call('system.networkChanged', { online: true });
    await waitFor('sent', () => h!.engine.sessions.statuses()[0]?.state === 'online' && h!.engine.actions.count(acc.id) === 0);
    await waitFor('back here', () => here(acc.id, 'inbox').includes('Two'));
    expect(on('INBOX')).toEqual(['Two']);
    expect(on('Trash')).toEqual(['One', 'Three']);
    expect(h!.inboxMessages(acc.id)).toMatchObject([{ subject: 'Two', flagged: true }]);
    expect((await history()).items).toMatchObject([{ count: 2, restored: 0 }]);
    expect(await call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 2, restored: 2, gone: 0, later: 0, unsure: 0 });
  });

  it('the server did the move, but the answer never came (crash): undo finds the mail in Trash', async () => {
    const acc = await boot({ inbox: [mail('One'), mail('Two')] });
    await call('system.networkChanged', { online: false });
    await waitFor('offline', () => h!.engine.sessions.statuses()[0]?.state === 'offline');
    const end = await run();
    await server!.withClient(async (c) => {
      const lock = await c.getMailboxLock('INBOX');
      await c.messageMove(String(server!.mailbox('INBOX').messages.find((m) => String(m.raw).includes('Subject: One'))!.uid), 'Trash', { uid: true });
      lock.release();
    });
    await call('system.networkChanged', { online: true });
    await waitFor('sent', () => h!.engine.sessions.statuses()[0]?.state === 'online' && h!.engine.actions.count(acc.id) === 0);
    expect(on('Trash')).toEqual(['One', 'Two']);
    expect(await call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 2, restored: 2, gone: 0, later: 0, unsure: 0 });
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['One', 'Two']);
    expect(on('Trash')).toEqual([]);
  });

  it('offline: undo of mail that cannot be looked up now can be done later', async () => {
    const acc = await boot({ inbox: [mail('One')] });
    const end = await run();
    await sent(acc.id);
    // The row is gone here (an emptied cache), the mail is in Trash on the server.
    for (const m of h!.folderMessages(h!.folderByRole(acc.id, 'trash').id)) h!.engine.ctx.messages.deleteById(m.id);
    await call('system.networkChanged', { online: false });
    expect(await call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 1, restored: 0, gone: 0, later: 1, unsure: 0 });
    await call('system.networkChanged', { online: true });
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    expect(await call('cleanupLog.undo', { id: end.logId })).toEqual({ asked: 1, restored: 1, gone: 0, later: 0, unsure: 0 });
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['One']);
  });

  it('looks on the server for older mail: the exact address, not Trash and Spam', async () => {
    const old = (s: string, from?: string) => mail(s, { daysAgo: 100, ...(from ? { from } : {}) });
    const acc = await boot({
      inbox: [mail('New'), old('Old 1'), old('Other', 'news@shop.example.org')],
      folders: { Projects: [old('Old 2', 'News <NEWS@Shop.example>')], Trash: [old('T')], Junk: [old('J')] },
    });
    expect(await call('cleanup.preview', { addresses: [NEWS] })).toMatchObject({ total: 1 });
    const res = await call<CleanupServerRes>('cleanup.searchServer', { jobId: 'look', addresses: [NEWS] });
    expect(res).toEqual({ found: 2, stopped: false, perAccount: [{ accountId: acc.id, found: 2, more: false }] });
    expect(h!.eventsOfType('job:progress').filter((e) => e.finished)).toMatchObject([{ jobId: 'look', failed: 0 }]);
    const p = await call<CleanupPreview>('cleanup.preview', { addresses: [NEWS] });
    expect(p).toMatchObject({ total: 3, perAccount: [{ inbox: 2, folders: [{ name: 'Projects', count: 1 }] }] });
    // Flagged on the phone after the search: the sync sees it, although the mail is older than what it downloads.
    const uid = server!.mailbox('INBOX').messages.find((m) => String(m.raw).includes('Subject: Old 1'))!.uid;
    await server!.setFlags('INBOX', uid, { add: ['\\Flagged'] });
    await h!.engine.sessions.get(acc.id).syncFolderById(h!.folderByRole(acc.id, 'inbox').id);
    expect(await call('cleanup.preview', { addresses: [NEWS] })).toMatchObject({ total: 2, kept: { flaggedPinned: 1 } });
    await server!.setFlags('INBOX', uid, { remove: ['\\Flagged'] });
    await h!.engine.sessions.get(acc.id).syncFolderById(h!.folderByRole(acc.id, 'inbox').id);
    expect(await run({ asOf: p.asOf })).toMatchObject({ done: 3 });
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['Other']);
    expect(on('Trash')).toEqual(['New', 'Old 1', 'Old 2', 'T']);
    server!.dropOnCommands(['UID SEARCH']);
    const broken = await call<CleanupServerRes>('cleanup.searchServer', { jobId: 'look2', addresses: [NEWS] });
    expect(broken.perAccount[0]!.error).toBeDefined();
    server!.allowCommands();
  });

  it('one mail that the server does not give out: the other mail and the other folders are still searched, and it is said', async () => {
    const old = (s: string) => mail(s, { daysAgo: 100 });
    const acc = await boot({
      inbox: [old('Bad')],
      folders: { Archive: [old('A1'), old('A2')], Projects: [mail('First', { from: 'x@y.example' }), old('P')] },
    });
    server!.refuseMail(1);
    const res = await call<CleanupServerRes>('cleanup.searchServer', { jobId: 'look', addresses: [NEWS] });
    expect(res).toMatchObject({ found: 2, perAccount: [{ accountId: acc.id, found: 2, error: { code: 'SERVER_REJECTED' } }] });
    expect(h!.eventsOfType('job:progress').filter((e) => e.finished)).toMatchObject([{ jobId: 'look', failed: 1 }]);
    expect(here(acc.id, 'archive')).toEqual(['A2']);
    server!.allowCommands();
    expect(await call('cleanup.searchServer', { jobId: 'look2', addresses: [NEWS] })).toMatchObject({ found: 2, perAccount: [{ found: 2, more: false }] });
  });

  it('Gmail: finds mail in All Mail, moves one copy, and never trusts numbers of a rebuilt All Mail', async () => {
    // For the engine this server is Gmail: All Mail is never synced.
    const gmail = KNOWN_PROVIDERS.find((p) => p.id === 'gmail')!;
    KNOWN_PROVIDERS.push({ ...gmail, imap: { ...gmail.imap, host: '127.0.0.1' } });
    try {
      await gmailTest();
    } finally {
      KNOWN_PROVIDERS.pop();
    }
  });

  async function gmailTest() {
    const one = mail('One');
    const old = mail('Old', { daysAgo: 100 });
    const acc = await boot({ gmailLayout: true, omitFolders: ['Archive'], inbox: [one], folders: { 'All Mail': [one, old, mail('Bob', { from: 'bob@x.example' })] } }, {}, { email: 'me@gmail.com' });
    expect(h!.engine.ctx.accounts.get(acc.id)!.provider).toBe('gmail');
    expect(h!.engine.ctx.folders.row(h!.folderByRole(acc.id, 'all').id)!.uidvalidity).toBeNull();
    const look = (jobId: string) => call<CleanupServerRes>('cleanup.searchServer', { jobId, addresses: [NEWS] });
    expect(await look('g1')).toMatchObject({ found: 2 });
    expect(await call('cleanup.preview', { addresses: [NEWS] })).toMatchObject({ total: 2, perAccount: [{ inbox: 1, archive: 1 }] });
    // All Mail is rebuilt: the uid of "Old" is Bob's now.
    server!.resetMailbox('All Mail', [mail('X', { from: 'x@x.example' }), mail('Bob', { from: 'bob@x.example' }), old, one]);
    expect(await run()).toMatchObject({ done: 2 });
    await sent(acc.id);
    expect(on('Trash')).toEqual(['Old', 'One']);
    expect(on('All Mail')).toContain('Bob');
    expect(await look('g2')).toMatchObject({ found: 1 }); // "One" is still listed there: this test server is no Gmail
  }
});

describe('a crash of the engine', () => {
  beforeAll(bundled, BUILD_MS);

  it('a crash in the middle: the History holds exactly what was moved, and its undo restores exactly that', { timeout: 90_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'letterdock-sender-'));
    dirs.push(dir);
    const file = join(dir, 'mail.db');
    const total = 6000;
    let box = offlineMailbox({ db: openDatabase(file) });
    box.addAccount('a'); // its server does not exist: everything waits in the queue
    box.addAll('a', Array.from({ length: total }, (_, i) => ({
      path: i % 3 ? 'INBOX' : 'Projects',
      h: { messageId: `<c${i}@x>`, subject: `C${i}`, from: { name: 'News', address: NEWS }, dateMs: Date.now() - i },
    })));
    const before = box.state();
    await box.close();
    const engine = await startCrashEngine({ dataDir: dir, passwords: {}, imapCa: '', smtpCa: '' });
    await engine.call('cleanup.run', { jobId: 'crash', addresses: [NEWS], includeProtected: false, choice: { mode: 'trash' } });
    await waitFor('the job is at work', async () => (await engine.call<CleanupLogRes>('cleanupLog.list', {})).items.length > 0);
    engine.kill();
    await engine.gone;

    box = offlineMailbox({ db: openDatabase(file) });
    try {
      const moved = changedIds(before, box.state());
      expect(moved.length).toBeGreaterThan(0);
      expect(moved.length).toBeLessThan(total);
      const log = (await box.call<CleanupLogRes>('cleanupLog.list', {})).items;
      expect(log).toMatchObject([{ kind: 'clean', count: moved.length }]);
      expect(box.engine.actions.count('a')).toBe(moved.length);
      expect(await box.call('senderChoice.list')).toEqual([]); // saved at the end only
      expect(await box.call('cleanupLog.undo', { id: log[0]!.id })).toEqual({ asked: moved.length, restored: moved.length, gone: 0, later: 0, unsure: 0 });
      expect(changedIds(before, box.state())).toEqual([]);
      expect(box.engine.actions.count('a')).toBe(0);
    } finally {
      await box.close();
    }
  });
});

describe('what the sync and the send path tell the senders', () => {
  it('sees the unsubscribe header, and unsubscribe info does not count as opened', async () => {
    const list = 'List-Unsubscribe: <https://shop.example/u>,\r\n <mailto:off@shop.example>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click';
    const acc = await boot({ inbox: [mail('Letter', { head: list }), mail('Bill', { from: 'bill@x.example' })] });
    const page = await call<SendersListRes>('senders.list', { period: '90', sort: 'name', chip: 'all' });
    expect(page.items).toMatchObject([
      { address: 'bill@x.example', newsletter: false },
      { address: NEWS, newsletter: true, neverOpened: 1 },
    ]);
    const info = await call<SenderUnsubscribe[]>('senders.unsubscribeInfo', { addresses: [NEWS, 'bill@x.example'] });
    expect(info).toMatchObject([{ address: NEWS, accountId: acc.id, info: { methods: [{ kind: 'one-click' }, { kind: 'mailto' }, { kind: 'page' }] } }]);
    expect((await call<SendersListRes>('senders.list', { period: '90', sort: 'mail', chip: 'newsletters' })).items).toMatchObject([{ neverOpened: 1 }]);
  });

  it('an unsubscribe email is no letter to a person, a real one is; a replied mail too', async () => {
    smtp = await startFakeSmtp();
    const head = `List-Unsubscribe: <mailto:${NEWS}?subject=off>`;
    const acc = await boot({ inbox: [mail('Letter', { head }), mail('Ann', { from: 'ann@x.example', flags: ['\\Answered'] })] }, { smtp });
    const letter = h!.inboxMessages(acc.id).find((m) => m.subject === 'Letter')!;
    const person = (a: string) => h!.engine.senders.mail.isPerson(a);
    expect([person(NEWS), person('ann@x.example')]).toEqual([false, true]);
    await call('unsubscribe.sendMailto', { messageId: letter.id, address: NEWS, subject: 'off', body: '' });
    await waitFor('sent', () => h!.eventsOfType('send:result').some((e) => e.ok));
    await waitFor('copy in Sent', () => on('Sent').length === 1);
    await h!.engine.sessions.get(acc.id).syncFolderById(h!.folderByRole(acc.id, 'sent').id);
    await waitFor('copy here', () => here(acc.id, 'sent').length === 1);
    expect(person(NEWS)).toBe(false);
    await call('compose.send', { draftId: 'real', accountId: acc.id, to: [{ address: 'News@Shop.example' }], cc: [], bcc: [], subject: 'Hi', html: '<p>x</p>', attachmentTokens: [] });
    await waitFor('sent too', () => person(NEWS));
  });

  it('undo of a clean-up brings the choice back to what it was', async () => {
    const acc = await boot({ inbox: [mail('One')] });
    const end = await run({ choice: { mode: 'trash' } });
    expect(end).toMatchObject({ choicesSaved: 1 });
    expect((await call<UndoRes>('messages.undo', { undoToken: end.undoToken })).restored).toHaveLength(1);
    expect(await call('senderChoice.list')).toEqual([]);
    await sent(acc.id);
    expect(on('INBOX')).toEqual(['One']);
  });
});
