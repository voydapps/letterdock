// Folder sync (ARCHITECTURE.md 5.4): initial, incremental (CONDSTORE + fallback), load older.
import type { FetchQueryObject, ImapFlow } from 'imapflow';
import type { FolderId } from '../../shared/ipc';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { withoutLeaving } from './leaving';
import { fillSnippets } from './snippets';
import { COPY_HEADER, copyWords, fetchedToHeader, flagsToSet, type FetchedLike, wholeMails } from './parse';
import { fetchEach, fetchWary, isRefusal, Tries } from './badMail';
import { leftForAge, noteGaps, wantMail } from './gapCheck';
import { dropWaits, dueWaits, MAX_WAITS, noteArrived, noteWaits, stuckFor } from './newMail';
import { checkStoredRows, joinTwins, repairRows, syncedRange } from './rowCheck';
import {
  checkUidValidity,
  chunk,
  diffFlags,
  FETCH_BATCH,
  findExpunged,
  INITIAL_MAX_INBOX,
  INITIAL_MAX_OTHER,
  mailboxUnchanged,
  OLDER_PAGE,
  pickInitialUids,
  toSequenceSet,
  type RemoteFlags,
} from './syncDiff';

export interface SyncResult {
  added: number[];
  updated: number[];
  removed: number[];
  /** Unseen messages added by an incremental sync. (Who announces them, and when: newMail.ts.) */
  newUnread: number[];
  kind: 'initial' | 'incremental' | 'unchanged';
}

const HEADER_QUERY = {
  uid: true,
  flags: true,
  internalDate: true,
  size: true,
  envelope: true,
  bodyStructure: true,
  headers: ['references', 'list-unsubscribe', COPY_HEADER],
  // Gmail (X-GM-THRID) and servers with OBJECTID (THREADID) tell their own conversation id; for other
  // servers imapflow leaves the item out. (DESIGN-SPEC 3.10.1)
  threadId: true,
};

export async function fetchHeaders(client: ImapFlow, uids: number[], query: FetchQueryObject = HEADER_QUERY): Promise<FetchedLike[]> {
  if (uids.length === 0) return [];
  const rows = await client.fetchAll(toSequenceSet(uids), query, { uid: true });
  stillConnected(client);
  return wholeMails(rows as unknown as FetchedLike[]);
}

/** Fill list snippets for freshly added rows (bounded peek; never fails the sync). */
export async function addSnippets(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  fetched: FetchedLike[],
  added: number[],
): Promise<void> {
  if (added.length === 0) return;
  const addedSet = new Set(added);
  const idByUid = new Map<number, number>();
  for (const m of fetched) {
    const id = ctx.messages.idAt(folder.id, m.uid);
    if (id !== null && addedSet.has(id)) idByUid.set(m.uid, id);
  }
  const ids = await fillSnippets(ctx, client, fetched, idByUid).catch(() => []);
  if (ids.length > 0) ctx.hub.changed({ folderIds: [folder.id], updated: ids });
}

/** Feed newly added messages to the contacts index. Never fails the sync. */
export function learnContacts(ctx: EngineContext, addedIds: number[]): void {
  if (addedIds.length === 0) return;
  try {
    ctx.contacts.observe(ctx.messages.contactSourcesByIds(addedIds));
  } catch (e) {
    ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'contacts update failed');
  }
}

/**
 * Store fetched headers. In a Drafts folder, a row that is only a second copy of a draft we show
 * already (same Message-ID) is dropped again, so the list never shows a draft twice.
 * Every way in goes through here, so new mail that was refused before is still new (`fresh`: all of this is new).
 */
export function upsertFetched(
  ctx: EngineContext,
  folder: FolderRow,
  uv: number,
  fetched: FetchedLike[],
  fresh = false,
): { added: number[]; updated: number[] } {
  const store = () => {
    const ids = ctx.messages.upsertHeaders(
      withoutLeaving(ctx, folder, uv, fetched.map((m) => fetchedToHeader(folder.account_id, folder.id, m))),
    );
    const late = noteArrived(ctx, folder.id, fetched.map((m) => m.uid), ids.added, fresh);
    if (late.length > 0) ctx.senders?.foundLate(folder, late, true);
    if (ids.added.length > 0) ctx.pendingOps?.mailStored?.(folder);
    return ids;
  };
  const r = ctx.pendingOps?.atomic ? ctx.pendingOps.atomic(store) : ctx.db.transaction(store)();
  if (folder.role === 'drafts' && ctx.drafts && r.added.length > 0) {
    const gone = new Set(ctx.drafts.reconcile(folder.id, r.added, copyWords(fetched)));
    if (gone.size > 0) {
      r.added = r.added.filter((id) => !gone.has(id));
      r.updated = r.updated.filter((id) => !gone.has(id));
    }
  }
  return r;
}

/**
 * imapflow answers `false` when a search was refused or the connection broke. That is not "no messages":
 * taken as an empty list it would remove the folder's mail from this PC, or mark it as completely read.
 */
export function answered(found: number[] | false | undefined): number[] {
  if (Array.isArray(found)) return found;
  throw noAnswer();
}
export const noAnswer = () => Object.assign(new Error('the server did not answer'), { code: 'NoConnection' });

/** The same for FETCH: on a connection that is gone it ends without a row and without an error. */
export function stillConnected(client: ImapFlow): void {
  if (client.usable === false || client.mailbox === false) throw noAnswer();
}

/**
 * The mailbox as it was when we opened it. imapflow keeps changing the object it returned: every answer that
 * mentions a newer message, also one we did not ask for, moves `uidNext`, `highestModseq` and `exists` on.
 * Saved as our cursors, those numbers would skip mail that this sync never fetched, for good.
 */
async function openMailbox(client: ImapFlow, path: string): Promise<Mailbox> {
  return { ...(await client.mailboxOpen(path, { readOnly: true })) };
}

/** Where the next sync starts: behind what the folder had when it was opened and what we fetched since. */
function nextUid(mb: Mailbox, fetched: number[]): number {
  return fetched.reduce((max, uid) => Math.max(max, uid + 1), mb.uidNext || 1);
}

/** The highest UID of the folder, for a server that does not tell UIDNEXT. */
async function highestUid(client: ImapFlow): Promise<number> {
  return answered(await client.search({ all: true }, { uid: true })).reduce((a, b) => Math.max(a, b), 0);
}

function emptyResult(kind: SyncResult['kind']): SyncResult {
  return { added: [], updated: [], removed: [], newUnread: [], kind };
}

export async function syncFolder(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  syncDays: number,
  /** Ids of the mail that a first sync stored before it broke off. The one that gets to its end reports them too. */
  stored: Set<number> = new Set(),
): Promise<SyncResult> {
  const mb = await openMailbox(client, folder.path);
  const uidValidity = Number(mb.uidValidity);
  const state = ctx.folders.syncState(folder.id)!;
  const decision = checkUidValidity(state.uidvalidity, uidValidity);

  let result: SyncResult;
  try {
    result = await runSync();
  } finally {
    emitIdle(ctx, folder);
  }
  ctx.folders.recomputeCounts(folder.id);
  ctx.hub.touchCounts();
  return result;

  async function runSync(): Promise<SyncResult> {
  let result: SyncResult;
  // (No cursors: the first sync after a repair, or one that was interrupted. It checks the rows itself.)
  if (decision === 'reset' && state.uidnext !== null) {
    ctx.log.warn({ folderId: folder.id }, 'UIDVALIDITY changed; purging folder');
    const removed = ctx.messages.purgeFolder(folder.id, true); // initialSync checks the rest
    ctx.folders.resetSyncState(folder.id);
    ctx.hub.changed({ folderIds: [folder.id], removed });
    result = await initialSync(ctx, client, folder, mb, syncDays, stored);
  } else if (decision === 'first' || state.uidnext === null) {
    result = await initialSync(ctx, client, folder, mb, syncDays, stored);
  } else {
    const back = await repairRows(ctx, client, folder, mb);
    const res = emptyResult('incremental');
    result = await incrementalSync(ctx, client, folder, mb, state, res).catch((e) => {
      // It broke off: what it stored until then is in the list already. (newMail.ts announces it.)
      if (res.added.length + res.updated.length + res.removed.length > 0) {
        ctx.folders.recomputeCounts(folder.id);
        ctx.hub.touchCounts();
        tellChanges(ctx, folder, res);
      }
      throw e;
    });
    if (back.length > 0) result = { ...result, kind: 'incremental', updated: [...result.updated, ...back] };
  }
  return result;
  }
}

/** Tell the UI that foreground work on this folder is over (the list bar and "Getting your mail" depend on it). */
function emitIdle(ctx: EngineContext, folder: FolderRow): void {
  ctx.hub.emit({
    type: 'sync:progress',
    accountId: folder.account_id,
    folderId: folder.id,
    phase: 'idle',
    done: 0,
    total: null,
  });
}

type Mailbox = Awaited<ReturnType<ImapFlow['mailboxOpen']>>;

async function initialSync(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: Mailbox,
  syncDays: number,
  stored: Set<number>,
): Promise<SyncResult> {
  const res = emptyResult('initial');
  const checked = await checkStoredRows(ctx, client, folder, mb, () => {
    // After a UIDVALIDITY change: the rows that stayed have their new UIDs now.
    if (folder.uidvalidity !== null) ctx.folders.saveSyncState(folder.id, { uidvalidity: Number(mb.uidValidity) });
  });
  res.updated.push(...checked.updated);
  res.removed.push(...checked.removed);
  const since = new Date(ctx.now() - syncDays * 86_400_000);
  // (Else all mail older than the window looks new to the next sync.)
  const top = mb.exists > 0 && !mb.uidNext ? await highestUid(client) : 0;
  const found = mb.exists > 0 ? answered(await client.search({ since }, { uid: true })) : [];
  const max = folder.role === 'inbox' ? INITIAL_MAX_INBOX : INITIAL_MAX_OTHER;
  const picks = pickInitialUids(found, max);
  const next = nextUid(mb, [...picks, top]);
  // Without UIDVALIDITY every sync is a first one. What is behind the cursor of the last one is new mail all the same.
  // (Known mail that only has a new number was found by checkStoredRows, so it is not added again.)
  const newFrom = folder.uidvalidity === null && Number.isNaN(Number(mb.uidValidity)) ? (folder.uidnext ?? Infinity) : Infinity;
  let done = 0;
  const missed = new Set(picks);
  const tries = new Tries(ctx, client, folder.id, 'first');
  for (const batch of chunk(picks, FETCH_BATCH)) {
    const fetched = await tries.fetch(batch);
    for (const m of fetched) missed.delete(m.uid);
    const added: number[] = [];
    const updated: number[] = [];
    for (const fresh of [false, true]) {
      const part = fetched.filter((m) => m.uid >= newFrom === fresh);
      if (part.length === 0) continue;
      const r = upsertFetched(ctx, folder, Number(mb.uidValidity), part, fresh);
      added.push(...r.added);
      updated.push(...r.updated);
    }
    learnContacts(ctx, added);
    added.forEach((id) => stored.add(id));
    res.updated.push(...updated);
    // Counts follow the rows at once, so the sidebar never lags behind the list.
    ctx.folders.recomputeCounts(folder.id);
    ctx.hub.touchCounts();
    done += batch.length;
    ctx.hub.changed({ folderIds: [folder.id], added, updated });
    await addSnippets(ctx, client, folder, fetched, added);
    ctx.hub.emit({
      type: 'sync:progress',
      accountId: folder.account_id,
      folderId: folder.id,
      phase: 'initial',
      done,
      total: picks.length,
    });
  }
  // The previews do not say when the connection was lost. This job may be done again then (WorkPool), and with the
  // cursors in place the second run would find nothing to report. Nothing below waits.
  stillConnected(client);
  res.removed.push(...joinTwins(ctx, folder.id));
  res.added.push(...[...stored].filter((id) => ctx.messages.row(id)?.folder_id === folder.id));
  tries.clear();
  // Only now do we persist cursors, so an interrupted sync restarts cleanly.
  ctx.folders.saveSyncState(folder.id, {
    uidvalidity: Number(mb.uidValidity),
    uidnext: next,
    highestmodseq: mb.highestModseq !== undefined ? mb.highestModseq.toString() : null,
    serverExists: mb.exists,
    lastSyncAt: ctx.now(),
    oldestSyncedUid: picks.length > 0 ? Math.min(...picks) : next,
    historyComplete: mb.exists <= picks.length,
  });
  wantMail(ctx, folder.id, [...missed]); // (not possible before: what is noted belongs to the cursors)
  return res;
}

async function incrementalSync(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: Mailbox,
  state: NonNullable<ReturnType<EngineContext['folders']['syncState']>>,
  res: SyncResult,
): Promise<SyncResult> {
  const serverModseq = mb.highestModseq !== undefined ? mb.highestModseq.toString() : null;
  const fromUid = state.uidnext ?? 1;
  const oldest = state.oldestSyncedUid ?? 1;
  let next = Math.max(nextUid(mb, []), fromUid);
  /** New mail that this sync asked for, and what the server gave out of it. */
  const asked = new Set<number>();
  const came = new Set<number>();
  const due = dueWaits(ctx, folder.id, fromUid);
  if (
    mailboxUnchanged(
      {
        uidValidity: Number(mb.uidValidity),
        uidNext: mb.uidNext,
        highestModseq: serverModseq,
        exists: mb.exists,
      },
      {
        uidnext: state.uidnext,
        highestmodseq: state.highestmodseq,
        serverExists: state.serverExists,
      },
    )
  ) {
    if (mb.exists > 0) await fetchNew(due);
    ctx.folders.saveSyncState(folder.id, { lastSyncAt: ctx.now() });
    if (res.added.length + res.updated.length === 0) return emptyResult('unchanged');
    tellChanges(ctx, folder, res);
    return res;
  }

  // 1. New messages. (A server that does not tell UIDNEXT is always asked.)
  if (mb.exists > 0 && (!mb.uidNext || mb.uidNext > fromUid)) await fetchFrom(fromUid);
  // (When all new mail was refused just now, that was the try for the other mail too.)
  if (mb.exists > 0 && (came.size > 0 || asked.size === 0)) await fetchNew(dueWaits(ctx, folder.id, fromUid));

  /** Everything from the cursor on. */
  async function fetchFrom(from: number): Promise<void> {
    let rows: FetchedLike[] | null = null;
    try {
      rows = wholeMails((await client.fetchAll(`${from}:*`, HEADER_QUERY, { uid: true })) as unknown as FetchedLike[]);
    } catch (e) {
      if (!isRefusal(client, e)) throw e;
    }
    if (rows) {
      rows = rows.filter((m) => m.uid >= from);
      next = nextUid({ ...mb, uidNext: next }, rows.map((m) => m.uid));
      return takeNew(rows);
    }
    const uids = answered(await client.search({ uid: `${from}:*` }, { uid: true })).filter((uid) => uid >= from);
    await fetchNew(uids.filter((uid) => ctx.messages.idAt(folder.id, uid) === null)); // (a sync that broke off has stored some)
    next = nextUid({ ...mb, uidNext: next }, uids); // also behind the mail that did not come in
  }

  /** The mail that comes in is stored at once. The rest stays new: the next syncs ask for it again. */
  async function fetchNew(uids: number[]): Promise<void> {
    if (uids.length === 0) return;
    const stuck = stuckFor(ctx, folder.id);
    const { rows, refused, unasked, error } = await (stuck > 0 ? fetchWary(client, uids, stuck) : fetchEach(client, uids));
    await takeNew(rows.filter((m) => uids.includes(m.uid)));
    uids.forEach((uid) => asked.add(uid));
    const missed = uids.filter((uid) => !came.has(uid));
    const tries = new Tries(ctx, client, folder.id, 'new');
    if (missed.length <= MAX_WAITS) {
      const later = new Set(unasked);
      noteWaits(ctx, folder.id, missed.filter((uid) => !later.has(uid)), unasked, came.size === 0);
      tries.clear();
    } else if (error && !tries.goOnAfter(error, true)) {
      throw error; // the server has a problem: the cursor stays where it is
    } else {
      ctx.log.warn({ folderId: folder.id, count: missed.length, refused: refused.length }, 'very much new mail does not come in; the check for missing mail looks for it');
    }
  }

  async function takeNew(rows: FetchedLike[]): Promise<void> {
    rows.forEach((m) => came.add(m.uid));
    const { added, updated } = upsertFetched(ctx, folder, Number(mb.uidValidity), rows, true);
    learnContacts(ctx, added);
    await addSnippets(ctx, client, folder, rows, added);
    res.added.push(...added);
    res.updated.push(...updated);
    const isAdded = new Set(added);
    for (const uid of new Set(rows.filter((m) => !flagsToSet(m.flags).seen).map((m) => m.uid))) {
      const id = ctx.messages.idAt(folder.id, uid);
      if (id !== null && isAdded.has(id)) res.newUnread.push(id);
    }
  }

  // 2. Flag changes and expunges.
  let serverUids: Set<number> | null = null;
  let flagUpdates: ReturnType<typeof diffFlags> = [];
  const range = syncedRange(ctx, folder.id, oldest);
  if (mb.exists === 0) {
    serverUids = new Set();
  } else {
    // Messages with a queued (not yet sent) flag change keep their local flags until it is sent.
    const queued = ctx.pendingOps?.messageIdsWithFlagOps(folder.account_id);
    // All rows, also older ones that a search on the server brought: CONDSTORE reports changes of any age.
    const local = ctx.messages
      .flagRows(folder.id, 1)
      .filter((r) => !queued || !queued.has(r.id));
    const canCondstore = serverModseq !== null && state.highestmodseq !== null;
    let usedCondstore = false;
    if (canCondstore) {
      try {
        const changed = (await client.fetchAll(
          '1:*',
          { uid: true, flags: true },
          { uid: true, changedSince: BigInt(state.highestmodseq!) },
        )) as unknown as FetchedLike[];
        const remote: RemoteFlags[] = changed.map((m) => ({
          uid: m.uid,
          flags: flagsToSet(m.flags),
          modseq: m.modseq?.toString() ?? null,
        }));
        flagUpdates = diffFlags(local, remote);
        const all = answered(await client.search({ uid: range.set }, { uid: true }));
        serverUids = new Set(all);
        usedCondstore = true;
      } catch (e) {
        ctx.log.debug(
          { err: (e as Error).message },
          'CONDSTORE path failed; using full flag fetch',
        );
      }
    }
    if (!usedCondstore) {
      const all = (await client.fetchAll(
        range.set,
        { uid: true, flags: true },
        { uid: true },
      )) as unknown as FetchedLike[];
      serverUids = new Set(all.map((m) => m.uid));
      flagUpdates = diffFlags(
        local,
        all.map((m) => ({ uid: m.uid, flags: flagsToSet(m.flags) })),
      );
    }
  }
  // Nothing is removed, and no cursor moves on, with an answer that is not complete.
  stillConnected(client);
  if (flagUpdates.length > 0) {
    res.updated.push(...ctx.messages.applyFlags(folder.id, flagUpdates));
  }
  // The list has mail that step 1 did not: it came in a moment ago, or the UIDNEXT of the server is too low.
  // Exactly these UIDs are fetched: what comes in now is not in the list, and must not move the cursor.
  const late = [...(serverUids ?? [])].filter((uid) => uid >= next);
  await fetchNew(late);
  next = nextUid({ ...mb, uidNext: next }, late);
  if (serverUids) {
    // New mail that the server lists and left out of its answer, without a word.
    const silent = [...serverUids].filter(
      (uid) => uid >= fromUid && !came.has(uid) && !asked.has(uid) && ctx.messages.idAt(folder.id, uid) === null,
    );
    if (silent.length <= MAX_WAITS) noteWaits(ctx, folder.id, silent);
    dropWaits(ctx, folder.id, (uid) => range.asked(uid) && !serverUids!.has(uid));
    // Rows from `next` on are not in our picture of the folder: an upload or a move of ours that ran on
    // another connection meanwhile has just put them there.
    const localUids = ctx.messages.flagRows(folder.id, 1).map((r) => r.uid).filter((uid) => uid < next && range.asked(uid));
    const gone = findExpunged(localUids, serverUids);
    if (gone.length > 0) res.removed.push(...ctx.messages.deleteByUids(folder.id, gone));
    // The same answer the other way round: mail that is on the server and not here (looked at later).
    noteGaps(ctx, folder, serverUids, oldest, next);
  }

  ctx.folders.saveSyncState(folder.id, {
    uidnext: next,
    highestmodseq: serverModseq,
    serverExists: mb.exists,
    lastSyncAt: ctx.now(),
  });
  tellChanges(ctx, folder, res);
  ctx.hub.emit({
    type: 'sync:progress',
    accountId: folder.account_id,
    folderId: folder.id,
    phase: 'incremental',
    done: res.added.length,
    total: null,
  });
  return res;
}

function tellChanges(ctx: EngineContext, folder: FolderRow, { added, updated, removed }: SyncResult): void {
  const changed = updated.filter((id) => !added.includes(id));
  if (added.length + changed.length + removed.length > 0) {
    ctx.hub.changed({ folderIds: [folder.id], added, updated: changed, removed });
  }
}

interface UidList {
  uidValidity: string;
  uidNext: number;
  exists: number;
  to: number;
  uids: number[];
}
/** The lists of the folders where the user loads older mail page by page (in a big folder each is hundreds of KB). */
const uidLists = new WeakMap<EngineContext, Map<FolderId, UidList>>();
const MAX_UID_LISTS = 5;

/**
 * The UIDs in the folder, up to `to`. Kept for the next page, for as long as the folder that was just opened is the
 * same: new mail always raises UIDNEXT, and without new mail a deleted one lowers the count.
 */
async function uidsUpTo(ctx: EngineContext, client: ImapFlow, folderId: FolderId, mb: Mailbox, to: number): Promise<number[]> {
  if (to < 1 || mb.exists === 0) return [];
  const lists = uidLists.get(ctx) ?? new Map<FolderId, UidList>();
  uidLists.set(ctx, lists);
  const uidValidity = String(mb.uidValidity);
  const { uidNext, exists } = mb; // (before the question: it may change while the server answers)
  const kept = lists.get(folderId);
  if (kept && kept.uidValidity === uidValidity && kept.uidNext === uidNext && kept.exists === exists && kept.to >= to) return kept.uids;
  const uids = answered(await client.search({ uid: `1:${to}` }, { uid: true }));
  lists.delete(folderId);
  if (uidNext && client.usable) lists.set(folderId, { uidValidity, uidNext, exists, to, uids });
  for (const id of [...lists.keys()].slice(0, -MAX_UID_LISTS)) lists.delete(id);
  return uids;
}

/**
 * Fetch the next page of older messages (sync.loadOlder). Mostly they have lower UIDs than what is here. But mail that
 * was copied or imported into the folder has a high UID and an old date, so the first sync left it out: it comes first.
 */
export async function loadOlder(
  ctx: EngineContext,
  client: ImapFlow,
  folderId: FolderId,
): Promise<{ fetched: number; reachedStart: boolean }> {
  const folder = ctx.folders.row(folderId);
  if (!folder) return { fetched: 0, reachedStart: true };
  const state = ctx.folders.syncState(folderId)!;
  const oldest = state.oldestSyncedUid;
  // No cursors yet: the first sync of this folder has not finished. Nothing is known about "older"
  // then, so do not touch the cursors and do not claim that the start of the mailbox is reached.
  if (oldest === null && !state.historyComplete) return { fetched: 0, reachedStart: false };
  if (state.historyComplete || oldest === null) {
    ctx.folders.saveSyncState(folderId, { historyComplete: true });
    return { fetched: 0, reachedStart: true };
  }
  const mb = await client.mailboxOpen(folder.path, { readOnly: true });
  if (state.uidvalidity !== null && Number(mb.uidValidity) !== state.uidvalidity) {
    // Folder changed under us; a normal sync will purge and restart.
    return { fetched: 0, reachedStart: false };
  }
  // (Asked before the server answers: mail that is moved or deleted here meanwhile is not missing.)
  const left = leftForAge(ctx, folder, oldest);
  const to = left ? folder.uidnext! - 1 : oldest - 1;
  const server = await uidsUpTo(ctx, client, folderId, mb, to);
  const older = [...server.filter((u) => u < oldest), ...(left?.(server) ?? [])];
  const picks = pickInitialUids(older, OLDER_PAGE);
  let fetched = 0;
  const tries = new Tries(ctx, client, folder.id, 'older');
  for (const batch of chunk(picks, FETCH_BATCH)) {
    const rows = await tries.fetch(batch);
    const { added, updated } = upsertFetched(ctx, folder, Number(mb.uidValidity), rows);
    fetched += added.length;
    learnContacts(ctx, added);
    await addSnippets(ctx, client, folder, rows, added);
    ctx.hub.changed({ folderIds: [folderId], added, updated });
    ctx.hub.emit({
      type: 'sync:progress',
      accountId: folder.account_id,
      folderId,
      phase: 'older',
      done: Math.min(fetched, picks.length),
      total: picks.length,
    });
  }
  emitIdle(ctx, folder);
  tries.clear();
  // (While a change waits, `left` is null: it is not known what else is missing.)
  const reachedStart = picks.length >= older.length && left !== null;
  if (reachedStart) uidLists.get(ctx)?.delete(folderId);
  ctx.folders.saveSyncState(folderId, {
    oldestSyncedUid: picks.length > 0 ? Math.min(oldest, ...picks) : reachedStart ? 1 : oldest,
    historyComplete: reachedStart,
  });
  ctx.folders.recomputeCounts(folderId);
  ctx.hub.touchCounts();
  return { fetched, reachedStart };
}
