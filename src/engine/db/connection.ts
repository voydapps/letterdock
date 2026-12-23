import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { longTask } from '../longTask';
import { NewerDatabaseError } from './dbErrors';
import { MIGRATIONS, type Migration } from './migrations';

export type { Db };

export interface OpenOptions {
  /** Path to better_sqlite3.node; only needed for unusual setups. */
  nativeBinding?: string;
  migrations?: Migration[];
  /** Called when an existing database is about to be changed to a newer version (makes a backup). */
  beforeMigrate?: (db: Db) => void;
}

/** Apply pending migrations in one transaction each. Returns the final user_version. */
export function migrate(db: Db, migrations: Migration[] = MIGRATIONS): number {
  const current = db.pragma('user_version', { simple: true }) as number;
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].version === sorted[i - 1].version) {
      throw new Error(`Duplicate migration version ${sorted[i].version}`);
    }
  }
  for (const m of sorted) {
    if (m.version <= current) continue;
    const apply = db.transaction(() => {
      db.exec(m.sql);
      db.pragma(`user_version = ${m.version}`);
    });
    longTask(`migration ${m.version}`, apply);
  }
  return db.pragma('user_version', { simple: true }) as number;
}

export function openDatabase(file: string, opts: OpenOptions = {}): Db {
  const db = opts.nativeBinding
    ? new Database(file, { nativeBinding: opts.nativeBinding })
    : new Database(file);
  try {
    const version = db.pragma('user_version', { simple: true }) as number;
    const newest = Math.max(...(opts.migrations ?? MIGRATIONS).map((m) => m.version));
    // Never write to a database of a newer app version.
    if (version > newest) throw new NewerDatabaseError(version, newest);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    if (version > 0 && version < newest) opts.beforeMigrate?.(db);
    migrate(db, opts.migrations);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
