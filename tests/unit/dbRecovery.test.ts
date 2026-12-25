// The mail database breaks in many ways; the app must open again without losing what cannot be downloaded.
import { spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDir, backupNow, KEEP_BACKUPS, listBackups, noteRemovedAccount } from '../../src/engine/db/backup';
import { openDatabase, type Db } from '../../src/engine/db/connection';
import { dbProblemKind, NewerDatabaseError } from '../../src/engine/db/dbErrors';
import { LATEST_VERSION, MIGRATIONS } from '../../src/engine/db/migrations';
import { DAMAGED_DIR, openMailDatabase, OUTBOX_AFTER_REPAIR, repairToldTo, type OpenMailOptions } from '../../src/engine/db/open';
import { AccountRepo } from '../../src/engine/db/repos/accountRepo';
import { FolderRepo } from '../../src/engine/db/repos/folderRepo';
import { MessageRepo } from '../../src/engine/db/repos/messageRepo';
import { nullLogger } from '../../src/engine/logger';
import { header, makeAccount } from '../helpers';

const NOW = new Date(2026, 11, 23, 12, 0, 0).getTime();
const dirs: string[] = [];
const open: Db[] = [];
afterEach(() => {
  for (const d of open.splice(0)) if (d.open) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ld-dbfix-'));
  dirs.push(d);
  return d;
}
function mail(dataDir: string, over: Partial<OpenMailOptions> = {}) {
  const r = openMailDatabase({ dataDir, log: nullLogger(), now: () => NOW, ...over });
  open.push(r.db);
  return r;
}
const file = (dir: string) => join(dir, 'mail.db');
const n = (db: Db, sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
const kindOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return dbProblemKind(e);
  }
  return 'no error';
};

/** Two accounts, mail with bodies, and one of everything that cannot be downloaded again. */
function seed(dir: string): { pinned: number; plain: number; source: number } {
  const { db } = mail(dir);
  const accounts = new AccountRepo(db);
  accounts.insert(makeAccount(), 1);
  accounts.insert(makeAccount({ id: 'acc-2', email: 'two@example.com', username: 'two@example.com' }), 2);
  const folders = new FolderRepo(db);
  db.prepare("INSERT INTO folder (id, account_id, path, name, role, uidvalidity, uidnext, highestmodseq, oldest_synced_uid, history_complete) VALUES (1,'acc-1','INBOX','Inbox','inbox',77,900,'5',1,1)").run();
  void folders;
  const m = new MessageRepo(db);
  const { added } = m.upsertHeaders(Array.from({ length: 300 }, (_, i) => header({ folderId: 1, uid: i + 1, messageId: `<m${i + 1}@x>` })));
  for (const id of added) {
    m.saveBody(id, { text: 'zebra '.repeat(400), html: `<p>${'z'.repeat(3000)}</p>`, snippet: 'zebra', attachments: [], ftsBodyText: 'zebra' }, 1);
  }
  const [pinned, plain, source] = [added[10]!, added[11]!, added[12]!];
  db.prepare('UPDATE message SET pinned_at = 5, subject = ? WHERE id = ?').run('Pinned one', pinned);
  db.prepare('UPDATE message SET snoozed_until = ? WHERE id = ?').run(NOW + 1e6, added[20]);
  db.prepare("INSERT INTO rules (name, position, conditions_json, created_at) VALUES ('My rule', 1, '[]', 1)").run();
  db.prepare("INSERT INTO draft_state (draft_id, account_id, mode, message_id, content_json, updated_at, server_dirty, source_message_pk) VALUES ('d1','acc-1','reply','<d1@x>','{\"subject\":\"Unsent\"}',1,1,?)").run(source);
  mkdirSync(join(dir, 'scheduled'), { recursive: true });
  mkdirSync(join(dir, 'outbox'), { recursive: true });
  const sched = (id: number, subject: string) => {
    writeFileSync(join(dir, 'scheduled', `${id}.eml`), 'raw');
    db.prepare("INSERT INTO scheduled_send (id, account_id, draft_id, subject, send_at, created_at, raw_path, meta_json, message_id) VALUES (?,'acc-1','x',?,?,1,?,'{\"sourceMessageId\":null}','<s@x>')").run(id, subject, NOW + 1e7, join(dir, 'scheduled', `${id}.eml`));
  };
  sched(5, 'Later mail');
  writeFileSync(join(dir, 'outbox', '9.eml'), 'raw');
  db.prepare("INSERT INTO outbox (id, account_id, raw_path, created_at, state, subject, meta_json) VALUES (9,'acc-1',?,1,'queued','Going out',?)").run(join(dir, 'outbox', '9.eml'), JSON.stringify({ sourceMessageId: 99999 }));
  db.prepare("INSERT INTO image_allow VALUES ('friend@example.com')").run();
  db.prepare("INSERT INTO contact (account_id, address, name) VALUES ('acc-1','pal@example.com','Pal')").run();
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('contacts.backfill', '1'), ('threads_backfill_done', '1'), ('last_message_id', '5000'), ('last_folder_id', '40')").run();
  db.prepare("INSERT INTO muted_threads VALUES ('acc-1', (SELECT thread_id FROM message WHERE id = ?), 1, 1)").run(plain);
  db.prepare("INSERT INTO pending_op (account_id, kind, payload_json, created_at) VALUES ('acc-1','flag',?,1),('acc-1','delete',?,1)").run(
    JSON.stringify({ msgId: added[30], mid: null, folderId: 1, col: 'flag_seen', value: true, prev: false }), JSON.stringify({ msgId: added[31] }));
  db.close();
  return { pinned, plain, source };
}

/** Everything a repair must keep, read from the new database. */
function expectEssentials(db: Db, ids: { pinned: number; source: number }): void {
  expect(new AccountRepo(db).list().map((a) => a.id)).toEqual(['acc-1', 'acc-2']);
  expect(db.prepare('SELECT name FROM rules').all()).toEqual([{ name: 'My rule' }]);
  expect(db.prepare('SELECT draft_id, server_dirty, source_message_pk FROM draft_state').all()).toEqual([{ draft_id: 'd1', server_dirty: 1, source_message_pk: ids.source }]);
  expect(db.prepare('SELECT id, subject, body_state FROM message WHERE pinned_at IS NOT NULL').all()).toEqual([{ id: ids.pinned, subject: 'Pinned one', body_state: 'none' }]);
  expect(n(db, 'SELECT COUNT(*) AS n FROM message WHERE snoozed_until IS NOT NULL')).toBe(1);
  expect(n(db, 'SELECT COUNT(*) AS n FROM scheduled_send')).toBe(1);
  expect(n(db, 'SELECT COUNT(*) AS n FROM image_allow')).toBe(1);
  expect(n(db, 'SELECT COUNT(*) AS n FROM contact')).toBe(1);
  expect(n(db, 'SELECT COUNT(*) AS n FROM muted_threads')).toBe(1);
  expect(db.prepare("SELECT k FROM kv WHERE k <> 'repair.summary' ORDER BY k").all()).toEqual([{ k: 'contacts.backfill' }, { k: 'last_attachment_id' }, { k: 'last_folder_id' }, { k: 'last_message_id' }]);
  // The folder is synced from the start again, but only if it is still the same folder on the server.
  expect(db.prepare('SELECT uidvalidity, uidnext, oldest_synced_uid, history_complete FROM folder').get()).toEqual({ uidvalidity: 77, uidnext: null, oldest_synced_uid: null, history_complete: 0 });
  // Never sent by itself after a repair; the pointer to a message that is gone is cleared.
  expect(db.prepare('SELECT state, maybe_sent, last_error, meta_json FROM outbox').all()).toEqual([{ state: 'failed', maybe_sent: 1, last_error: OUTBOX_AFTER_REPAIR, meta_json: '{"sourceMessageId":null}' }]);
  expect(n(db, 'SELECT COUNT(*) AS n FROM body')).toBe(0);
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  // The kept messages are found by the search.
  expect(db.prepare("SELECT rowid FROM message_fts WHERE message_fts MATCH 'pinned'").all()).toEqual([{ rowid: ids.pinned }]);
}

/** Overwrite whole pages of a table's data with garbage. */
function damage(dir: string, table: string, howMany = 3): void {
  const db = new Database(file(dir));
  db.pragma('wal_checkpoint(TRUNCATE)');
  const size = db.pragma('page_size', { simple: true }) as number;
  const pages = db.prepare("SELECT pageno AS p FROM dbstat WHERE name = ? AND pagetype = 'leaf' ORDER BY p").all(table) as { p: number }[];
  db.close();
  if (howMany === 0) pages.unshift(pages[0]!, pages[0]!); // the only page of a small table
  expect(pages.length).toBeGreaterThan(howMany);
  const fd = openSync(file(dir), 'r+');
  for (const { p } of pages.slice(1, 1 + Math.max(1, howMany))) writeSync(fd, Buffer.alloc(size, 0xab), 0, size, (p - 1) * size);
  closeSync(fd);
}

describe('repair', () => {
  it('a database with damaged pages: everything that cannot be downloaded again is kept', () => {
    const dir = tempDir();
    const ids = seed(dir);
    damage(dir, 'message_fts_data');
    damage(dir, 'body');
    const { db, repaired } = mail(dir, { recovery: 'repair' });
    expectEssentials(db, ids);
    // From the live file: the waiting change is kept, the permanent delete is not repeated.
    expect(db.prepare('SELECT kind FROM pending_op').all()).toEqual([{ kind: 'flag' }]);
    expect(db.prepare('SELECT status FROM scheduled_send').all()).toEqual([{ status: 'scheduled' }]);
    expect(repaired).toMatchObject({ accounts: 2, rules: 1, scheduled: 1, drafts: 1, outbox: 1, marked: 2, backupAt: null });
    // The damaged file is kept, with its date, and nothing else is left lying around.
    expect(repaired!.movedTo).toBe(join(dir, DAMAGED_DIR, 'mail-20261223-120000.db'));
    expect(existsSync(repaired!.movedTo!)).toBe(true);
    db.close();
    expect(readdirSync(dir).filter((f) => f.startsWith('mail')).sort()).toEqual(['mail.db']);
    // New numbers do not collide with files that exist.
    const again = mail(dir).db;
    expect(n(again, "SELECT seq AS n FROM sqlite_sequence WHERE name = 'outbox'")).toBe(9);
  });

  it('the password of a removed account is still to be deleted after a repair', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = mail(dir).db;
    db0.prepare("INSERT INTO kv VALUES ('secret.gone:acc-9', '1')").run();
    db0.close();
    const { db } = mail(dir, { recovery: 'repair' });
    expect(n(db, "SELECT COUNT(*) AS n FROM kv WHERE k = 'secret.gone:acc-9'")).toBe(1);
  });

  it('damage in the message table itself: the readable part and the backup are joined', () => {
    const dir = tempDir();
    const ids = seed(dir);
    const before = new Database(file(dir));
    backupNow(before, { dataDir: dir, now: NOW - 1000 });
    before.close();
    damage(dir, 'message', 12);
    const { db, repaired } = mail(dir, { recovery: 'repair' });
    expectEssentials(db, ids);
    expect(repaired).toMatchObject({ accounts: 2, marked: 2, backupAt: NOW - 1000 });
  });

  it.each([
    ['not a database at all', (f: string) => writeFileSync(f, Buffer.alloc(50_000, 0x41))],
    ['an empty file', (f: string) => writeFileSync(f, '')],
    ['a damaged first page', (f: string) => {
      const fd = openSync(f, 'r+');
      writeSync(fd, Buffer.alloc(4000, 0), 0, 4000, 90);
      closeSync(fd);
    }],
    ['a file cut in half', (f: string) => writeFileSync(f, readFileSync(f).subarray(0, 60_000))],
  ])('%s: the newest good backup is used', (name, breakIt) => {
    const dir = tempDir();
    const ids = seed(dir);
    const db0 = new Database(file(dir));
    const good = backupNow(db0, { dataDir: dir, now: NOW - 86_400_000 })!;
    db0.close();
    // A newer backup that is broken itself must be passed over.
    writeFileSync(join(backupDir(dir), 'mail-20261223-110000.db'), 'junk');
    breakIt(file(dir));
    expect(kindOf(() => mail(dir))).toBe(name === 'an empty file' ? 'missing' : 'corrupt');
    const { db, repaired } = mail(dir, { recovery: 'repair' });
    expectEssentials(db, ids);
    expect(repaired!.backupAt).toBe(NOW - 86_400_000);
    expect(existsSync(good)).toBe(true);
    // Scheduled mail from an old backup waits for the user; old changes are not sent to the server.
    if (name !== 'a file cut in half') {
      expect(db.prepare('SELECT status FROM scheduled_send').all()).toEqual([{ status: 'held' }]);
      expect(n(db, 'SELECT COUNT(*) AS n FROM pending_op')).toBe(0);
    }
  });

  it('mail that left since the backup is not brought back (its file is gone)', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = new Database(file(dir));
    backupNow(db0, { dataDir: dir, now: NOW - 1000 });
    db0.close();
    rmSync(join(dir, 'scheduled', '5.eml'));
    rmSync(join(dir, 'outbox', '9.eml'));
    writeFileSync(join(dir, 'scheduled', '41.eml'), 'made after the backup');
    writeFileSync(file(dir), 'garbage garbage');
    const { db, repaired } = mail(dir, { recovery: 'repair' });
    expect(n(db, 'SELECT COUNT(*) AS n FROM scheduled_send')).toBe(0);
    expect(n(db, 'SELECT COUNT(*) AS n FROM outbox')).toBe(0);
    expect(n(db, "SELECT seq AS n FROM sqlite_sequence WHERE name = 'scheduled_send'")).toBe(41);
    // Its text is not lost (the normal clean-up would delete a file without a row).
    expect(repaired).toMatchObject({ looseFiles: 1, looseDir: join(dir, DAMAGED_DIR, 'unsent-20261223-120000') });
    expect(readFileSync(join(repaired!.looseDir!, 'scheduled-41.eml'), 'utf8')).toBe('made after the backup');
  });

  it('no backup and nothing readable: an empty database, the old file kept', () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(file(dir), 'x'.repeat(9000));
    const { db, repaired } = mail(dir, { recovery: 'repair' });
    expect(repaired).toMatchObject({ accounts: 0, backupAt: null });
    expect(statSync(repaired!.movedTo!).size).toBe(9000);
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_VERSION);
  });

  it('recent changes that are still in the log file (-wal) are not lost', () => {
    const dir = tempDir();
    seed(dir);
    // A process that died: its -wal file is there, the database file is older.
    const script = `const D = require(${JSON.stringify(require.resolve('better-sqlite3'))}); const db = new D(process.argv[1]); db.pragma('journal_mode=WAL'); db.pragma('wal_autocheckpoint=0'); db.prepare("INSERT INTO rules (name, position, conditions_json, created_at) VALUES ('Newest rule', 2, '[]', 1)").run(); process.kill(process.pid, 'SIGKILL');`;
    spawnSync(process.execPath, ['-e', script, file(dir)]);
    expect(statSync(`${file(dir)}-wal`).size).toBeGreaterThan(0);
    const { db, repaired } = mail(dir, { recovery: 'repair' });
    expect(repaired!.rules).toBe(2);
    expect(existsSync(`${repaired!.movedTo}-wal`)).toBe(true);
    expect(db.prepare("SELECT 1 AS n FROM rules WHERE name = 'Newest rule'").get()).toEqual({ n: 1 });
  });

  it('a repair that was interrupted in the middle of the swap is finished at the next start', () => {
    const dir = tempDir();
    const ids = seed(dir);
    const first = mail(dir, { recovery: 'repair' });
    first.db.close();
    // As if the app had stopped after "ready", with the old database and its log file still there.
    renameSync(file(dir), `${file(dir)}.ready`);
    renameSync(first.repaired!.movedTo!, file(dir));
    writeFileSync(`${file(dir)}-wal`, 'old log');
    const { db } = mail(dir, { now: () => NOW + 60_000 });
    expectEssentials(db, ids);
    expect(readdirSync(join(dir, DAMAGED_DIR)).sort()).toEqual(['mail-20261223-120100.db', 'mail-20261223-120100.db-wal']);
    db.close();
    // ... and after the old file was moved already.
    renameSync(file(dir), `${file(dir)}.ready`);
    expectEssentials(mail(dir).db, ids);
  });
});

describe('what a repair must not lose or bring back', () => {
  const uuid = '3f2b8a10-5c4d-4e6f-9a7b-0123456789ab.eml';

  it('the file of an unsent message with a 0.7 name is moved aside, not left for the clean-up', () => {
    const dir = tempDir();
    seed(dir);
    writeFileSync(join(dir, 'outbox', uuid), 'the only copy');
    writeFileSync(file(dir), 'garbage garbage');
    const { repaired } = mail(dir, { recovery: 'repair' });
    expect(readFileSync(join(repaired!.looseDir!, `outbox-${uuid}`), 'utf8')).toBe('the only copy');
    expect(repaired!.looseFiles).toBe(3); // ... and the two old ones, 9.eml and scheduled/5.eml
  });

  it('a repair that is finished by the next start still moves these files and tells the user', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = new Database(file(dir));
    backupNow(db0, { dataDir: dir, now: NOW - 5000 });
    db0.close();
    writeFileSync(join(dir, 'outbox', uuid), 'the only copy');
    writeFileSync(file(dir), 'garbage garbage');
    writeFileSync(join(dir, DAMAGED_DIR), 'in the way'); // the old database cannot be moved: the swap breaks off
    expect(() => mail(dir, { recovery: 'repair' })).toThrow();
    expect(existsSync(`${file(dir)}.ready`)).toBe(true);
    rmSync(join(dir, DAMAGED_DIR));

    const { db, repaired } = mail(dir);
    expect(repaired).toMatchObject({ accounts: 2, rules: 1, backupAt: NOW - 5000, looseFiles: 1, movedTo: join(dir, DAMAGED_DIR, 'mail-20261223-120000.db') });
    expect(readFileSync(join(repaired!.looseDir!, `outbox-${uuid}`), 'utf8')).toBe('the only copy');
    db.close();
    // The app stopped before it could show that: the next start tells it again, until the engine was up once.
    const again = mail(dir);
    expect(again.repaired).toMatchObject({ accounts: 2, looseFiles: 0 });
    repairToldTo(again.db);
    again.db.close();
    expect(mail(dir).repaired).toBeUndefined();
  });

  it('files that cannot be moved now are tried again at the next start', () => {
    const dir = tempDir();
    seed(dir);
    writeFileSync(join(dir, 'outbox', uuid), 'the only copy');
    writeFileSync(file(dir), 'garbage garbage');
    mkdirSync(join(dir, DAMAGED_DIR), { recursive: true });
    writeFileSync(join(dir, DAMAGED_DIR, 'unsent-20261223-120000'), 'in the way');
    const { db } = mail(dir, { recovery: 'repair' });
    expect(existsSync(join(dir, 'outbox', uuid))).toBe(true);
    expect(n(db, "SELECT COUNT(*) AS n FROM kv WHERE k = 'repair.loose'")).toBe(1); // the clean-up waits for this
    db.close();
    const again = mail(dir, { now: () => NOW + 60_000 });
    expect(again.repaired!.looseFiles).toBe(3);
    expect(n(again.db, "SELECT COUNT(*) AS n FROM kv WHERE k = 'repair.loose'")).toBe(0);
  });

  it('drafts of a backup: uploaded ones go, unsaved ones become drafts of their own, finished ones stay away', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = new Database(file(dir));
    const add = (id: string, over: Record<string, unknown>) => {
      const r = { text: '{"x":1}', dirty: 0, folder: null, rev: 0, ...over };
      db0.prepare('INSERT INTO draft_state (draft_id, account_id, mode, message_id, content_json, updated_at, server_dirty, server_folder_id, rev, local_message_pk) VALUES (?,?,?,?,?,1,?,?,?,NULL)').run(id, 'acc-1', 'new', `<${id}@x>`, r.text, r.dirty, r.folder, r.rev);
    };
    add('uploaded', { folder: 1, rev: 3 });
    add('changed', { folder: 1, rev: 4, dirty: 1 });
    add('undone', { folder: 1, rev: 0 }); // the text of a taken-back message: never uploaded
    add('empty', { text: null });
    add('sentSince', { folder: 1, rev: 1, dirty: 1 });
    add('inOutbox', { dirty: 1, rev: 1 });
    db0.prepare("UPDATE outbox SET meta_json = '{\"req\":{\"draftId\":\"inOutbox\"}}'").run();
    backupNow(db0, { dataDir: dir, now: NOW - 1000 });
    db0.prepare("INSERT INTO contact_sent_mid VALUES ('acc-1', '<sentSince@x>', 1)").run();
    db0.close();
    damage(dir, 'draft_state', 0);
    const { db } = mail(dir, { recovery: 'repair' });
    const rows = db.prepare('SELECT draft_id AS id, message_id AS mid, check_mid AS was, server_dirty AS dirty, server_folder_id AS folder FROM draft_state ORDER BY draft_id').all() as { id: string; mid: string; was: string }[];
    expect(rows.map((r) => r.id)).toEqual(['changed', 'd1', 'undone']);
    for (const r of rows) {
      expect(r).toMatchObject({ was: `<${r.id}@x>`, dirty: 1, folder: null });
      expect(r.mid).toMatch(/^<.{36}@example\.com>$/);
    }
    expect(new Set(rows.map((r) => r.mid)).size).toBe(3);
    // Another repair from the same backup gives the same text the same Message-ID, and other text another one.
    db.close();
    writeFileSync(file(dir), 'garbage garbage');
    const again = mail(dir, { recovery: 'repair' }).db;
    // (Now nothing of the live file is left, so only the Sent folder can tell about "sentSince".)
    const read = (from: Db) => from.prepare("SELECT draft_id AS id, message_id AS mid, check_mid AS was FROM draft_state WHERE draft_id <> 'sentSince' ORDER BY draft_id").all() as typeof rows;
    expect(read(again).map((r) => r.mid)).toEqual(rows.map((r) => r.mid));
    // A backup of a repaired database: the Message-ID of before the first repair is still the one to look for.
    again.prepare("UPDATE draft_state SET content_json = '{\"x\":2}' WHERE draft_id = 'undone'").run();
    backupNow(again, { dataDir: dir, now: NOW + 1000 });
    again.close();
    writeFileSync(file(dir), 'garbage garbage');
    const third = read(mail(dir, { recovery: 'repair' }).db);
    expect(third.map((r) => r.was)).toEqual(['<changed@x>', '<d1@x>', '<undone@x>']);
    expect(third.map((r, i) => r.mid === rows[i]!.mid)).toEqual([true, true, false]);
  });

  it('drafts of the live database are left as they are', () => {
    const dir = tempDir();
    seed(dir);
    damage(dir, 'body');
    const { db } = mail(dir, { recovery: 'repair' });
    expect(db.prepare('SELECT message_id, check_mid FROM draft_state').get()).toEqual({ message_id: '<d1@x>', check_mid: null });
  });

  it('a "failed" message of a backup may have been sent since then', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = new Database(file(dir));
    db0.prepare("UPDATE outbox SET state = 'failed', last_error = 'refused'").run();
    backupNow(db0, { dataDir: dir, now: NOW - 1000 });
    db0.close();
    writeFileSync(file(dir), 'garbage garbage');
    const { db } = mail(dir, { recovery: 'repair' });
    expect(db.prepare('SELECT state, maybe_sent, last_error FROM outbox').get()).toEqual({ state: 'failed', maybe_sent: 1, last_error: OUTBOX_AFTER_REPAIR });
  });

  it('an account that was removed does not come back from an older backup', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = new Database(file(dir));
    backupNow(db0, { dataDir: dir, now: NOW - 1000 });
    db0.close();
    noteRemovedAccount(dir, 'acc-1'); // removed, and the app was closed before a new backup was made
    writeFileSync(file(dir), 'garbage garbage');
    const { db } = mail(dir, { recovery: 'repair' });
    expect(new AccountRepo(db).list().map((a) => a.id)).toEqual(['acc-2']);
    expect(n(db, 'SELECT COUNT(*) AS n FROM scheduled_send') + n(db, 'SELECT COUNT(*) AS n FROM draft_state')).toBe(0);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});

describe('opening', () => {
  it('a database of a newer version is refused and not touched; staying with this version keeps the essentials', () => {
    const dir = tempDir();
    const ids = seed(dir);
    const db0 = new Database(file(dir));
    db0.exec(`ALTER TABLE rules ADD COLUMN from_the_future TEXT; CREATE TABLE future (a); PRAGMA user_version = ${LATEST_VERSION + 5}`);
    db0.close();
    const bytes = readFileSync(file(dir));
    expect(() => mail(dir)).toThrow(NewerDatabaseError);
    expect(kindOf(() => mail(dir))).toBe('newer');
    expect(readFileSync(file(dir)).equals(bytes)).toBe(true);
    expectEssentials(mail(dir, { recovery: 'repair' }).db, ids);
  });

  it('a missing database is only a problem when there are backups', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = new Database(file(dir));
    backupNow(db0, { dataDir: dir, now: NOW });
    db0.close();
    rmSync(file(dir));
    expect(kindOf(() => mail(dir))).toBe('missing');
    expect(existsSync(file(dir))).toBe(false);
    const { db } = mail(dir, { recovery: 'fresh' });
    expect(n(db, 'SELECT COUNT(*) AS n FROM account')).toBe(0);
    expect(listBackups(dir)).toHaveLength(1);
    // A first start has no backups: no question.
    expect(mail(tempDir()).repaired).toBeUndefined();
  });

  it('a locked database is reported as locked', () => {
    const dir = tempDir();
    seed(dir);
    const other = new Database(file(dir));
    open.push(other);
    other.pragma('journal_mode = DELETE');
    other.exec('BEGIN EXCLUSIVE');
    expect(kindOf(() => mail(dir))).toBe('locked');
    // Also a repair must not put a database aside that is only locked right now.
    expect(kindOf(() => mail(dir, { recovery: 'repair' }))).toBe('locked');
    expect(existsSync(join(dir, DAMAGED_DIR))).toBe(false);
    other.exec('COMMIT');
    expect(mail(dir).repaired).toBeUndefined();
  }, 30_000);

  it('a full disk during an update: reported as full, the database stays as it was and opens later', () => {
    const dir = tempDir();
    seed(dir);
    const big = { version: LATEST_VERSION + 1, sql: "CREATE TABLE big (a); INSERT INTO big VALUES (zeroblob(3000000)); UPDATE account SET email = 'broken'" };
    const migrations = [...MIGRATIONS, big];
    const full = (d: Db) => d.pragma(`max_page_count = ${d.pragma('page_count', { simple: true }) as number}`);
    expect(kindOf(() => openDatabase(file(dir), { migrations, beforeMigrate: full }))).toBe('full');
    const db = openDatabase(file(dir));
    open.push(db);
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_VERSION);
    expect(new AccountRepo(db).list()[0]!.email).toBe('me@example.com');
  });

  it('the app is killed in the middle of an update: the next start does the update from the start', () => {
    const dir = tempDir();
    seed(dir);
    const script = `const D = require(${JSON.stringify(require.resolve('better-sqlite3'))}); const db = new D(process.argv[1]); db.pragma('journal_mode=WAL');
      db.function('die', () => process.kill(process.pid, 'SIGKILL')); db.pragma('cache_size=5');
      db.transaction(() => { db.exec("ALTER TABLE account ADD COLUMN half TEXT; CREATE TABLE copy AS SELECT * FROM body; UPDATE message SET subject = 'half done'; SELECT 1"); db.pragma('user_version = 99'); db.prepare('SELECT die()').get(); })();`;
    const r = spawnSync(process.execPath, ['-e', script, file(dir)]);
    expect(r.status).not.toBe(0);
    expect(statSync(`${file(dir)}-wal`).size).toBeGreaterThan(100_000); // it really was in the middle
    const { db } = mail(dir);
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_VERSION);
    expect(n(db, "SELECT COUNT(*) AS n FROM message WHERE subject = 'half done'")).toBe(0);
    expect(n(db, 'SELECT COUNT(*) AS n FROM body')).toBe(300);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });
});

describe('nothing is sent a second time after a repair', () => {
  const box = (db: Db) => db.prepare('SELECT id, state, maybe_sent, accepted_at, data_at FROM outbox ORDER BY id').all();
  function outgoing(dir: string): void {
    const db = new Database(file(dir));
    const add = (id: number, state: string, over: Record<string, unknown>, withFile = true) => {
      const path = join(dir, 'outbox', `${id}.eml`);
      if (withFile) writeFileSync(path, 'raw');
      db.prepare('INSERT INTO outbox (id, account_id, raw_path, created_at, state, subject, meta_json, data_at, accepted_at, settled, maybe_sent) VALUES (?,?,?,1,?,?,?,?,?,?,?)').run(
        id, 'acc-1', path, state, `s${id}`, JSON.stringify({ sourceMessageId: null, ...(over.scheduledId ? { scheduledId: over.scheduledId } : {}) }), over.data ?? null, over.accepted ?? null, over.settled ?? 0, over.maybe ?? 0);
    };
    add(20, 'sending', { data: 5 });
    add(21, 'sent', { data: 5, accepted: 6, settled: 1 });
    add(22, 'failed', { data: 5, maybe: 1 });
    add(23, 'failed', {}, false); // its file was lost: the user can still edit it
    add(24, 'queued', { scheduledId: 6 });
    const sched = (id: number, status: string) => {
      const path = join(dir, 'scheduled', `${id}.eml`);
      writeFileSync(path, 'raw');
      db.prepare("INSERT INTO scheduled_send (id, account_id, draft_id, send_at, created_at, status, raw_path, meta_json, message_id, sending_since) VALUES (?,'acc-1','x',1,1,?,?,'{}','<s@x>',5)").run(id, status, path);
    };
    sched(6, 'sending'); // its Outbox row is there
    sched(7, 'sending'); // ... and this one is lost
    db.prepare("INSERT INTO draft_tombstone (account_id, message_id, created_at) VALUES ('acc-1', '<old@x>', 1)").run();
    db.prepare("INSERT INTO draft_old_copy VALUES ('acc-1', '<old2@x>', 1, 5, 77, 1)").run();
    db.prepare("UPDATE draft_state SET source_key = 'fingerprint'").run();
    db.close();
  }

  it('from the live database: waiting mail is "may have been sent", sent mail stays sent', () => {
    const dir = tempDir();
    seed(dir);
    outgoing(dir);
    const { db } = mail(dir, { recovery: 'repair' });
    expect(box(db)).toEqual([
      { id: 9, state: 'failed', maybe_sent: 1, accepted_at: null, data_at: null },
      { id: 20, state: 'failed', maybe_sent: 1, accepted_at: null, data_at: 5 },
      { id: 21, state: 'sent', maybe_sent: 0, accepted_at: 6, data_at: 5 },
      { id: 22, state: 'failed', maybe_sent: 1, accepted_at: null, data_at: 5 },
      { id: 23, state: 'failed', maybe_sent: 0, accepted_at: null, data_at: null },
      { id: 24, state: 'failed', maybe_sent: 1, accepted_at: null, data_at: null },
    ]);
    // 5 waits for its time, 6 is closed by its Outbox row, 7 needs the user.
    expect(db.prepare('SELECT id, status FROM scheduled_send ORDER BY id').all()).toEqual([
      { id: 5, status: 'scheduled' }, { id: 6, status: 'sending' }, { id: 7, status: 'held' },
    ]);
    expect(db.prepare('SELECT source_key FROM draft_state').get()).toEqual({ source_key: 'fingerprint' });
    expect(n(db, 'SELECT COUNT(*) AS n FROM draft_tombstone') + n(db, 'SELECT COUNT(*) AS n FROM draft_old_copy')).toBe(2);
  });

  it('from a backup: the backup has every column; everything waits for the user; finished mail is not brought back', () => {
    const dir = tempDir();
    seed(dir);
    outgoing(dir);
    const db0 = new Database(file(dir));
    const path = backupNow(db0, { dataDir: dir, now: NOW - 1000 })!;
    const live = db0.prepare('SELECT * FROM outbox WHERE id = 22').get();
    db0.close();
    const copy = new Database(path, { readonly: true });
    expect(copy.prepare('SELECT * FROM outbox WHERE id = 22').get()).toEqual(live);
    expect(copy.prepare('SELECT source_key FROM draft_state').get()).toEqual({ source_key: 'fingerprint' });
    copy.close();
    // Since the backup: 20 and 21 were finished, and 7 left.
    for (const f of ['outbox/20.eml', 'outbox/21.eml', 'scheduled/7.eml']) rmSync(join(dir, f));
    writeFileSync(file(dir), 'garbage garbage');
    const { db } = mail(dir, { recovery: 'repair' });
    expect((box(db) as { id: number; state: string }[]).map((r) => [r.id, r.state])).toEqual([[9, 'failed'], [22, 'failed'], [24, 'failed']]);
    expect(db.prepare('SELECT id, status FROM scheduled_send ORDER BY id').all()).toEqual([{ id: 5, status: 'held' }, { id: 6, status: 'held' }]);
    // Old orders to delete drafts on the server are not repeated.
    expect(n(db, 'SELECT COUNT(*) AS n FROM draft_tombstone') + n(db, 'SELECT COUNT(*) AS n FROM draft_old_copy')).toBe(0);
  });
});

describe('backups', () => {
  it('are made before an update, are small, and only the newest three stay', () => {
    const dir = tempDir();
    seed(dir);
    const size = statSync(file(dir)).size;
    // As if one more update were waiting.
    const more = [...MIGRATIONS, { version: LATEST_VERSION + 1, sql: 'CREATE TABLE extra (a)' }];
    const up = openDatabase(file(dir), { migrations: more, beforeMigrate: (d) => backupNow(d, { dataDir: dir, now: NOW }) });
    up.exec(`DROP TABLE extra; PRAGMA user_version = ${LATEST_VERSION}`);
    up.close();
    const { db } = mail(dir);
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_VERSION);
    const [b] = listBackups(dir);
    expect(b!.at).toBe(NOW);
    expect(statSync(b!.path).size).toBeLessThan(size / 4);
    const copy = new Database(b!.path, { readonly: true });
    expect(n(copy, 'SELECT COUNT(*) AS n FROM account')).toBe(2);
    expect(n(copy, 'SELECT COUNT(*) AS n FROM body')).toBe(0);
    expect(n(copy, 'SELECT COUNT(*) AS n FROM pending_op')).toBe(0);
    copy.close();
    for (let i = 1; i <= 5; i++) backupNow(db, { dataDir: dir, now: NOW + i * 1000 });
    expect(listBackups(dir).map((x) => x.at)).toEqual([5, 4, 3].map((i) => NOW + i * 1000));
    expect(KEEP_BACKUPS).toBe(3);
    // No update: no backup at the start.
    db.close();
    mail(dir, { now: () => NOW + 1e6 });
    expect(listBackups(dir)[0]!.at).toBe(NOW + 5000);
  });

  it('after an account was removed no old backup with its data stays', () => {
    const dir = tempDir();
    seed(dir);
    const { db } = mail(dir);
    backupNow(db, { dataDir: dir, now: NOW });
    backupNow(db, { dataDir: dir, now: NOW + 1000 });
    new AccountRepo(db).remove('acc-2');
    backupNow(db, { dataDir: dir, now: NOW + 2000, replaceAll: true });
    expect(listBackups(dir).map((x) => x.at)).toEqual([NOW + 2000]);
    new AccountRepo(db).remove('acc-1');
    expect(backupNow(db, { dataDir: dir, now: NOW + 3000, replaceAll: true })).toBeNull();
    expect(listBackups(dir)).toEqual([]);
  });

  it('a damaged database never replaces a good backup', () => {
    const dir = tempDir();
    seed(dir);
    const db0 = mail(dir).db;
    for (let i = 0; i < 3; i++) backupNow(db0, { dataDir: dir, now: NOW + i * 1000 });
    db0.close();
    damage(dir, 'rules', 0);
    const bad = new Database(file(dir));
    open.push(bad);
    expect(kindOf(() => backupNow(bad, { dataDir: dir, now: NOW + 9000 }))).toBe('corrupt');
    expect(listBackups(dir).map((x) => x.at)).toEqual([2, 1, 0].map((i) => NOW + i * 1000));
    expect(readdirSync(backupDir(dir)).filter((f) => f.includes('tmp'))).toEqual([]);
  });
});
