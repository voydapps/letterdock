// Backups of the part of the mail database that cannot be downloaded again (see essentials.ts), in
// <data>/backups. One is made before every database update and about once a week; the newest three are
// kept. A copy is written under a temporary name, checked, and only then counts as a backup.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Db } from './connection';
import { beginCopy, copySteps, finishCopy } from './essentials';
import { migrate } from './connection';

export const KEEP_BACKUPS = 3;
const NAME = /^mail-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.db$/;

export interface BackupFile {
  path: string;
  /** When it was made (epoch ms). */
  at: number;
}

export function backupDir(dataDir: string): string {
  return join(dataDir, 'backups');
}

/** Local date and time for file names: 20261223-184501 */
export function stamp(at: number): string {
  const d = new Date(at);
  const n = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}${n(d.getMonth() + 1)}${n(d.getDate())}-${n(d.getHours())}${n(d.getMinutes())}${n(d.getSeconds())}`;
}

/** The backups, newest first. */
export function listBackups(dataDir: string): BackupFile[] {
  let names: string[];
  try {
    names = readdirSync(backupDir(dataDir));
  } catch {
    return [];
  }
  const out: BackupFile[] = [];
  for (const name of names) {
    const m = NAME.exec(name);
    if (!m) continue;
    const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
    out.push({ path: join(backupDir(dataDir), name), at: new Date(y, mo - 1, d, h, mi, s).getTime() });
  }
  return out.sort((a, b) => b.at - a.at);
}

/**
 * "The backups still hold accounts that were removed": a small file next to them, so it also survives a
 * restart and a damaged database. It is written before the account goes and removed when every backup is new.
 */
const removedFile = (dataDir: string) => join(backupDir(dataDir), 'removed-accounts.json');

export function removedAccounts(dataDir: string): string[] {
  try {
    const ids: unknown = JSON.parse(readFileSync(removedFile(dataDir), 'utf8'));
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function noteRemovedAccount(dataDir: string, accountId: string): void {
  if (listBackups(dataDir).length === 0) return; // no backup, nothing to replace
  writeRemoved(dataDir, [...new Set([...removedAccounts(dataDir), accountId])]);
}

/** Its removal did not happen: a repair may take it from the backups again. */
export function forgetRemovedAccount(dataDir: string, accountId: string): void {
  const all = removedAccounts(dataDir);
  const rest = all.filter((id) => id !== accountId);
  if (rest.length === all.length) return;
  if (rest.length === 0) clearRemovedAccounts(dataDir);
  else writeRemoved(dataDir, rest);
}

/** Under another name first: on a full disk the old note stays as it is. */
function writeRemoved(dataDir: string, ids: string[]): void {
  const file = removedFile(dataDir);
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(ids), { flush: true });
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // (it is written over the next time)
    }
    throw e;
  }
}

export function clearRemovedAccounts(dataDir: string): void {
  rmSync(removedFile(dataDir), { force: true });
}

function removeDb(path: string): void {
  for (const s of ['', '-wal', '-shm', '-journal']) rmSync(path + s, { force: true });
}

const accountsIn = (db: Db): number => (db.prepare('SELECT COUNT(*) AS n FROM account').get() as { n: number }).n;

/** Throws when the source itself is damaged (`code` = SQLITE_CORRUPT), so the caller can offer a repair. */
class DamagedSourceError extends Error {
  readonly code = 'SQLITE_CORRUPT';
}

export interface BackupOptions {
  dataDir: string;
  now: number;
  nativeBinding?: string;
  /** Remove all older backups (an account was removed: its data must not stay behind in them). */
  replaceAll?: boolean;
}

/**
 * Makes one backup of `src`, one table per step. The caller decides what runs between the steps.
 * Returns the file, or null when there is nothing to keep (no accounts).
 */
export function* backupSteps(src: Db, o: BackupOptions): Generator<void, string | null> {
  const dir = backupDir(o.dataDir);
  if (accountsIn(src) === 0) {
    if (o.replaceAll) for (const b of listBackups(o.dataDir)) removeDb(b.path);
    return null;
  }
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, 'new-backup.tmp');
  removeDb(tmp);
  const dst = o.nativeBinding ? new Database(tmp, { nativeBinding: o.nativeBinding }) : new Database(tmp);
  try {
    // The file only counts after the check and the flush below, so it does not need a safe journal.
    dst.pragma('journal_mode = MEMORY');
    dst.pragma('synchronous = OFF');
    migrate(dst);
    yield;
    beginCopy(dst);
    const { damaged } = yield* copySteps(src, dst, { pendingOps: false });
    if (damaged.size > 0) throw new DamagedSourceError(`could not read ${[...damaged].join(', ')}`);
    finishCopy(dst);
    yield;
    const check = dst.pragma('integrity_check', { simple: true });
    if (check !== 'ok') throw new Error(`the copy is not good: ${String(check)}`);
    if (accountsIn(dst) !== accountsIn(src)) throw new Error('the copy is not complete');
    dst.close();
    const fd = openSync(tmp, 'r+');
    fsyncSync(fd);
    closeSync(fd);
    let at = o.now;
    while (existsSync(join(dir, `mail-${stamp(at)}.db`))) at += 1000;
    const path = join(dir, `mail-${stamp(at)}.db`);
    renameSync(tmp, path);
    const old = listBackups(o.dataDir).filter((b) => b.path !== path);
    for (const b of o.replaceAll ? old : old.slice(KEEP_BACKUPS - 1)) removeDb(b.path);
    return path;
  } finally {
    // Also when the caller stops half-way: no loose files, no open handles.
    if (dst.open) dst.close();
    removeDb(tmp);
  }
}

/** The whole backup at once (before a database update: nothing else runs then). */
export function backupNow(src: Db, o: BackupOptions): string | null {
  const steps = backupSteps(src, o);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
  }
}

/** Is this backup usable? */
export function isGoodBackup(path: string, nativeBinding?: string): boolean {
  let db: Db | null = null;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}) });
    return db.pragma('integrity_check', { simple: true }) === 'ok' && accountsIn(db) > 0;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
