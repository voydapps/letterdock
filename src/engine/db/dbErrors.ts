// What went wrong with the mail database, in the few kinds the app handles differently.
import type { DbProblemKind } from '../../shared/internal';

/** The database was made by a newer version of the app. */
export class NewerDatabaseError extends Error {
  constructor(
    readonly found: number,
    readonly known: number,
  ) {
    super(`The mail database has version ${found}; this app knows up to ${known}.`);
    this.name = 'NewerDatabaseError';
  }
}

/** There is no mail database, but there are backups of one. */
export class MissingDatabaseError extends Error {
  constructor() {
    super('The mail database is missing.');
    this.name = 'MissingDatabaseError';
  }
}

const codeOf = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : '';
};

export const DISK_FULL_TEXT = 'Your disk is full. Free some space and try again.';

export function isDiskFull(e: unknown): boolean {
  const c = codeOf(e);
  return c === 'SQLITE_FULL' || c === 'ENOSPC' || c === 'EDQUOT';
}

export function isCorrupt(e: unknown): boolean {
  const c = codeOf(e);
  return c.startsWith('SQLITE_CORRUPT') || c === 'SQLITE_NOTADB';
}

let damageListener: ((detail: string) => void) | null = null;

/** Who wants to know that the open database turned out to be damaged (set by the engine process). */
export function setDamageListener(fn: typeof damageListener): void {
  damageListener = fn;
}

/** Look at an error from anywhere in the engine: damage in the database is reported to the user. */
export function noteDbError(e: unknown): void {
  if (isCorrupt(e)) damageListener?.(String((e as Error)?.message ?? e));
}

/** Null when the error has nothing to do with the database file. */
export function dbProblemKind(e: unknown): DbProblemKind | null {
  if (e instanceof NewerDatabaseError) return 'newer';
  if (e instanceof MissingDatabaseError) return 'missing';
  if (isCorrupt(e)) return 'corrupt';
  if (isDiskFull(e)) return 'full';
  const c = codeOf(e);
  if (c.startsWith('SQLITE_BUSY') || c.startsWith('SQLITE_LOCKED') || c === 'EBUSY') return 'locked';
  // Everything else SQLite says while opening (no permission, read-only, disk error, a failed update step).
  if (c.startsWith('SQLITE_') || c === 'EACCES' || c === 'EPERM' || c === 'EIO') return 'other';
  return null;
}
