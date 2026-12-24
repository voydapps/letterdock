// A full disk for the database, at an exact step.
import type { Db } from '../../src/engine/db/connection';

const full = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });

/** From write number `from` on nothing gets into the database. `count` is how many were tried; `room` ends it. */
export function fullDiskFrom(db: Db, from: number): { count: number; room: () => void } {
  const prepare = db.prepare;
  const seen = { count: 0, room: () => void (db.prepare = prepare) };
  db.prepare = ((sql: string) => {
    const s = prepare.call(db, sql);
    if (!/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) return s;
    return new Proxy(s, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if ((k === 'run' || k === 'get' || k === 'all') && ++seen.count >= from) throw full();
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
  }) as typeof db.prepare;
  return seen;
}

/** Every statement works, but no transaction can be finished (COMMIT, the WAL file). Returns what ends it. */
export function noCommit(db: Db): () => void {
  const transaction = db.transaction;
  db.transaction = ((fn: (...a: unknown[]) => unknown) => {
    let outer = false; // (the COMMIT comes at the end of the outermost one)
    const run = transaction.call(db, (...a: unknown[]) => {
      const last = outer;
      const res = fn(...a);
      if (last) throw full();
      return res;
    });
    return (...a: unknown[]) => {
      outer = !db.inTransaction;
      return run(...a);
    };
  }) as unknown as typeof db.transaction;
  return () => void (db.transaction = transaction);
}
