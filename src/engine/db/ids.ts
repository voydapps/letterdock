import type { Statement } from 'better-sqlite3';
import type { Db } from './connection';

/**
 * SQLite gives the id of the newest row to the next one when it is deleted, and starts at 1 when the table is empty. Who
 * still has the old id (a click, an undo, a sync that is running) would then change something else. So no id of these
 * tables is given twice: `last` is the highest one, and the table kv holds a number above it that is also right after a
 * restart (moved up in steps, so not every new row writes it).
 */
export class Ids {
  private last: number | null = null;
  private limit = 0;
  private readonly key: string;
  private max?: Statement;

  constructor(
    private readonly db: Db,
    private readonly table: 'message' | 'folder',
    private readonly step: number,
  ) {
    this.key = `last_${table}_id`;
  }

  next(): number {
    this.max ??= this.db.prepare(`SELECT COALESCE(MAX(id), 0) FROM ${this.table}`).pluck();
    if (this.last === null) {
      this.limit = Number(this.db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(this.key) ?? 0);
      this.last = this.limit;
    }
    this.last = Math.max(this.last, this.max.get() as number) + 1;
    if (this.last >= this.limit) {
      this.limit = this.last + this.step;
      this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(this.key, String(this.limit));
    }
    return this.last;
  }

  /** For tests: the next row gets the lowest free id, as in older versions. */
  reuse(): void {
    this.last = 0;
    this.limit = Infinity;
  }
}
