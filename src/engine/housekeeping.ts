// Slow, unimportant jobs that run while the user does nothing: the weekly backup, a look at the health
// of the database, old attachment files, and Message-IDs of conversations that are gone. One job at a
// time, in small steps with pauses, so the engine always answers.
import Database from 'better-sqlite3';
import type { EngineContext } from './context';
import { backupSteps, clearRemovedAccounts, forgetRemovedAccount, listBackups, noteRemovedAccount, removedAccounts } from './db/backup';
import type { Db } from './db/connection';
import { isCorrupt, noteDbError } from './db/dbErrors';
import { longTask } from './longTask';
import { sweepAttachments } from './messages/attachmentSweep';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const BACKUP_EVERY_MS = 7 * DAY;
export const CHECK_EVERY_MS = 30 * DAY;
const SWEEP_EVERY_MS = DAY;
const PRUNE_EVERY_MS = 7 * DAY;
const FIRST_LOOK_MS = 3 * MINUTE;
const LOOK_EVERY_MS = 10 * MINUTE;
/** No request from the windows for this long counts as idle. */
const IDLE_MS = MINUTE;
/** Right after a request the engine belongs to the user. */
const BUSY_MS = 3000;
/** A job that waits for a quiet moment longer than this runs anyway. */
const PATIENCE_MS = 2 * DAY;
/** In a bigger database the check leaves out the stored bodies and the search index (both can be rebuilt). */
const FULL_CHECK_MAX_BYTES = 200 * 1024 * 1024;
const PRUNE_CHUNK = 1000;

const breathe = (ms = 0): Promise<void> => new Promise((r) => (ms > 0 ? setTimeout(r, ms) : setImmediate(r)));

export interface HousekeepingOptions {
  /** The database file, or null (in memory: no backups). */
  dbFile: string | null;
  nativeBinding?: string;
  /** The mail was opened by an older version since this one closed it. (Runs in a transaction.) */
  onOlderVersion?: () => void;
}

/**
 * Check the database table by table. Returns what is wrong, or null. Throws only for other problems.
 */
export async function checkDatabase(db: Db, stopped: () => boolean = () => false): Promise<string | null> {
  try {
    const bytes = (db.pragma('page_count', { simple: true }) as number) * (db.pragma('page_size', { simple: true }) as number);
    const tables = (
      db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as { name: string; sql: string | null }[]
    ).filter(
      (t) =>
        !/^\s*CREATE\s+VIRTUAL/i.test(t.sql ?? '') &&
        (bytes <= FULL_CHECK_MAX_BYTES || (t.name !== 'body' && !t.name.startsWith('message_fts'))),
    );
    for (const t of tables) {
      if (stopped() || !db.open) return null;
      const res = longTask('database check', () => db.pragma(`quick_check('${t.name.replace(/'/g, "''")}')`)) as {
        quick_check: string;
      }[];
      if (res[0]?.quick_check !== 'ok') return `${t.name}: ${res[0]?.quick_check ?? 'no answer'}`;
      await breathe(20);
    }
    return null;
  } catch (e) {
    if (isCorrupt(e)) return String((e as Error).message);
    throw e;
  }
}

/** Delete Message-IDs whose conversation has no message any more (and is not muted). Returns how many. */
export async function pruneThreadMids(db: Db, stopped: () => boolean = () => false): Promise<number> {
  const page = db.prepare(
    `SELECT account_id AS a, mid AS m FROM thread_mid WHERE (account_id, mid) > (?, ?) ORDER BY account_id, mid LIMIT ${PRUNE_CHUNK}`,
  );
  const del = db.prepare(
    `DELETE FROM thread_mid WHERE (account_id, mid) > (?, ?) AND (account_id, mid) <= (?, ?)
       AND NOT EXISTS (SELECT 1 FROM message m WHERE m.account_id = thread_mid.account_id AND m.thread_id = thread_mid.thread_id)
       AND NOT EXISTS (SELECT 1 FROM muted_threads u WHERE u.account_id = thread_mid.account_id AND u.thread_key = thread_mid.thread_id)`,
  );
  let at = { a: '', m: '' };
  let gone = 0;
  while (!stopped() && db.open) {
    const rows = page.all(at.a, at.m) as { a: string; m: string }[];
    const last = rows[rows.length - 1];
    if (!last) break;
    gone += del.run(at.a, at.m, last.a, last.m).changes;
    at = last;
    await breathe(5);
  }
  return gone;
}

export class Housekeeping {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private running: Promise<void> | null = null;
  private lastRequest = 0;
  private uncleanStart = false;
  /** The start is written down. (Else the end is not either: the next start must see who was here before.) */
  private started = false;
  /** Backups that must not stay (an account was removed). */
  private replaceBackups = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly opts: HousekeepingOptions,
  ) {}

  // ---------- small notes in the kv table ----------

  private note(key: string): string | null {
    return (this.ctx.db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as { v: string } | undefined)?.v ?? null;
  }

  private setNote(key: string, value: string): void {
    this.ctx.db
      .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(key, value);
  }

  // ---------- lifecycle ----------

  start(): void {
    this.stopped = false;
    this.lastRequest = this.ctx.now();
    try {
      const end = this.note('hk.clean_exit');
      this.uncleanStart = end === '0';
      // Up to 0.9.1 the note is 0 while the app runs and 1 after its end. This version ends with 2, and has a note of its
      // own. (Not noticed: this version crashed, and then the older one did too.)
      const older = end === '1' || (end === '0' && this.note('hk.own_exit') === 'closed');
      this.ctx.db.transaction(() => {
        if (older) this.opts.onOlderVersion?.();
        this.setNote('hk.clean_exit', '0');
        this.setNote('hk.own_exit', 'open');
      })();
      this.started = true;
    } catch (e) {
      noteDbError(e);
    }
    // An account was removed, and the app ended before the backups with its data were replaced.
    // (Or it ended just before the account went: then the account is still here.)
    try {
      const here = this.ctx.db.prepare('SELECT 1 FROM account WHERE id = ?');
      for (const id of removedAccounts(this.ctx.dataDir)) if (here.get(id)) this.accountStays(id);
    } catch (e) {
      noteDbError(e);
    }
    this.replaceBackups ||= removedAccounts(this.ctx.dataDir).length > 0;
    this.look(FIRST_LOOK_MS);
  }

  /** The user did something (any request from a window). */
  touch(): void {
    this.lastRequest = this.ctx.now();
  }

  /** The user did something just now. */
  busy(): boolean {
    return Math.abs(this.ctx.now() - this.lastRequest) < BUSY_MS;
  }

  private look(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runDue().finally(() => {
        if (!this.timer) this.look(LOOK_EVERY_MS);
      });
    }, ms);
    this.timer.unref?.();
  }

  /** Ends the running job soon and remembers that the app closed properly. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
    try {
      if (this.started) {
        this.ctx.db.transaction(() => {
          this.setNote('hk.clean_exit', '2');
          this.setNote('hk.own_exit', 'closed');
        })();
      }
    } catch {
      /* the next start checks the database */
    }
  }

  // ---------- the jobs ----------

  private lastRun(key: string): number {
    return Number(this.note(key) ?? '0');
  }

  /** One pass over the jobs that are due. Never throws. (Also the test hook.) */
  runDue(): Promise<void> {
    this.running ??= this.pass()
      .catch((e: unknown) => {
        noteDbError(e);
        this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'a housekeeping job failed');
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async pass(): Promise<void> {
    const now = this.ctx.now();
    const quiet = now - this.lastRequest >= IDLE_MS;
    const due = (last: number, every: number) => {
      const late = now - last - every;
      return !this.stopped && late >= 0 && (quiet || late >= PATIENCE_MS);
    };
    const stopped = () => this.stopped;

    if (this.opts.dbFile && (this.replaceBackups || due(listBackups(this.ctx.dataDir)[0]?.at ?? 0, BACKUP_EVERY_MS))) {
      await this.backup();
    }
    if (due(this.lastRun('hk.check'), this.uncleanStart ? DAY : CHECK_EVERY_MS)) {
      const wrong = await checkDatabase(this.ctx.db, stopped);
      if (this.stopped) return;
      this.uncleanStart = false;
      if (wrong) {
        this.ctx.log.error({ wrong }, 'the mail database is damaged');
        noteDbError(Object.assign(new Error(wrong), { code: 'SQLITE_CORRUPT' }));
        return;
      }
      this.setNote('hk.check', String(now));
    }
    if (due(this.lastRun('hk.sweep'), SWEEP_EVERY_MS)) {
      await sweepAttachments(this.ctx, stopped);
      if (!this.stopped) this.setNote('hk.sweep', String(now));
    }
    if (due(this.lastRun('hk.prune'), PRUNE_EVERY_MS)) {
      const gone = await pruneThreadMids(this.ctx.db, stopped);
      if (gone > 0) this.ctx.log.info({ gone }, 'old conversation links deleted');
      if (!this.stopped) this.setNote('hk.prune', String(now));
    }
  }

  /** Before the account goes: also a stop right after it must not leave its data in the backups. */
  accountRemoving(accountId: string): void {
    if (!this.opts.dbFile) return;
    try {
      noteRemovedAccount(this.ctx.dataDir, accountId);
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not write down that the backups must be replaced');
    }
  }

  /** It could not be removed (a full disk): its data in the backups is wanted again. */
  accountStays(accountId: string): void {
    if (!this.opts.dbFile) return;
    try {
      forgetRemovedAccount(this.ctx.dataDir, accountId);
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not take an account out of the note about removed ones; new backups end it');
      this.accountRemoved();
    }
  }

  /** An account was removed: new backups without it, and the old ones go. */
  accountRemoved(): void {
    this.replaceBackups = true;
    this.look(1000);
  }

  private async backup(): Promise<void> {
    const t = performance.now();
    // A second connection sees one fixed state of the database while the engine goes on writing.
    const src = new Database(this.opts.dbFile!, {
      readonly: true,
      fileMustExist: true,
      ...(this.opts.nativeBinding ? { nativeBinding: this.opts.nativeBinding } : {}),
    });
    const replaceAll = this.replaceBackups;
    try {
      src.exec('BEGIN');
      const steps = backupSteps(src, {
        dataDir: this.ctx.dataDir,
        now: this.ctx.now(),
        nativeBinding: this.opts.nativeBinding,
        replaceAll,
      });
      for (;;) {
        const s = steps.next();
        if (s.done) {
          this.ctx.log.info({ path: s.value, ms: Math.round(performance.now() - t) }, 'backup of the mail database');
          break;
        }
        await breathe();
        if (this.stopped) {
          steps.return(null);
          return;
        }
      }
      if (replaceAll) {
        this.replaceBackups = false;
        clearRemovedAccounts(this.ctx.dataDir);
      }
    } finally {
      src.close();
    }
  }
}
