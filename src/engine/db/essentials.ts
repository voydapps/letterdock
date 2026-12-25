// The part of the mail database that cannot be downloaded again: accounts, folders, rules, contacts,
// drafts, the Outbox, scheduled mail, muted conversations, and the headers of messages that carry a pin
// or a snooze. Backups hold only this (a few MB at most), and a damaged database is rebuilt from it.
// All other mail is downloaded again.
//
// Tables are copied by name with the columns both sides have, and every table that is not listed below
// is copied, so a table added later is in the backups without a change here.
import type { Db } from './connection';

/** Never copied as a whole: mail that is downloaded again, and what belongs to it. */
const NOT_COPIED = new Set(['message', 'body', 'attachment', 'thread_mid', 'kv', 'pending_op']);
/** Markers that must travel with their data (the ids: see ids.ts). The others describe mail that is not copied. */
const KEPT_KV = ['contacts.backfill', 'last_message_id', 'last_folder_id', 'last_attachment_id', 'compose.missing'];
/** `secret.gone:<account>`: a password that is still to be deleted. */
const SECRETS = "k >= 'secret.gone:' AND k < 'secret.gone;'";
/** Waiting changes that can be repeated safely. Permanent deletes are left out: the user can do them again. */
const KEPT_OPS = ['flag', 'move', 'replied', 'folderCreate', 'folderRename'];

/**
 * Notes in the kv table of a repaired database, written before it is used, so they survive a stop at any
 * later point. SUMMARY: what the repair kept (shown to the user once). LOOSE: files of unsent mail without
 * a row are not moved aside yet; until then nothing may delete them.
 */
export const REPAIR_SUMMARY_KEY = 'repair.summary';
export const REPAIR_LOOSE_KEY = 'repair.loose';

export interface CopyOptions {
  /** Also copy changes that wait for the server (only from the live database: old ones are out of date). */
  pendingOps: boolean;
  /** Tables to leave out. */
  skip?: Set<string>;
  /** Only these tables ('message' stands for the marked messages and what belongs to them). */
  only?: Set<string>;
}

export interface CopyResult {
  /** Tables that could not be read completely. */
  damaged: Set<string>;
}

const q = (name: string): string => `"${name.replace(/"/g, '""')}"`;

interface TableInfo {
  columns: string[];
  /** ORDER BY that reads the table backwards. */
  backwards: string;
}

function tablesOf(db: Db): Map<string, string> {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'message_fts%'")
    .all() as { name: string; sql: string | null }[];
  return new Map(rows.filter((r) => !/^\s*CREATE\s+VIRTUAL/i.test(r.sql ?? '')).map((r) => [r.name, r.sql ?? '']));
}

function infoOf(db: Db, table: string, sql: string): TableInfo {
  const cols = db.pragma(`table_info(${q(table)})`) as { name: string; pk: number }[];
  const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(sql);
  return {
    columns: cols.map((c) => c.name),
    backwards: withoutRowid ? pk.map((c) => `${q(c.name)} DESC`).join(', ') : 'rowid DESC',
  };
}

/**
 * Copy rows of one table. A damaged page stops a read; then the table is read once more from the other
 * end, so only the rows on the damaged pages are lost. Returns false when something was not readable.
 */
function copyRows(src: Db, dst: Db, table: string, info: TableInfo, where = '', args: unknown[] = []): boolean {
  const have = new Set((dst.pragma(`table_info(${q(table)})`) as { name: string }[]).map((c) => c.name));
  const cols = info.columns.filter((c) => have.has(c));
  const list = cols.map(q).join(', ');
  const insert = dst.prepare(`INSERT OR IGNORE INTO ${q(table)} (${list}) VALUES (${cols.map(() => '?').join(', ')})`);
  for (const order of ['', ` ORDER BY ${info.backwards}`]) {
    try {
      const rows = src.prepare(`SELECT ${list} FROM ${q(table)} ${where}${order}`).raw().safeIntegers();
      for (const r of rows.iterate(...args)) insert.run(...(r as unknown[]));
      return order === '';
    } catch (e) {
      // A problem of the new database (disk full) is not a damaged source.
      if (!String((e as { code?: string }).code ?? '').match(/^SQLITE_(CORRUPT|NOTADB|IOERR|ERROR)/)) throw e;
    }
  }
  return false;
}

/** Runs a query on a possibly damaged database: what can be read, and whether that was all. */
function readable<T>(src: Db, sql: string, args: unknown[] = []): { rows: T[]; ok: boolean } {
  const rows: T[] = [];
  try {
    for (const r of src.prepare(sql).iterate(...args)) rows.push(r as T);
    return { rows, ok: true };
  } catch {
    return { rows, ok: false };
  }
}

function sourceIdOf(json: string | null): number | null {
  try {
    const id = (JSON.parse(json ?? '{}') as { sourceMessageId?: unknown }).sourceMessageId;
    return typeof id === 'number' ? id : null;
  } catch {
    return null;
  }
}

/** Ids of the message rows that are kept (header only). */
function markedMessages(src: Db, dst: Db, columns: Set<string>): { ids: Set<number>; ok: boolean } {
  const ids = new Set<number>();
  let ok = true;
  for (const col of ['pinned_at', 'snoozed_until', 'snooze_returned_at']) {
    if (!columns.has(col)) continue;
    const r = readable<{ id: number }>(src, `SELECT id FROM message WHERE ${col} IS NOT NULL`);
    ok &&= r.ok;
    for (const x of r.rows) ids.add(x.id);
  }
  // Messages that drafts, unsent mail and waiting changes point at. Without their row the number could
  // later belong to another message. (The new database is asked: these tables are copied already.)
  const refs = dst
    .prepare(
      `SELECT local_message_pk AS id FROM draft_state UNION SELECT source_message_pk FROM draft_state
       UNION SELECT json_extract(payload_json, '$.msgId') FROM pending_op`,
    )
    .all() as { id: number | null }[];
  for (const r of refs) if (typeof r.id === 'number') ids.add(r.id);
  for (const t of ['outbox', 'scheduled_send']) {
    for (const r of dst.prepare(`SELECT meta_json AS j FROM ${t}`).all() as { j: string | null }[]) {
      const id = sourceIdOf(r.j);
      if (id !== null) ids.add(id);
    }
  }
  return { ids, ok };
}

function people(json: string): string {
  try {
    return (JSON.parse(json) as { name?: string; address?: string }[]).map((a) => `${a.name ?? ''} ${a.address ?? ''}`).join(' ');
  } catch {
    return '';
  }
}

/** The kept messages: header rows without a body, their search entry and their conversations. */
function copyMessages(src: Db, dst: Db, info: TableInfo): boolean {
  const marked = markedMessages(src, dst, new Set(info.columns));
  let ok = marked.ok;
  const known = dst.prepare('SELECT 1 FROM message WHERE id = ?');
  const wanted = [...marked.ids].filter((id) => !known.get(id));
  for (const id of wanted) ok = copyRows(src, dst, 'message', info, 'WHERE id = ?', [id]) && ok;
  const fts = dst.prepare(
    'INSERT INTO message_fts(rowid, subject, from_text, to_text, snippet, body_text) VALUES (?,?,?,?,?,?)',
  );
  const reset = dst.prepare("UPDATE message SET body_state = 'none' WHERE id = ?");
  const read = dst.prepare('SELECT subject, from_name, from_addr, to_json, snippet FROM message WHERE id = ?');
  for (const id of wanted) {
    const m = read.get(id) as
      | { subject: string; from_name: string | null; from_addr: string | null; to_json: string; snippet: string }
      | undefined;
    if (!m) continue;
    reset.run(id);
    fts.run(id, m.subject, [m.from_name, m.from_addr].filter(Boolean).join(' '), people(m.to_json), m.snippet, '');
  }
  // The Message-IDs of these conversations and of muted ones, so mail that is downloaded again joins them.
  try {
    const threads = dst
      .prepare('SELECT account_id AS a, thread_id AS t FROM message WHERE thread_id IS NOT NULL UNION SELECT account_id, thread_key FROM muted_threads')
      .all() as { a: string; t: string }[];
    const get = src.prepare('SELECT mid FROM thread_mid WHERE account_id = ? AND thread_id = ?');
    const put = dst.prepare('INSERT OR IGNORE INTO thread_mid (account_id, mid, thread_id) VALUES (?,?,?)');
    for (const { a, t } of threads) for (const r of get.all(a, t) as { mid: string }[]) put.run(a, r.mid, t);
  } catch {
    /* an old or damaged database: the conversations are built again from the headers */
  }
  return ok;
}

/**
 * Remove what points at something that was not copied. The kept rows may be out of date: without `uidnext`,
 * the first sync of their folder compares each of them with the server (imap/rowCheck.ts).
 */
function tidy(dst: Db): void {
  dst.exec(`
    DELETE FROM message WHERE uid <= 0
      AND id NOT IN (SELECT local_message_pk FROM draft_state WHERE local_message_pk IS NOT NULL)
      AND id NOT IN (SELECT json_extract(payload_json, '$.msgId') FROM pending_op WHERE json_extract(payload_json, '$.msgId') IS NOT NULL);
    UPDATE folder SET uidnext = NULL, highestmodseq = NULL, last_sync_at = NULL, total_count = 0, unread_count = 0,
      server_exists = NULL, oldest_synced_uid = NULL, history_complete = 0;
    UPDATE rule_activity SET undo_json = '[]';
  `);
  for (const table of tablesOf(dst).keys()) {
    const cols = new Set((dst.pragma(`table_info(${q(table)})`) as { name: string }[]).map((c) => c.name));
    if (table !== 'account' && cols.has('account_id')) {
      dst.exec(`DELETE FROM ${q(table)} WHERE account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM account)`);
    }
  }
  dst.exec(`
    DELETE FROM message WHERE folder_id NOT IN (SELECT id FROM folder);
    DELETE FROM message_fts WHERE rowid NOT IN (SELECT id FROM message);
    UPDATE draft_state SET source_message_pk = NULL WHERE source_message_pk NOT IN (SELECT id FROM message);
    UPDATE draft_state SET local_message_pk = NULL WHERE local_message_pk NOT IN (SELECT id FROM message);
    UPDATE message SET draft_sync = NULL WHERE draft_sync IS NOT NULL
      AND id NOT IN (SELECT local_message_pk FROM draft_state WHERE local_message_pk IS NOT NULL);
  `);
  const has = dst.prepare('SELECT 1 FROM message WHERE id = ?');
  for (const t of ['outbox', 'scheduled_send']) {
    const set = dst.prepare(`UPDATE ${t} SET meta_json = json_set(meta_json, '$.sourceMessageId', NULL) WHERE id = ?`);
    for (const r of dst.prepare(`SELECT id, meta_json AS j FROM ${t}`).all() as { id: number; j: string | null }[]) {
      const id = sourceIdOf(r.j);
      if (id !== null && !has.get(id)) set.run(r.id);
    }
  }
}

/** Numbers of the Outbox and of scheduled mail are never used twice, also not in the new database. */
function copySequences(src: Db, dst: Db): void {
  const seq = readable<{ name: string; seq: number }>(src, 'SELECT name, seq FROM sqlite_sequence');
  for (const s of seq.rows) raiseSequence(dst, s.name, s.seq);
}

export function raiseSequence(db: Db, table: string, seq: number): void {
  const now = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as { seq: number } | undefined;
  if (!now) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, seq);
  else if (now.seq < seq) db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(seq, table);
}

/**
 * Copy the essential data from `src` to `dst` (a migrated database). One table per step, so a caller can
 * let other work run in between. Rows that `dst` has already are kept as they are. Call beginCopy() first.
 */
export function* copySteps(src: Db, dst: Db, opts: CopyOptions): Generator<void, CopyResult> {
  const damaged = new Set<string>();
  const wanted = (t: string) => (!opts.only || opts.only.has(t)) && !opts.skip?.has(t);
  const from = tablesOf(src);
  const into = tablesOf(dst);
  const names = [...from.keys()].filter((t) => into.has(t) && !NOT_COPIED.has(t) && wanted(t));
  // Accounts and folders first: easier to follow in the log when something breaks half-way.
  names.sort((a, b) => Number(b === 'account') - Number(a === 'account') || Number(b === 'folder') - Number(a === 'folder'));
  for (const t of names) {
    if (!copyRows(src, dst, t, infoOf(src, t, from.get(t)!))) damaged.add(t);
    yield;
  }
  if (wanted('kv') && from.has('kv')) {
    const marks = KEPT_KV.map(() => '?').join(',');
    if (!copyRows(src, dst, 'kv', infoOf(src, 'kv', from.get('kv')!), `WHERE k IN (${marks}) OR (${SECRETS})`, KEPT_KV)) damaged.add('kv');
  }
  if (opts.pendingOps && wanted('pending_op') && from.has('pending_op')) {
    const marks = KEPT_OPS.map(() => '?').join(',');
    copyRows(src, dst, 'pending_op', infoOf(src, 'pending_op', from.get('pending_op')!), `WHERE kind IN (${marks})`, KEPT_OPS);
    dst.exec('DELETE FROM pending_op WHERE NOT json_valid(payload_json)');
  }
  yield;
  if (wanted('message') && from.has('message')) {
    if (!copyMessages(src, dst, infoOf(src, 'message', from.get('message')!))) damaged.add('message');
    yield;
  }
  copySequences(src, dst);
  return { damaged };
}

export function copyAll(src: Db, dst: Db, opts: CopyOptions): CopyResult {
  const steps = copySteps(src, dst, opts);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
  }
}

/** Everything between beginCopy and finishCopy is one transaction. */
export function beginCopy(dst: Db): void {
  dst.pragma('foreign_keys = OFF'); // must be outside the transaction; finishCopy removes loose rows
  dst.exec('BEGIN');
}

/** After the last copy into `dst`. */
export function finishCopy(dst: Db): void {
  tidy(dst);
  dst.exec('COMMIT');
  dst.pragma('foreign_keys = ON');
}
