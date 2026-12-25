import type { Statement } from 'better-sqlite3';
import type { Db } from './connection';

export type IdTable = 'message' | 'folder' | 'attachment';
const keyOf = (table: IdTable): string => `last_${table}_id`;

/**
 * SQLite gives the id of the newest row to the next one when it is deleted, and starts at 1 when the table is empty. Who
 * still has the old id (a click, an undo, a sync that is running) would then change something else. So no id of these
 * tables is given twice: `last` is the highest one, and the table kv holds a number above it that is also right after a
 * restart (moved up in steps, so not every new row writes it).
 */
export class Ids {
  private last = 0;
  private lowest = false;
  private max?: Statement;
  private limit?: Statement;

  constructor(
    private readonly db: Db,
    private readonly table: IdTable,
    private readonly step: number,
  ) {}

  next(): number {
    this.max ??= this.db.prepare(`SELECT COALESCE(MAX(id), 0) FROM ${this.table}`).pluck();
    this.limit ??= this.db.prepare('SELECT v FROM kv WHERE k = ?').pluck();
    const max = this.max.get() as number;
    if (this.lowest) return max + 1;
    // Read every time: when the transaction that moved it up is taken back, it is the old number again.
    const saved = this.limit.get(keyOf(this.table)) as string | undefined;
    const limit = Number(saved ?? 0);
    if (this.last === 0) this.last = saved === undefined ? highestId(this.db, this.table).id : limit;
    this.last = Math.max(this.last, max) + 1;
    if (this.last >= limit) save(this.db, this.table, this.last + this.step);
    return this.last;
  }

  /** For tests: the next row gets the lowest free id, as in older versions. */
  reuse(): void {
    this.lowest = true;
  }
}

function save(db: Db, table: IdTable, limit: number): void {
  db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(keyOf(table), String(limit));
}

/** Where ids of deleted rows can still be: a query, and the ids in the JSON of these columns. */
const SEEN: Record<IdTable, { sql: string[]; json: RegExp }> = {
  message: {
    sql: [
      'SELECT MAX(id) FROM message',
      'SELECT MAX(message_pk) FROM body',
      'SELECT MAX(message_pk) FROM attachment',
      'SELECT MAX(message_pk) FROM cleanup_item',
      'SELECT MAX(MAX(COALESCE(source_message_pk, 0), COALESCE(local_message_pk, 0))) FROM draft_state',
      "SELECT MAX(CAST(substr(k, 15) AS INTEGER)) FROM kv WHERE k >= 'snippet_again:' AND k < 'snippet_again;'",
    ],
    json: /"(?:msgId|messageId|sourceMessageId|id)":(\d+)|"(?:ids|were|messageIds)":\[([\d,]*)\]/g,
  },
  // (nothing else keeps the number of an attachment; a window with an old one is closed when the app starts again)
  attachment: { sql: ['SELECT MAX(id) FROM attachment'], json: /(?!)/g },
  folder: {
    sql: [
      'SELECT MAX(id) FROM folder',
      'SELECT MAX(folder_id) FROM message',
      'SELECT MAX(folder_id) FROM cleanup_item',
      'SELECT MAX(folder_id) FROM draft_old_copy',
      'SELECT MAX(server_folder_id) FROM draft_state',
      'SELECT MAX(move_folder_id) FROM rules',
    ],
    json: /"(?:folderId|srcFolderId|destFolderId|fromFolderId|movedToFolderId)":(\d+)/g,
  },
};
const JSON_COLUMNS = [
  ['pending_op', 'payload_json'],
  ['rule_activity', 'undo_json'],
  ['outbox', 'meta_json'],
  ['scheduled_send', 'meta_json'],
  ['draft_state', 'content_json'],
];

/**
 * The highest id that this database (perhaps a damaged one, or one of an older version) has seen. `sure`: the number
 * in kv was read, or it never had one.
 */
export function highestId(db: Db, table: IdTable): { id: number; sure: boolean } {
  let id = 0;
  let sure = true;
  const see = (v: unknown) => {
    const n = Number(v ?? 0);
    if (Number.isSafeInteger(n) && n > id) id = n;
  };
  try {
    see(db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(keyOf(table)));
  } catch {
    sure = false;
  }
  for (const sql of SEEN[table].sql) {
    try {
      see(db.prepare(sql).pluck().get());
    } catch {
      /* damaged, or this version does not have that table */
    }
  }
  for (const [name, column] of JSON_COLUMNS) {
    try {
      for (const text of db.prepare(`SELECT ${column} FROM ${name}`).pluck().iterate()) {
        for (const m of String(text).matchAll(SEEN[table].json)) for (const v of (m[1] ?? m[2] ?? '').split(',')) see(v);
      }
    } catch {
      /* the same */
    }
  }
  return { id, sure };
}

/** Nobody knows how many ids were given since: more than anybody gets mail. */
const FAR = 1_000_000;

/** A repaired database goes on above every id of the one it was made from. `from`: null: that could not be opened. */
export function goOnAbove(dst: Db, from: readonly (Db | null)[]): void {
  for (const table of ['message', 'folder', 'attachment'] as const) {
    const seen = [...from, dst].map((db) => (db ? highestId(db, table) : { id: 0, sure: false }));
    save(dst, table, Math.max(...seen.map((s) => s.id)) + (seen.every((s) => s.sure) ? 1 : FAR));
  }
}
