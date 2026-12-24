// Mail that is on the server and not on this PC (left out by 0.2.5 to 0.6.20) is found again, quietly.
// Also together with the check of the rows a repair carried over (imap/rowCheck.ts).
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { backupNow } from '../../src/engine/db/backup';
import { openMailDatabase } from '../../src/engine/db/open';
import { nullLogger, type Logger } from '../../src/engine/logger';
import type { ApplyActionRes, MessageHeader } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';

const DAY = 86_400_000;
let imap: FakeImapServer | null = null;
let h: Harness;
let opts: HarnessOptions;
let dir = '';
let acc = '';
interface Line {
  msg: string;
  role?: string | null;
  missing?: number;
  fetched?: number;
}
let lines: Line[] = [];

afterEach(async () => {
  await h?.cleanup().catch(() => undefined);
  await imap?.close().catch(() => undefined);
  imap = null;
  if (dir) await rm(dir, { recursive: true, force: true });
});

const call = <T>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const quiet = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const db = () => h.engine.ctx.db;
const inbox = () => h.folderByRole(acc, 'inbox').id;
const subjects = (folderId = inbox()) =>
  (db().prepare('SELECT subject FROM message WHERE folder_id = ? ORDER BY subject').pluck().all(folderId) as string[]);
const row = (subject: string) => h.engine.ctx.messages.row(db().prepare('SELECT id FROM message WHERE subject = ?').pluck().get(subject) as number);
const uidOf = (subject: string) => imap!.mailbox('INBOX').messages.find((m) => String(m.raw).includes(`Subject: ${subject}\r\n`))!.uid;
const checks = () => lines.filter((l) => l.msg === 'checked a folder for missing mail');
const folderCount = () => db().prepare('SELECT COUNT(*) FROM folder WHERE uidnext IS NOT NULL').pluck().get() as number;
const allChecked = () => waitFor('all folders checked', () => folderCount() > 1 && checks().length >= folderCount(), 20_000);

const seed = (subject: string, days = 1, seen = false) => ({
  raw: rawMessage({ subject, messageId: `<${subject}@x>`, from: 'Shop <shop@acme.com>', date: new Date(Date.now() - days * DAY) }),
  internaldate: new Date(Date.now() - days * DAY),
  flags: seen ? ['\\Seen'] : [],
});

async function boot(o: FakeImapOptions, over: HarnessOptions = {}): Promise<void> {
  imap = await startFakeImap(o);
  dir = await mkdtemp(join(tmpdir(), 'letterdock-gap-'));
  const log = Object.assign(nullLogger(), {
    info: (o2: object, msg: string) => lines.push({ ...o2, msg }),
  }) as unknown as Logger;
  opts = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map(), log };
  await start(over);
  acc = (await h.addAccount()).id;
  await synced();
}
async function start(over: HarnessOptions = {}): Promise<void> {
  lines = [];
  h = await createHarness(imap!, { ...opts, ...over });
}
const synced = () =>
  waitFor('all folders synced', () =>
    h.engine.sessions.statuses()[0]?.state === 'online' &&
    (db().prepare('SELECT COUNT(*) FROM folder WHERE uidnext IS NULL AND selectable = 1').pluck().get() as number) === 0 &&
    folderCount() > 1,
  );
/** Stop the app, change its database, and start it again with the check. */
async function restart(sql: string, over: HarnessOptions = { gapCheckDelayMs: 50 }): Promise<void> {
  await h.engine.shutdown();
  const d = new Database(opts.dbFile!);
  if (sql) d.exec(sql);
  d.close();
  await start(over);
  h.engine.start();
  await synced();
}
/** The check comes `ms` after this. It was off until now (`OFF`), so what the caller does next is certainly before it. */
async function checkIn(ms: number): Promise<void> {
  h.engine.ctx.gapCheckDelayMs = ms;
  await h.engine.sessions.get(acc).syncFolderById(inbox());
}
const OFF = 3_600_000;
const lose = (...s: string[]) => `DELETE FROM message WHERE subject IN (${s.map((x) => `'${x}'`).join(',')})`;

describe('after the update', () => {
  it('skipped mail comes back quietly: Inbox first, one line, no rules, no notification, once', async () => {
    await boot({
      inbox: [seed('A', 20), seed('B', 15, true), seed('C', 10), seed('D')],
      folders: { Projects: [seed('P1', 9), seed('P2')] },
    });
    await call('rules.create', {
      name: 'Shop', enabled: true, accountId: null, matchMode: 'all', trigger: 'inbox',
      conditions: [{ field: 'from', value: 'shop@acme.com' }],
      actions: { markRead: true, flag: false, delete: true, stop: false },
    });
    await restart(lose('B', 'C', 'P1'));
    await allChecked();
    expect(subjects()).toEqual(['A', 'B', 'C', 'D']);
    expect(checks()[0]).toMatchObject({ role: 'inbox', missing: 2, fetched: 2 });
    expect(checks().slice(1).map((l) => l.fetched).sort()).toEqual([...checks().slice(2).map(() => 0), 1]);
    expect(row('B')).toMatchObject({ flag_seen: 1 });
    expect(row('C')).toMatchObject({ flag_seen: 0 });
    expect(Math.abs(row('C')!.internal_ms - (Date.now() - 10 * DAY))).toBeLessThan(DAY);
    expect(h.engine.ctx.folders.row(inbox())).toMatchObject({ total_count: 4, unread_count: 3 });
    await waitFor('told', () => h.eventsOfType('mail:found').length > 0);
    await quiet();
    expect(h.eventsOfType('mail:found')).toEqual([{ type: 'mail:found', count: 3 }]);
    expect(h.eventsOfType('notify:newMail')).toEqual([]);
    expect(imap!.mailbox('INBOX').messages).toHaveLength(4);

    await restart(''); // done is done, also after a restart
    await quiet(600);
    expect(checks()).toEqual([]);
    expect(h.eventsOfType('mail:found')).toEqual([]);
    // The rule itself works: new mail is sorted.
    imap!.deliver('INBOX', seed('E'));
    await waitFor('the rule', () => row('E')?.folder_id === h.folderByRole(acc, 'trash').id, 15_000);
    expect(subjects()).toEqual(['A', 'B', 'C', 'D']);
  });

  it('nothing is missing: every folder is in the log, and the app says nothing', async () => {
    await boot({ inbox: [seed('A')] });
    await restart('');
    await allChecked();
    expect(checks().every((l) => l.missing === 0 && l.fetched === 0)).toBe(true);
    await quiet();
    expect(h.eventsOfType('mail:found')).toEqual([]);
  });

  it('the connection breaks in the middle: the check is not done, and ends after the next connect', async () => {
    await boot({ inbox: [seed('A', 5), seed('B', 3), seed('C')] });
    await h.engine.shutdown();
    const d = new Database(opts.dbFile!);
    d.exec(lose('A'));
    d.close();
    await start({ gapCheckDelayMs: OFF });
    h.engine.start();
    await synced();
    await checkIn(300);
    imap!.dropOnCommands(['UID SEARCH']);
    const logins = imap!.loginCount();
    await waitFor('the check lost its connection', () => imap!.loginCount() > logins);
    await quiet(800);
    expect(checks().filter((l) => l.role === 'inbox')).toEqual([]);
    expect(subjects()).toEqual(['B', 'C']);
    imap!.allowCommands();
    await call('accounts.reconnect', { accountId: acc });
    await waitFor('found', () => subjects().length === 3, 20_000);
    await allChecked();
  });

  it('nothing is compared while a move waits: the moved mail does not come back, and the missing one does later', async () => {
    await boot({ inbox: [seed('A', 5), seed('B', 3), seed('C')], folders: { Projects: [] } });
    const held = imap!.holdCommands(['UID MOVE', 'UID COPY']);
    await restart(lose('C'), { gapCheckDelayMs: OFF });
    const to = h.folderByPath(acc, 'Projects').id;
    const id = row('A')!.id;
    await checkIn(500);
    await call('messages.apply', { messageIds: [id], action: { type: 'move', destFolderId: to } });
    await waitFor('waits at the server', () => held.held() > 0);
    await quiet(1500);
    expect(subjects()).toEqual(['B']);
    expect(checks()).toEqual([]);
    held.release();
    imap!.allowCommands();
    await h.engine.actions.drain();
    await call('accounts.reconnect', { accountId: acc }); // (else it looks again in two minutes)
    await waitFor('the missing mail', () => subjects().includes('C'), 20_000);
    await allChecked();
    expect(subjects()).toEqual(['B', 'C']);
    expect(subjects(to)).toEqual(['A']);
  });
});

describe('the line adds up all accounts', () => {
  /** Lose some mail of each account, start again with the check, and wait until the app had time to say it. */
  async function loseAndCheck(first: string[], second: string[]): Promise<void> {
    await boot({ inbox: [seed('A', 5), seed('B', 3), seed('C')] });
    const other = (await h.addAccount({ email: 'other@example.com' })).id;
    const allSynced = () =>
      waitFor('both accounts synced', () => {
        const states = h.engine.sessions.statuses().map((s) => s.state);
        const folders = db()
          .prepare('SELECT COUNT(DISTINCT account_id) AS accounts, SUM(uidnext IS NULL) AS unsynced FROM folder WHERE selectable = 1')
          .get() as { accounts: number; unsynced: number };
        return states.length === 2 && states.every((s) => s === 'online') && folders.accounts === 2 && folders.unsynced === 0;
      });
    await allSynced();
    await h.engine.shutdown();
    const d = new Database(opts.dbFile!);
    for (const [id, gone] of [[acc, first], [other, second]] as const) {
      if (gone.length === 0) continue;
      expect(d.prepare(`${lose(...gone)} AND account_id = ?`).run(id).changes).toBe(gone.length);
    }
    d.close();
    // Long enough that the second account starts before the line of the first one is out.
    await start({ gapCheckDelayMs: 1500 });
    h.engine.start();
    await allSynced();
    await allChecked();
    await waitFor('told', () => h.eventsOfType('mail:found').length > 0);
    await quiet(2500); // no second line
    expect(db().prepare('SELECT COUNT(*) FROM message WHERE folder_id IN (SELECT id FROM folder WHERE role = ?)').pluck().get('inbox')).toBe(6);
  }

  it('two accounts: one line with the sum', async () => {
    await loseAndCheck(['A'], ['B', 'C']);
    expect(h.eventsOfType('mail:found')).toEqual([{ type: 'mail:found', count: 3 }]);
  });

  it('exactly one message: a count of 1, for the singular line', async () => {
    await loseAndCheck([], ['B']);
    expect(h.eventsOfType('mail:found')).toEqual([{ type: 'mail:found', count: 1 }]);
  });
});

describe('together with a repair and with a folder that has new numbers', () => {
  const pin = (id: number) => call('pin.set', { messageIds: [id], pinned: true });
  const pinnedCount = () => db().prepare('SELECT COUNT(*) FROM message WHERE pinned_at IS NOT NULL').pluck().get();
  const noTwins = () =>
    expect(db().prepare('SELECT COUNT(*) FROM (SELECT 1 FROM message GROUP BY folder_id, message_id HAVING COUNT(*) > 1)').pluck().get()).toBe(0);

  async function backup(): Promise<void> {
    await h.engine.shutdown();
    const d = new Database(opts.dbFile!);
    backupNow(d, { dataDir: dir, now: Date.now() });
    d.close();
  }
  async function repair(over: HarnessOptions): Promise<void> {
    for (const s of ['-wal', '-shm']) await rm(opts.dbFile! + s, { force: true });
    writeFileSync(opts.dbFile!, 'garbage garbage garbage');
    openMailDatabase({ dataDir: dir, recovery: 'repair', log: nullLogger() }).db.close();
    await start(over);
    h.engine.start();
    await synced();
  }

  it('repair first, then the check: the kept row is not fetched again', async () => {
    await boot({ inbox: [seed('Old', 200), seed('A', 5), seed('B')] });
    await call('sync.loadOlder', { scope: { kind: 'folder', folderId: inbox() } });
    await waitFor('older mail', () => subjects().length === 3);
    const id = row('Old')!.id;
    await pin(id);
    await backup();
    imap!.resetMailbox('INBOX', [seed('A', 5), seed('Old', 200), seed('B')]);
    await repair({ gapCheckDelayMs: 50 });
    await allChecked();
    expect(checks().every((l) => l.fetched === 0)).toBe(true);
    expect(row('Old')).toMatchObject({ id, uid: 2 });
    expect(pinnedCount()).toBe(1);
    expect(subjects()).toEqual(['A', 'B', 'Old']);
    noTwins();
    expect(h.eventsOfType('mail:found')).toEqual([]);
  });

  it('the check first, then a repair: it runs again, and finds nothing twice', async () => {
    await boot({ inbox: [seed('A', 5), seed('B', 3), seed('C')] });
    await restart(lose('A'));
    await allChecked();
    expect(subjects()).toEqual(['A', 'B', 'C']);
    const id = row('A')!.id;
    await pin(id);
    await backup();
    await repair({ gapCheckDelayMs: 50 });
    await allChecked();
    expect(checks().every((l) => l.fetched === 0)).toBe(true);
    expect(row('A')).toMatchObject({ id, uid: uidOf('A') });
    expect(pinnedCount()).toBe(1);
    noTwins();
  });

  it('the server numbers a folder again in normal use: pins and snoozes stay with their mail', async () => {
    await boot({ inbox: [seed('Old', 200), seed('Gone', 6), seed('A', 5), seed('B', 3), seed('C')] });
    await call('sync.loadOlder', { scope: { kind: 'folder', folderId: inbox() } });
    await waitFor('older mail', () => subjects().length === 5);
    const [old, gone, b] = ['Old', 'Gone', 'B'].map((s) => row(s)!.id) as [number, number, number];
    await pin(old);
    await pin(gone);
    const until = Date.now() + 5 * DAY;
    db().prepare('UPDATE message SET snoozed_until = ? WHERE id = ?').run(until, b);
    imap!.resetMailbox('INBOX', [seed('B', 3), seed('A', 5), seed('Old', 200), seed('C'), seed('New')]);
    await call('sync.folder', { folderId: inbox() });
    await waitFor('synced again', () => h.engine.ctx.folders.syncState(inbox())!.uidnext !== null && row('New'));
    expect(h.engine.ctx.messages.row(old)).toMatchObject({ subject: 'Old', uid: 3 });
    expect(h.engine.ctx.messages.row(old)!.pinned_at).not.toBeNull();
    expect(h.engine.ctx.messages.row(b)).toMatchObject({ subject: 'B', uid: 1, snoozed_until: until });
    expect(subjects()).toEqual(['A', 'B', 'C', 'New', 'Old']);
    expect(pinnedCount()).toBe(1);
    noTwins();
    await restart('');
    await allChecked();
    expect(checks().every((l) => l.fetched === 0)).toBe(true);
    expect((h.inboxMessages(acc) as MessageHeader[]).map((m) => m.subject)).not.toContain('Gone');
    expect(subjects()).toEqual(['A', 'B', 'C', 'New', 'Old']);
  });
});

it('a busy day on a slow server: missing mail is found although the user clicks all the time', async () => {
  // All times are a fortieth of the real ones: each search takes 25 s, and there is a click every 4 s.
  const real = (sec: number) => (sec * 1000) / 40;
  await boot({ inbox: [seed('A', 20), seed('B', 15), seed('C')] });
  const search = imap!.raw.getCommandHandler('UID SEARCH');
  await restart(lose('B'), {
    gapCheckDelayMs: OFF,
    connTimings: { openSilenceMs: real(5), readSilenceMs: real(20), backgroundLongMs: real(5) },
  });
  h.settings.maxWorkConnectionsPerAccount = 1;
  if (!search) throw new Error('no search');
  await checkIn(real(15));
  let asked = 0;
  let askedAtAnswer = 0;
  imap!.raw.setCommandHandler('UID SEARCH', (c, parsed, data, callback) => {
    asked++;
    setTimeout(() => {
      if (!c.socket) return; // (it was closed meanwhile)
      askedAtAnswer ||= asked;
      search(c, parsed, data, callback);
    }, real(25));
  });
  const clicks: Promise<unknown>[] = [];
  const clicking = setInterval(() => void clicks.push(h.engine.sessions.get(acc).run('user', (c) => c.noop()).catch(() => undefined)), real(4));
  try {
    await waitFor('found again', () => subjects().includes('B'), real(600));
    expect(askedAtAnswer).toBe(2); // ended for a click once, and then it had more time (the next folder asks after that)
  } finally {
    clearInterval(clicking);
  }
  await Promise.all(clicks);
}, 90_000);

it.each(['offline', 'the line drops while it is read'])('Undo of a move that knows only an old number, %s: the check brings the mail back', async (how) => {
  await boot({ inbox: ['One', 'Two', 'Three'].map((s) => seed(s)), folders: { Projects: [] } }, { gapCheckDelayMs: 50 });
  await allChecked();
  const net = async (online: boolean) => {
    await call('system.networkChanged', { online });
    const state = online ? 'online' : 'offline';
    await waitFor(state, () => h.engine.sessions.statuses()[0]?.state === state);
  };
  await call('pin.set', { messageIds: [row('Two')!.id], pinned: true });
  await net(false);
  const { undoToken } = await call<ApplyActionRes>('messages.apply', {
    messageIds: [row('Two')!.id],
    action: { type: 'move', destFolderId: h.folderByPath(acc, 'Projects').id },
  });
  // (The server numbered the Inbox again, and the move could not look for its mail since. Rare: found by randomMoves 1571.)
  const [op] = [...h.engine.actions.queue.moveOps()];
  op!.p = { ...op!.p, srcUv: op!.p.srcUv! - 1 };
  h.engine.actions.queue.persistPayload(op!);
  h.engine.ctx.gapCheckDelayMs = 3_600_000;

  let breaks = false;
  if (how !== 'offline') {
    imap!.rejectNext(['UID MOVE'], { code: 'UNAVAILABLE', times: 1_000 });
    const search = imap!.raw.getCommandHandler('UID SEARCH') as (...a: unknown[]) => void;
    imap!.raw.setCommandHandler('UID SEARCH', ((...a: unknown[]) => {
      if (!breaks || !/message-id/i.test(JSON.stringify(a[1]))) return search(...a);
      imap!.dropConnections();
    }) as never);
    await net(true);
    await waitFor('the move was refused and rests', () => op!.attempts > 0 && !op!.inFlight);
    op!.p = { ...op!.p, srcUv: op!.p.srcUv! - 1 };
    breaks = true;
  }
  await call('messages.undo', { undoToken });
  if (how === 'offline') await net(true);
  else await waitFor('the read failed', () => lines.some((l) => l.msg === 'reading moved mail again failed'));
  breaks = false;
  await quiet();
  expect(subjects()).toEqual(['One', 'Three']); // (a sync alone does not see it: its number is below the newest)

  h.engine.ctx.gapCheckDelayMs = 50;
  await waitFor('it is back', async () => {
    await h.engine.sessions.get(acc).syncFolderById(inbox()).catch(() => undefined);
    return subjects().length === 3;
  });
  expect([subjects(), h.engine.actions.count(acc), row('Two')!.pinned_at !== null]).toEqual([['One', 'Three', 'Two'], 0, true]);
});
