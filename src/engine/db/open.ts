// Opens <data>/mail.db for the engine, and repairs it when the user asked for that.
//
// A repair builds a new database next to the old one and swaps them at the end:
//   1. mail.db.building : a new, empty database. The essential data is copied into it, first from the old
//      file as far as it is readable, then from the newest good backup for tables with damage.
//   2. mail.db.ready    : the finished new database (a rename, so it exists complete or not at all).
//   3. The old files move to <data>/damaged/ and the new one becomes mail.db.
// If the app stops in step 3, the next start sees mail.db.ready and finishes the swap. The old file is
// never deleted. Passwords (secrets.bin) and settings (settings.json) are other files and stay as they are.
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import type { DbRecovery, DbRepairSummary } from '../../shared/internal';
import { longTask } from '../longTask';
import type { Logger } from '../logger';
import { backupNow, isGoodBackup, listBackups, stamp } from './backup';
import { openDatabase, type Db } from './connection';
import { isCorrupt, MissingDatabaseError } from './dbErrors';
import { beginCopy, copyAll, finishCopy, raiseSequence } from './essentials';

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
  complete: boolean;
}

/**
 * Unsent mail after a repair. The data may be older than what really happened, so nothing goes out a
 * second time by itself:
 *   - Every waiting Outbox row becomes "failed, may have been sent" (maybe_sent). The Outbox only looks
 *     for such a message in the Sent folder; it is sent again only when the user says so.
 *   - A row of a backup whose message file is gone was sent or cancelled since then: it is dropped. (The
 *     file is deleted when a message is finished.) A row of the live database stays: it can be edited.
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
      if (!/^\d{1,12}\.eml$/.test(name) || used.has(name)) continue;
      mkdirSync(dir, { recursive: true });
      renameSafely(join(dataDir, folder, name), join(dir, `${folder}-${name}`));
      looseFiles++;
    }
  }
  return { looseFiles, looseDir: looseFiles > 0 ? dir : null };
}

type Kept = Omit<DbRepairSummary, 'movedTo' | 'looseFiles' | 'looseDir'>;

function build(o: OpenMailOptions): Kept {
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
    old = openDamaged(file, o.nativeBinding);
    let damaged: Set<string> | 'all' = 'all';
    if (old) {
      damaged = copyAll(old, dst, { pendingOps: true }).damaged;
      const accounts = (dst.prepare('SELECT COUNT(*) AS n FROM account').get() as { n: number }).n;
      if (accounts === 0) damaged = 'all'; // nothing useful in it
      o.log.warn({ damaged: damaged === 'all' ? damaged : [...damaged], accounts }, 'read what was left of the mail database');
    }
    const known = { outbox: new Set(idsOf('outbox')), scheduled: new Set(idsOf('scheduled_send')) };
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
    calmOutgoing(dst, {
      outbox: new Set(idsOf('outbox').filter((id) => !known.outbox.has(id))),
      scheduled: new Set(idsOf('scheduled_send').filter((id) => !known.scheduled.has(id))),
      complete: damaged !== 'all' && !damaged.has('outbox') && !damaged.has('scheduled_send'),
    });
    raiseSequence(dst, 'outbox', highestFile(join(o.dataDir, 'outbox')));
    raiseSequence(dst, 'scheduled_send', highestFile(join(o.dataDir, 'scheduled')));
    finishCopy(dst);
    const check = dst.pragma('integrity_check', { simple: true });
    if (check !== 'ok') throw new Error(`the new database is not good: ${String(check)}`);
    done = true;
    const n = (sql: string) => (dst.prepare(sql).get() as { n: number }).n;
    return {
      backupAt,
      accounts: n('SELECT COUNT(*) AS n FROM account'),
      rules: n('SELECT COUNT(*) AS n FROM rules'),
      scheduled: n('SELECT COUNT(*) AS n FROM scheduled_send'),
      drafts: n('SELECT COUNT(*) AS n FROM draft_state WHERE server_dirty = 1'),
      outbox: n('SELECT COUNT(*) AS n FROM outbox'),
      marked: n('SELECT COUNT(*) AS n FROM message WHERE pinned_at IS NOT NULL OR snoozed_until IS NOT NULL'),
    };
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
  if (finishSwap(o.dataDir, now)) o.log.warn('finished a repair of the mail database that was interrupted');

  let repaired: DbRepairSummary | undefined;
  if (o.recovery === 'repair') {
    const kept = longTask('database repair', () => build(o));
    renameSafely(`${file}.building`, `${file}.ready`);
    repaired = { movedTo: finishSwap(o.dataDir, now), ...kept, looseFiles: 0, looseDir: null };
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
  if (repaired) {
    try {
      Object.assign(repaired, setLooseFilesAside(db, o.dataDir, now));
    } catch (e) {
      o.log.warn({ err: text(e) }, 'could not move the files of unsent mail aside');
    }
    o.log.warn({ repaired }, 'the mail database was repaired');
  }
  return { db, ...(repaired ? { repaired } : {}) };
}
