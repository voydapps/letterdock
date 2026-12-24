// Opens <data>/mail.db for the engine, and repairs it when the user asked for that.
//
// A repair builds a new database next to the old one and swaps them at the end:
//   1. mail.db.building : a new, empty database. The essential data is copied into it, first from the old
//      file as far as it is readable, then from the newest good backup for tables with damage.
//   2. mail.db.ready    : the finished new database (a rename, so it exists complete or not at all).
//   3. The old files move to <data>/damaged/ and the new one becomes mail.db.
// If the app stops in step 3, the next start sees mail.db.ready and finishes the swap. The old file is
// never deleted. Passwords (secrets.bin) and settings (settings.json) are other files and stay as they are.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import type { DbRecovery, DbRepairSummary } from '../../shared/internal';
import { longTask } from '../longTask';
import type { Logger } from '../logger';
import { backupNow, isGoodBackup, listBackups, removedAccounts, stamp } from './backup';
import { openDatabase, type Db } from './connection';
import { isCorrupt, MissingDatabaseError } from './dbErrors';
import { beginCopy, copyAll, finishCopy, raiseSequence, REPAIR_LOOSE_KEY, REPAIR_SUMMARY_KEY } from './essentials';
import { goOnAbove } from './ids';

export const DB_FILE = 'mail.db';
export const DAMAGED_DIR = 'damaged';
/** A backup this new is good enough before a database update. */
const RECENT_BACKUP_MS = 10 * 60_000;
/** Shown between "This message may have been sent." and "Check with the receiver before you send it again." */
export const OUTBOX_AFTER_REPAIR = 'The mail database was repaired while it waited in the Outbox.';

export interface OpenMailOptions {
  dataDir: string;
  nativeBinding?: string;
  recovery?: DbRecovery;
  log: Pick<Logger, 'info' | 'warn'>;
  now?: () => number;
}

export interface OpenedMail {
  db: Db;
  repaired?: DbRepairSummary;
}

const text = (e: unknown): string => String((e as Error)?.message ?? e);

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows refuses a rename while a virus scanner or the engine that just stopped holds the file. */
function renameSafely(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (i >= 10 || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw e;
      pause(200);
    }
  }
}

function removeDb(path: string): void {
  for (const s of ['', '-wal', '-shm', '-journal']) rmSync(path + s, { force: true });
}

/** Step 3 of a repair. Safe to call at every start: does nothing without a finished new database. */
function finishSwap(dataDir: string, now: number): string | null {
  const file = join(dataDir, DB_FILE);
  const ready = `${file}.ready`;
  if (!existsSync(ready)) return null;
  const dir = join(dataDir, DAMAGED_DIR);
  let movedTo: string | null = null;
  // The database file goes last: a log file (-wal) that stays behind would be applied to the new one.
  for (const suffix of ['-wal', '-shm', '-journal', '']) {
    if (!existsSync(file + suffix)) continue;
    // Without content (or only a working copy of the log file): nothing to keep.
    if (suffix === '-shm' || (suffix !== '' && statSync(file + suffix).size === 0)) {
      rmSync(file + suffix, { force: true });
      continue;
    }
    mkdirSync(dir, { recursive: true });
    const to = join(dir, `mail-${stamp(now)}.db`);
    renameSafely(file + suffix, to + suffix);
    if (suffix === '') movedTo = to;
  }
  renameSafely(ready, file);
  return movedTo;
}

/** The highest number of a kept message file (<data>/outbox/17.eml), so no new message overwrites it. */
function highestFile(dir: string): number {
  try {
    return Math.max(0, ...readdirSync(dir).map((n) => Number(/^(\d{1,12})\.eml$/.exec(n)?.[1] ?? 0)));
  } catch {
    return 0;
  }
}

/** There is a file with something in it. (A crash or a full disk can leave an empty one behind.) */
function hasContent(file: string): boolean {
  return existsSync(file) && statSync(file).size > 0;
}

/**
 * Opens a database that may be damaged. Null when nothing can be read from it. Throws when it only cannot
 * be read NOW (locked, no permission): a good database must never be put aside for that.
 */
function openDamaged(file: string, nativeBinding?: string): Db | null {
  if (!hasContent(file)) return null;
  let db: Db | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}) });
    try {
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    } catch {
      db.pragma('writable_schema = ON'); // reads as much as possible of a damaged table list
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    }
    return db;
  } catch (e) {
    db?.close();
    const code = String((e as { code?: string }).code ?? '');
    if (isCorrupt(e) || code === 'SQLITE_ERROR' || code.startsWith('SQLITE_IOERR')) return null;
    throw e;
  }
}

/** Rows that came from a backup, and whether the live tables could be read completely. */
interface OutgoingSource {
  outbox: Set<number>;
  scheduled: Set<number>;
  drafts: Set<string>;
  complete: boolean;
}

/**
 * Unsent mail after a repair. The data may be older than what really happened, so nothing goes out a
 * second time by itself:
 *   - Every waiting Outbox row becomes "failed, may have been sent" (maybe_sent). The Outbox only looks
 *     for such a message in the Sent folder; it is sent again only when the user says so.
 *   - A row of a backup whose message file is gone was sent or cancelled since then: it is dropped. (The
 *     file is deleted when a message is finished.) A row of the live database stays: it can be edited.
 *   - A "failed" row of a backup is uncertain too: the user may have sent it again since then.
 *   - Scheduled mail is "held" (the user decides) when it comes from a backup, when the tables were
 *     damaged, or when it was on its way and its Outbox row is lost.
 */
function calmOutgoing(db: Db, from: OutgoingSource): void {
  const files = (table: string) =>
    db.prepare(`SELECT id, raw_path AS path FROM ${table}`).all() as { id: number; path: string | null }[];
  const gone = (r: { path: string | null }) => !r.path || !existsSync(r.path);
  for (const r of files('outbox')) {
    if (from.outbox.has(r.id) && gone(r)) db.prepare('DELETE FROM outbox WHERE id = ?').run(r.id);
  }
  db.prepare("UPDATE outbox SET state = 'failed', maybe_sent = 1, last_error = ? WHERE state IN ('queued', 'sending')").run(OUTBOX_AFTER_REPAIR);
  const failed = db.prepare("UPDATE outbox SET maybe_sent = 1, last_error = ? WHERE id = ? AND state = 'failed'");
  for (const id of from.outbox) failed.run(OUTBOX_AFTER_REPAIR, id);
  const hold = db.prepare("UPDATE scheduled_send SET status = 'held', outbox_id = NULL, sending_since = NULL WHERE id = ?");
  for (const r of files('scheduled_send')) {
    if (!from.scheduled.has(r.id)) continue;
    if (gone(r)) db.prepare('DELETE FROM scheduled_send WHERE id = ?').run(r.id);
    else hold.run(r.id);
  }
  const inOutbox = new Set<number>();
  for (const r of db.prepare('SELECT meta_json AS j FROM outbox').all() as { j: string | null }[]) {
    try {
      const id = (JSON.parse(r.j ?? '{}') as { scheduledId?: unknown }).scheduledId;
      if (typeof id === 'number') inOutbox.add(id);
    } catch {
      /* damaged: its scheduled row is held below */
    }
  }
  for (const r of db.prepare("SELECT id, status FROM scheduled_send WHERE status IN ('scheduled', 'sending')").all() as { id: number; status: string }[]) {
    if (r.status === 'sending' ? !inOutbox.has(r.id) : !from.complete) hold.run(r.id);
  }
  for (const f of db.prepare('SELECT token, path FROM compose_file').all() as { token: string; path: string }[]) {
    if (!existsSync(f.path)) db.prepare('DELETE FROM compose_file WHERE token = ?').run(f.token);
  }
}

/** The same draft with the same text always gets the same Message-ID. */
function restoredMessageId(email: string, draftId: string, text: string): string {
  const h = createHash('sha256').update(`${draftId}\n${text}`).digest('hex');
  const domain = email.split('@')[1]?.trim() || 'letterdock.local';
  return `<${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}@${domain}>`;
}

/**
 * Drafts from a backup are older than what the server may have by now, and uploading one replaces every
 * copy with its Message-ID. So:
 *   - what the server had already at the time of the backup is dropped: it is listed again from there;
 *   - text that was not uploaded yet stays, as a draft of its own. Its new Message-ID is made from the text,
 *     so another repair from the same backup finds the copy that the first one uploaded (`check_mid` set:
 *     the server is asked for both IDs before the upload, see ComposeService.stillUnsent);
 *   - a draft that is known to be sent, scheduled or thrown away since then is dropped. (When the live
 *     tables are gone too, the Sent folder tells: `check_mid`.)
 */
function calmDrafts(db: Db, ids: Set<string>): void {
  const drop = db.prepare('DELETE FROM draft_state WHERE draft_id = ?');
  const keep = db.prepare(
    `UPDATE draft_state SET message_id = ?, check_mid = COALESCE(check_mid, message_id), server_dirty = 1, server_folder_id = NULL,
       local_message_pk = NULL, server_mark = NULL, lost = 0 WHERE draft_id = ?`,
  );
  const inUse = new Set<string>();
  const uses = [
    "SELECT json_extract(meta_json, '$.req.draftId') AS id FROM outbox WHERE json_valid(meta_json)",
    'SELECT draft_id AS id FROM scheduled_send',
  ];
  for (const sql of uses) for (const r of db.prepare(sql).all() as { id: string | null }[]) if (r.id) inUse.add(r.id);
  const finished = db.prepare(
    `SELECT 1 FROM contact_sent_mid WHERE account_id = @a AND message_id = @m
     UNION SELECT 1 FROM draft_tombstone WHERE account_id = @a AND message_id = @m`,
  );
  const rows = db
    .prepare(
      `SELECT d.draft_id AS id, d.account_id AS a, d.message_id AS m, d.check_mid AS was, d.content_json AS text,
              d.server_dirty = 0 AND d.server_folder_id IS NOT NULL AND d.rev > 0 AS uploaded, a.email AS email
         FROM draft_state d LEFT JOIN account a ON a.id = d.account_id`,
    )
    .all() as { id: string; a: string; m: string; was: string | null; text: string | null; uploaded: number; email: string | null }[];
  for (const r of rows) {
    if (!ids.has(r.id)) continue;
    const mid = restoredMessageId(r.email ?? '', r.id, r.text ?? '');
    const over = [r.m, r.was, mid].some((m) => m !== null && finished.get({ a: r.a, m }));
    if (!r.text || r.uploaded || inUse.has(r.id) || over) drop.run(r.id);
    else keep.run(mid, r.id);
  }
}

/**
 * Orders to delete a copy of a draft on the server. In an old backup they are out of date: the draft may
 * be in use again. Leaving them out can only leave an extra copy in Drafts.
 */
const NOT_FROM_BACKUP = new Set(['draft_tombstone', 'draft_old_copy']);

/**
 * Files of unsent and scheduled messages that no row of the new database names. The normal clean-up would
 * delete them later, but after a repair they can be the only copy of what the user wrote: move them to the
 * old database file. (Some may have been sent: only the user can tell.)
 */
function setLooseFilesAside(db: Db, dataDir: string, now: number): { looseFiles: number; looseDir: string | null } {
  const dir = join(dataDir, DAMAGED_DIR, `unsent-${stamp(now)}`);
  let looseFiles = 0;
  for (const [folder, table] of [['outbox', 'outbox'], ['scheduled', 'scheduled_send']] as const) {
    const used = new Set((db.prepare(`SELECT raw_path AS p FROM ${table}`).all() as { p: string | null }[]).map((r) => basename(r.p ?? '')));
    for (const name of existsSync(join(dataDir, folder)) ? readdirSync(join(dataDir, folder)) : []) {
      // (Both kinds of names: 17.eml from versions before 0.7, and a random one since then.)
      if (!/\.eml$/i.test(name) || used.has(name)) continue;
      mkdirSync(dir, { recursive: true });
      renameSafely(join(dataDir, folder, name), join(dir, `${folder}-${name}`));
      looseFiles++;
    }
  }
  return { looseFiles, looseDir: looseFiles > 0 ? dir : null };
}

/** The newest database file that a repair put aside. */
function lastDamaged(dataDir: string): string | null {
  const dir = join(dataDir, DAMAGED_DIR);
  if (!existsSync(dir)) return null;
  const name = readdirSync(dir).filter((n) => /^mail-[\d-]+\.db$/.test(n)).sort().at(-1);
  return name ? join(dir, name) : null;
}

/**
 * The first start with a repaired database (also when the repair was finished by this start): moves loose
 * files aside, and says what was kept. The summary is deleted by repairToldTo() when the engine is up.
 */
function afterRepair(db: Db, o: OpenMailOptions, now: number, movedTo: string | null): DbRepairSummary | undefined {
  const note = (k: string) => (db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v;
  const summary = note(REPAIR_SUMMARY_KEY);
  const loose = note(REPAIR_LOOSE_KEY) !== undefined;
  if (summary === undefined && !loose) return undefined;
  let moved: { looseFiles: number; looseDir: string | null } = { looseFiles: 0, looseDir: null };
  if (loose) {
    try {
      moved = setLooseFilesAside(db, o.dataDir, now);
      db.prepare('DELETE FROM kv WHERE k = ?').run(REPAIR_LOOSE_KEY);
    } catch (e) {
      o.log.warn({ err: text(e) }, 'could not move the files of unsent mail aside; the next start tries again');
    }
  }
  if (summary === undefined) return undefined;
  const repaired: DbRepairSummary = { movedTo: movedTo ?? lastDamaged(o.dataDir), ...(JSON.parse(summary) as Kept), ...moved };
  o.log.warn({ repaired }, 'the mail database was repaired');
  return repaired;
}

/** The engine runs, so main shows what the repair kept: once is enough. */
export function repairToldTo(db: Db): void {
  db.prepare('DELETE FROM kv WHERE k = ?').run(REPAIR_SUMMARY_KEY);
}

type Kept = Omit<DbRepairSummary, 'movedTo' | 'looseFiles' | 'looseDir'>;

function build(o: OpenMailOptions): void {
  const file = join(o.dataDir, DB_FILE);
  const building = `${file}.building`;
  const fromBackupFile = `${file}.from-backup`;
  removeDb(building);
  const dst = openDatabase(building, { nativeBinding: o.nativeBinding });
  let done = false;
  let old: Db | null = null;
  let backupDb: Db | null = null;
  let backupAt: number | null = null;
  try {
    beginCopy(dst);
    const idsOf = (table: 'outbox' | 'scheduled_send') =>
      (dst.prepare(`SELECT id FROM ${table}`).all() as { id: number }[]).map((r) => r.id);
    const draftIds = () => (dst.prepare('SELECT draft_id AS id FROM draft_state').all() as { id: string }[]).map((r) => r.id);
    const accountIds = () => (dst.prepare('SELECT id FROM account').all() as { id: string }[]).map((r) => r.id);
    old = openDamaged(file, o.nativeBinding);
    let damaged: Set<string> | 'all' = 'all';
    if (old) {
      damaged = copyAll(old, dst, { pendingOps: true }).damaged;
      const accounts = (dst.prepare('SELECT COUNT(*) AS n FROM account').get() as { n: number }).n;
      if (accounts === 0) damaged = 'all'; // nothing useful in it
      o.log.warn({ damaged: damaged === 'all' ? damaged : [...damaged], accounts }, 'read what was left of the mail database');
    }
    const known = { outbox: new Set(idsOf('outbox')), scheduled: new Set(idsOf('scheduled_send')), drafts: new Set(draftIds()), accounts: new Set(accountIds()) };
    if (damaged === 'all' || damaged.size > 0) {
      for (const b of listBackups(o.dataDir)) {
        if (!isGoodBackup(b.path, o.nativeBinding)) continue;
        try {
          // A copy of the backup is brought to the current database version first.
          removeDb(fromBackupFile);
          copyFileSync(b.path, fromBackupFile);
          backupDb = openDatabase(fromBackupFile, { nativeBinding: o.nativeBinding });
          copyAll(backupDb, dst, {
            pendingOps: false,
            skip: NOT_FROM_BACKUP,
            ...(damaged === 'all' ? {} : { only: new Set([...damaged, 'message']) }),
          });
          backupAt = b.at;
          break;
        } catch (e) {
          backupDb?.close();
          backupDb = null;
          o.log.warn({ err: text(e) }, 'a backup could not be used');
        }
      }
    }
    // An account that was removed must not come back from a backup that still has it.
    for (const id of removedAccounts(o.dataDir)) {
      if (!known.accounts.has(id)) dst.prepare('DELETE FROM account WHERE id = ?').run(id);
    }
    const from: OutgoingSource = {
      outbox: new Set(idsOf('outbox').filter((id) => !known.outbox.has(id))),
      scheduled: new Set(idsOf('scheduled_send').filter((id) => !known.scheduled.has(id))),
      drafts: new Set(draftIds().filter((id) => !known.drafts.has(id))),
      complete: damaged !== 'all' && !damaged.has('outbox') && !damaged.has('scheduled_send'),
    };
    calmOutgoing(dst, from);
    calmDrafts(dst, from.drafts);
    raiseSequence(dst, 'outbox', highestFile(join(o.dataDir, 'outbox')));
    raiseSequence(dst, 'scheduled_send', highestFile(join(o.dataDir, 'scheduled')));
    goOnAbove(dst, backupDb ? [old, backupDb] : [old]);
    finishCopy(dst);
    const check = dst.pragma('integrity_check', { simple: true });
    if (check !== 'ok') throw new Error(`the new database is not good: ${String(check)}`);
    const n = (sql: string) => (dst.prepare(sql).get() as { n: number }).n;
    const kept: Kept = {
      backupAt,
      accounts: n('SELECT COUNT(*) AS n FROM account'),
      rules: n('SELECT COUNT(*) AS n FROM rules'),
      scheduled: n('SELECT COUNT(*) AS n FROM scheduled_send'),
      drafts: n('SELECT COUNT(*) AS n FROM draft_state WHERE server_dirty = 1'),
      outbox: n('SELECT COUNT(*) AS n FROM outbox'),
      marked: n('SELECT COUNT(*) AS n FROM message WHERE pinned_at IS NOT NULL OR snoozed_until IS NOT NULL'),
    };
    // In the new database itself: also when the app stops before the swap is done, the next start knows.
    const note = dst.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)');
    note.run(REPAIR_SUMMARY_KEY, JSON.stringify(kept));
    note.run(REPAIR_LOOSE_KEY, '1');
    done = true;
  } finally {
    old?.close();
    backupDb?.close();
    removeDb(fromBackupFile);
    dst.close(); // also writes the log file (-wal) into the database
    if (!done) removeDb(building); // for example a full disk: do not make it worse
  }
}

export function openMailDatabase(o: OpenMailOptions): OpenedMail {
  const now = o.now?.() ?? Date.now();
  const file = join(o.dataDir, DB_FILE);
  mkdirSync(o.dataDir, { recursive: true });
  const interrupted = existsSync(`${file}.ready`);
  let movedTo = finishSwap(o.dataDir, now);
  if (interrupted) o.log.warn('finished a repair of the mail database that was interrupted');

  if (o.recovery === 'repair') {
    longTask('database repair', () => build(o));
    renameSafely(`${file}.building`, `${file}.ready`);
    movedTo = finishSwap(o.dataDir, now);
  } else if (!hasContent(file) && o.recovery !== 'fresh' && listBackups(o.dataDir).length > 0) {
    throw new MissingDatabaseError();
  }

  const db = openDatabase(file, {
    nativeBinding: o.nativeBinding,
    beforeMigrate: (d) => {
      // "Try again" after a failed update must not push out the older backups.
      const last = listBackups(o.dataDir)[0];
      if (last && now - last.at >= 0 && now - last.at < RECENT_BACKUP_MS) return;
      const t = performance.now();
      try {
        const path = backupNow(d, { dataDir: o.dataDir, now, nativeBinding: o.nativeBinding });
        o.log.info({ path, ms: Math.round(performance.now() - t) }, 'backup before the database update');
      } catch (e) {
        // The update itself is all or nothing (one transaction per step), so it may go on. Damage shows
        // up as a problem of its own.
        o.log.warn({ err: text(e) }, 'could not make a backup before the database update');
      }
    },
  });
  const repaired = afterRepair(db, o, now, movedTo);
  return { db, ...(repaired ? { repaired } : {}) };
}
