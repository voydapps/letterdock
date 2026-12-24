// Are the rows we have still the mails the server has?
//
// A repaired database starts with a few rows from the past: pinned and snoozed mail, and mail that drafts or
// waiting changes point at. A folder sync only compares the range it downloaded, so nobody would notice that
// such a mail was deleted, or that its UID means another mail now. Two checks close that gap:
//   checkStoredRows : before the first download of a folder, every row it has already must be the mail that is
//                     on the server. A mail that has another UID there now keeps its row (id, pin, snooze). A
//                     mail that is not in the folder any more loses its row.
//   syncedRange     : later syncs also ask about the rows below the downloaded range (the ones above, and mail
//                     found by a search on the server).
// Without a clear answer from the server they throw, and nothing is changed: the next sync asks again. But one
// mail that the server never gives out must not stop the folder: after some tries its row stays, and the rest
// goes on (badMail.ts).
import type { ImapFlow } from 'imapflow';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import type { HeaderInput, MessageRow } from '../db/repos/messageRepo';
import { rowKey } from '../messages/identity';
import { fetchEach, Tries } from './badMail';
import { copyWords, fetchedToHeader, type FetchedLike } from './parse';
import { readFolderNote, writeFolderNote } from '../db/folderNotes';
import { chunk, diffFlags, FETCH_BATCH, toSequenceSet } from './syncDiff';
import { addSnippets, answered, noAnswer, stillConnected, upsertFetched } from './syncFolder';

const DAY_MS = 86_400_000;
/** UIDs in one command (a very long line is refused by some servers). */
const UID_BATCH = 500;
/** The same as a length of text. */
const MAX_SET = 4000;
/** How often the rows are checked in one sync, while others come in. */
const MAX_ROUNDS = 20;

export interface RowCheck {
  updated: number[];
  removed: number[];
  /** The rows that have the number of their mail: number -> row. */
  sure: Map<number, number>;
  /** Mail that is on the server under the number of a row that was another mail. */
  others: FetchedLike[];
}

type Found = { header: HeaderInput; fetched: FetchedLike };

/** Which of these UIDs exist in the open folder. */
async function existing(client: ImapFlow, uids: number[]): Promise<number[]> {
  const out: number[] = [];
  for (const part of chunk(uids, UID_BATCH)) {
    out.push(...answered(await client.search({ uid: toSequenceSet(part) }, { uid: true })));
  }
  const asked = new Set(uids);
  return out.filter((u) => asked.has(u));
}

/** Without the mail that the server refuses, after enough tries. */
async function headersOf(ctx: EngineContext, client: ImapFlow, folder: FolderRow, tries: Tries, uids: number[]): Promise<Map<number, Found>> {
  const out = new Map<number, Found>();
  const { rows, refused, unasked, error } = await fetchEach(client, uids);
  const missed = refused.length + unasked.length;
  if (missed > 0 && !tries.goOnAfter(error, rows.length === 0 && missed > 1)) throw error;
  for (const fetched of rows) {
    out.set(fetched.uid, { fetched, header: fetchedToHeader(folder.account_id, folder.id, fetched) });
  }
  return out;
}

const keyOf = (h: HeaderInput): string =>
  rowKey({ account_id: h.accountId, message_id: h.messageId, date_ms: h.dateMs, from_addr: h.from?.address ?? null, subject: h.subject });

/** The mail with this UID is the one of the row. */
function sameMail(row: MessageRow, h: HeaderInput, sameNumbers: boolean): boolean {
  if (rowKey(row) === keyOf(h)) return true;
  // A draft of another program without a Message-ID gets one here when it is opened; the server has none.
  return h.messageId === null && sameNumbers && rowKey({ ...row, message_id: null }) === keyOf(h);
}

/** UIDs that may be the mail of this row, newest first. `ids`: all Message-IDs of the folder, read only when needed. */
async function candidates(client: ImapFlow, row: MessageRow, ids: () => Promise<Map<string, number[]>>): Promise<number[]> {
  let uids: number[] | false | undefined;
  if (row.message_id) {
    uids = await client.search({ header: { 'message-id': row.message_id } }, { uid: true });
    stillConnected(client);
    if (!uids) uids = [...((await ids()).get(row.message_id) ?? [])]; // refused: not every server can do this
  } else {
    // (The day of a mail depends on the time zone of the server.)
    const day = { since: new Date(row.internal_ms - DAY_MS), before: new Date(row.internal_ms + 2 * DAY_MS) };
    uids = answered(await client.search(day, { uid: true }));
  }
  return uids.sort((a, b) => b - a);
}

/** The slow way to find a Message-ID: read the wanted ones from the list of the whole folder. */
async function readIds(client: ImapFlow, wanted: Set<string | null>, exists: number): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  let seen = 0;
  for await (const m of client.fetch('1:*', { uid: true, envelope: true }, { uid: true })) {
    seen++;
    const id = m.envelope?.messageId;
    if (id && wanted.has(id)) out.set(id, [...(out.get(id) ?? []), m.uid]);
  }
  stillConnected(client);
  if (seen === 0 && exists > 0) throw noAnswer(); // refused as well
  return out;
}

/**
 * Call it with the folder open and before anything is downloaded into it. The app is in use meanwhile: a move that is
 * taken back puts a row into the folder with the number it had there before, and in a folder that was rebuilt that is
 * another mail now. So it looks again until every row was checked. `done` runs in the same step as the last look: from
 * then on the numbers of the rows are those of `mb`, so save its UIDVALIDITY there.
 */
export async function checkStoredRows(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: { exists: number; uidValidity: bigint },
  done: () => void,
): Promise<Omit<RowCheck, 'sure'>> {
  const updated = new Set<number>();
  const removed = new Set<number>();
  const others = new Map<number, FetchedLike>();
  let sure: RowCheck['sure'] = new Map();
  for (let round = 1; ; round++) {
    const res = await checkRows(ctx, client, folder, mb, sure);
    ({ sure } = res);
    for (const id of res.updated) updated.add(id);
    for (const id of res.removed) removed.add(id);
    for (const m of res.others) others.set(m.uid, m);
    if (ctx.messages.serverRows(folder.id).every((r) => sure.get(r.uid) === r.id)) break;
    // (Rows come in without an end? The old UIDVALIDITY stays, so nothing takes a wrong number for a true one.)
    if (round === MAX_ROUNDS) throw noAnswer();
  }
  done();
  return { updated: [...updated].filter((id) => !removed.has(id)), removed: [...removed], others: [...others.values()] };
}

async function checkRows(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: { exists: number; uidValidity: bigint },
  /** From the rounds before: only the rows that came since then are looked at. */
  before: RowCheck['sure'],
): Promise<RowCheck> {
  const all = ctx.messages.serverRows(folder.id);
  const rows = all.filter((r) => before.get(r.uid) !== r.id);
  const isSure = all.filter((r) => before.get(r.uid) === r.id);
  if (rows.length === 0) return { updated: [], removed: [], sure: before, others: [] };
  const known = ctx.folders.syncState(folder.id)?.uidvalidity ?? rowsCheckedFor(ctx, folder.id);
  const sameNumbers = known !== null && known === Number(mb.uidValidity);

  // 1. Ask. Nothing is changed before every answer is there.
  const there = mb.exists > 0 ? await existing(client, rows.map((r) => r.uid)) : [];
  const tries = new Tries(ctx, client, folder.id, 'rows');
  const at = await headersOf(ctx, client, folder, tries, there);
  /** No answer about one mail: at first the check fails. After some tries it goes on without the answer. */
  let goesOn: boolean | null = null;
  const orFail = (e: unknown = noAnswer()): void => {
    stillConnected(client);
    if (!(goesOn ??= tries.goOnWithout(e))) throw e;
  };
  const silent = new Set(there.filter((u) => !at.has(u)));
  if (silent.size > 0) orFail();
  const kept = new Map(isSure.map((r) => [r.uid, r])); // UID on the server -> row
  const lost: MessageRow[] = [];
  for (const r of rows) {
    const h = at.get(r.uid)?.header;
    if (h ? sameMail(r, h, sameNumbers) : sameNumbers && silent.has(r.uid)) kept.set(r.uid, r);
    else lost.push(r);
  }
  const moves: { row: MessageRow; to: Found }[] = [];
  const drop: { row: MessageRow; twin: MessageRow | null }[] = [];
  const own = new Set(
    (
      ctx.db
        .prepare(
          `SELECT m.id AS id FROM draft_state d JOIN message m ON m.id = d.local_message_pk AND m.message_id = d.message_id
            WHERE d.server_dirty = 1 AND m.folder_id = ?`,
        )
        .all(folder.id) as { id: number }[]
    ).map((r) => r.id),
  );
  const unsaved: MessageRow[] = [];
  const blind: { row: MessageRow; uid: number }[] = []; // found by its Message-ID, but the server does not give it out
  const unknown: MessageRow[] = []; // the server does not say where it is (see joinTwins)
  let list: Promise<Map<string, number[]>> | null = null;
  const ids = () => (list ??= readIds(client, new Set(lost.map((r) => r.message_id)), mb.exists));
  for (const row of lost) {
    if (own.has(row.id)) {
      unsaved.push(row); // shows text that only this PC has: the upload gives it its new place
      continue;
    }
    let to: Found | undefined;
    let taken: Found | undefined;
    const unread: number[] = [];
    let uids: number[] = [];
    try {
      if (mb.exists > 0) uids = await candidates(client, row, ids);
    } catch (e) {
      orFail(e);
      unknown.push(row);
      continue;
    }
    for (const part of chunk(uids, FETCH_BATCH)) {
      const found = await headersOf(ctx, client, folder, tries, part);
      const alike = part.map((u) => found.get(u)).filter((f): f is Found => f !== undefined && keyOf(f.header) === rowKey(row));
      // (Two mails can look the same: first one that no other row has.)
      to = alike.find((f) => !kept.has(f.header.uid));
      if (to) break;
      taken ??= alike[0];
      unread.push(...part.filter((u) => !found.has(u)));
    }
    if (!to && !taken && unread.length > 0) {
      orFail();
      const uid = row.message_id ? unread.find((u) => !kept.has(u)) : undefined;
      if (uid === undefined) unknown.push(row);
      else {
        kept.set(uid, row);
        blind.push({ row, uid });
      }
      continue;
    }
    to ??= taken;
    const twin = to ? kept.get(to.header.uid) : undefined;
    if (to && !twin) {
      kept.set(to.header.uid, row);
      moves.push({ row, to });
    } else {
      drop.push({ row, twin: twin ?? null });
    }
  }
  stillConnected(client);

  // A row that came meanwhile (a move was taken back) has the old number of its mail, and another mail goes there now?
  // Then the next round looks at both of them.
  const mine = new Set(rows.map((r) => r.id));
  const inTheWay = [...moves.map((m) => ({ row: m.row, uid: m.to.header.uid })), ...blind].some(({ row, uid }) => {
    const id = ctx.messages.idAt(folder.id, uid);
    return id !== null && !mine.has(id) && rowKey(ctx.messages.row(id)!) !== rowKey(row);
  });
  if (inTheWay) return { updated: [], removed: [], sure: before, others: [] };

  // 2. Change, all or nothing. (The app was in use meanwhile: a row that is another one now is left alone.)
  const others = lost.map((r) => at.get(r.uid)?.fetched).filter((m): m is FetchedLike => m !== undefined && !kept.has(m.uid));
  const res: RowCheck = { updated: [], removed: [], sure: new Map([...kept].map(([uid, r]) => [uid, r.id])), others };
  const drafts = folder.role === 'drafts';
  const waiting = ctx.pendingOps?.messageIdsWithFlagOps(folder.account_id) ?? new Set<number>();
  const untouched = (r: MessageRow): boolean => {
    const now = ctx.messages.row(r.id);
    return now !== null && now.folder_id === folder.id && now.uid === r.uid && rowKey(now) === rowKey(r);
  };
  ctx.db.transaction(() => {
    // (After this step nobody can see any more that these have no row, and the connection can end before they are stored.)
    if (others.length > 0) addToNote(ctx, folder.id, others.map((m) => m.uid), false);
    const goes = drop.filter((d) => untouched(d.row));
    for (const { row, twin } of goes) {
      if (!twin) continue;
      ctx.messages.passMarks(row.id, twin.id);
      res.updated.push(twin.id);
    }
    ctx.messages.deleteMany(goes.map((d) => d.row.id));
    res.removed.push(...goes.map((d) => d.row.id));
    const moving = moves.filter((m) => untouched(m.row));
    // Two rows can change places, and a UID is unique in its folder: first all of them leave.
    const placed = blind.filter((b) => untouched(b.row));
    ctx.messages.clearUids([...[...moving, ...placed].map((m) => m.row), ...[...unsaved, ...unknown].filter(untouched)].map((r) => r.id));
    for (const { row, uid } of placed) if (ctx.messages.idAt(folder.id, uid) === null) ctx.messages.relocate(row.id, folder.id, uid);
    for (const { row, to } of moving) {
      const other = ctx.messages.idAt(folder.id, to.header.uid);
      if (other !== null) {
        // Listed meanwhile (a search on the server, an upload of ours): it is the same mail.
        ctx.messages.passMarks(other, row.id);
        ctx.messages.deleteMany([other]);
        res.removed.push(other);
      }
      ctx.messages.replaceHeader(row.id, to.header);
      if (drafts) ctx.db.prepare('UPDATE draft_state SET local_message_pk = NULL WHERE local_message_pk = ?').run(row.id);
      res.updated.push(row.id);
    }
    const same = new Set([...kept.values()].map((r) => r.id).filter((id) => !waiting.has(id)));
    const flags = [...at.values(), ...moving.map((m) => m.to)].map((f) => ({ uid: f.header.uid, flags: f.header.flags }));
    const changed = diffFlags(ctx.messages.flagRows(folder.id, 1).filter((l) => same.has(l.id)), flags);
    res.updated.push(...ctx.messages.applyFlags(folder.id, changed));
  })();
  if (drafts && ctx.drafts && res.updated.length > 0) {
    // The new version of a draft comes in like any draft from the server.
    const back = moves.map((m) => m.row.id).filter((id) => res.updated.includes(id));
    const gone = new Set(ctx.drafts.reconcile(folder.id, back, copyWords(moves.map((m) => m.to.fetched))));
    res.removed.push(...gone);
    res.updated = res.updated.filter((id) => !gone.has(id));
  }
  tries.clear();
  if (blind.length + unknown.length + silent.size > 0) {
    ctx.log.warn({ folderId: folder.id, count: blind.length + unknown.length + silent.size }, 'the server gives no answer about some mail that was here before; it stays');
  }
  tell(ctx, folder, res);
  if (res.removed.length + moves.length > 0) {
    ctx.log.info({ folderId: folder.id, checked: rows.length, moved: moves.length, removed: res.removed.length }, 'checked the mail that was here before the first sync');
  }
  await addSnippets(ctx, client, folder, moves.map((m) => m.to.fetched), res.updated);
  return res;
}

/**
 * Pinned and snoozed rows that checkStoredRows could not place have no UID. When their mail was downloaded after
 * that, it gets the pin and the snooze. Returns the rows that are gone.
 */
export function joinTwins(ctx: EngineContext, folderId: number): number[] {
  const pairs = ctx.db
    .prepare(
      `SELECT m.id AS id, t.id AS twin FROM message m
         JOIN message t ON t.folder_id = m.folder_id AND t.message_id = m.message_id AND t.uid > 0
        WHERE m.folder_id = ? AND m.uid <= 0 AND (m.pinned_at IS NOT NULL OR m.snoozed_until IS NOT NULL)
          AND m.id NOT IN (SELECT local_message_pk FROM draft_state WHERE local_message_pk IS NOT NULL)
          AND m.id NOT IN (SELECT json_extract(payload_json, '$.msgId') FROM pending_op WHERE json_extract(payload_json, '$.msgId') IS NOT NULL)
        GROUP BY m.id`,
    )
    .all(folderId) as { id: number; twin: number }[];
  for (const p of pairs) ctx.messages.passMarks(p.id, p.twin);
  ctx.messages.deleteMany(pairs.map((p) => p.id));
  return pairs.map((p) => p.id);
}

// A folder that is not synced (All Mail of Gmail) can hold rows too: archived mail, and mail that a search found.
// They are checked once (so also after a repair: table kv is not carried over), and again when the server has
// numbered the folder again. That is noticed where the folder is opened anyway, not by asking at every connect.
const checkedKey = (folderId: number): string => `rows_checked:${folderId}`;

/** The UIDVALIDITY for which the rows of an unsynced folder were checked, or null. */
export function rowsCheckedFor(ctx: EngineContext, folderId: number): number | null {
  const v = ctx.db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(checkedKey(folderId)) as string | undefined;
  return v === undefined ? null : Number(v);
}
/** The rows of this unsynced folder have the numbers that belong to `uidvalidity`. (Moves out of it need that too.) */
export function setRowsChecked(ctx: EngineContext, folderId: number, uidvalidity: number): void {
  ctx.folders.saveSyncState(folderId, { uidvalidity });
  ctx.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(checkedKey(folderId), String(uidvalidity));
}
/**
 * A row of this folder had one of these numbers, and they are of another mail (that must not happen). The next sync of the
 * folder looks at all of its rows then. (AccountSession.repairFolder starts that.)
 */
export function noteWrongRow(ctx: EngineContext, folder: FolderRow, uids: readonly number[]): void {
  ctx.log.warn({ folderId: folder.id }, 'a message here has the number of another one on the server; the folder is checked');
  addToNote(ctx, folder.id, uids, true);
}
function addToNote(ctx: EngineContext, folderId: number, uids: readonly number[], begin: boolean): void {
  const note = readFolderNote<WrongRow>(ctx.db, WRONG_ROW, folderId);
  if (note || begin) writeFolderNote(ctx.db, WRONG_ROW, folderId, { uids: [...new Set([...(note?.uids ?? []), ...uids])] } satisfies WrongRow);
}
const WRONG_ROW = 'wrong_row';
interface WrongRow {
  uids: number[];
}

/**
 * For a folder of which somebody noticed that: every row gets the number of its mail, and the mail that had no row
 * because of that comes in. (It is not new mail.) Returns the rows that came in.
 */
export async function repairRows(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: { exists: number; uidValidity: bigint },
): Promise<number[]> {
  const note = readFolderNote<WrongRow>(ctx.db, WRONG_ROW, folder.id);
  if (!note) return [];
  const { others } = await checkStoredRows(ctx, client, folder, mb, () => undefined);
  const without = (uid: number): boolean => ctx.messages.idAt(folder.id, uid) === null;
  // (The row that had this number can be deleted by now.)
  const known = new Set(others.map((m) => m.uid));
  const more = note.uids.filter((u) => !known.has(u) && without(u));
  if (more.length > 0) others.push(...(await fetchEach(client, more)).rows);
  const { added } = upsertFetched(ctx, folder, Number(mb.uidValidity), others.filter((m) => without(m.uid)), false);
  writeFolderNote(ctx.db, WRONG_ROW, folder.id, null);
  await addSnippets(ctx, client, folder, others, added);
  if (added.length > 0) ctx.hub.changed({ folderIds: [folder.id], added });
  return added;
}

/** The rows are checked again at the next connect. */
export function forgetRowsChecked(ctx: EngineContext, folderId: number): void {
  ctx.db.prepare('DELETE FROM kv WHERE k = ?').run(checkedKey(folderId));
}

export async function checkUnsyncedFolder(ctx: EngineContext, client: ImapFlow, folder: FolderRow): Promise<Omit<RowCheck, 'sure'>> {
  const { exists, uidValidity } = await client.mailboxOpen(folder.path, { readOnly: true });
  return checkStoredRows(ctx, client, folder, { exists, uidValidity }, () => setRowsChecked(ctx, folder.id, Number(uidValidity)));
}

/**
 * The UIDs a later sync asks about: the downloaded range, and the rows we have below it. They go into the one
 * question the sync asks anyway, so deletions and flag changes of those rows need no command of their own.
 */
export function syncedRange(ctx: EngineContext, folderId: number, oldest: number): SyncedRange {
  const range = `${oldest}:*`;
  const older = ctx.messages.flagRows(folderId, 1).map((r) => r.uid).filter((u) => u < oldest);
  const set = toSequenceSet(older);
  // (A search on the server can list an older mail while this one is answered. We did not ask about that one.)
  const has = new Set(older);
  const asked = (uid: number): boolean => uid >= oldest || has.has(uid);
  if (older.length === 0) return { set: range, asked };
  return { set: set.length > MAX_SET ? `${older.reduce((a, b) => Math.min(a, b))}:*` : `${set},${range}`, asked };
}
export interface SyncedRange {
  set: string;
  /** Does the answer say something about this UID? */
  asked(uid: number): boolean;
}

function tell(ctx: EngineContext, folder: FolderRow, res: RowCheck): void {
  if (res.updated.length + res.removed.length === 0) return;
  ctx.folders.recomputeCounts(folder.id);
  ctx.hub.touchCounts();
  ctx.hub.changed({ folderIds: [folder.id], updated: res.updated, removed: res.removed });
}
