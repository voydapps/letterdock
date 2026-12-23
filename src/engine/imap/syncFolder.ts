// Folder sync (ARCHITECTURE.md 5.4): initial, incremental (CONDSTORE + fallback), load older.
import type { ImapFlow } from 'imapflow';
import type { FolderId } from '../../shared/ipc';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { fillSnippets } from './snippets';
import { COPY_HEADER, copyWords, fetchedToHeader, flagsToSet, type FetchedLike } from './parse';
import { clearTries, fetchPatiently, goOnAfter } from './badMail';
import { noteGaps } from './gapCheck';
import { checkStoredRows, joinTwins, syncedRange } from './rowCheck';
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
  /** Unseen messages added by an incremental sync (basis for M4 notifications). */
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
  headers: ['references', COPY_HEADER],
  // Gmail (X-GM-THRID) and servers with OBJECTID (THREADID) tell their own conversation id; for other
  // servers imapflow leaves the item out. (DESIGN-SPEC 3.10.1)
  threadId: true,
};

export async function fetchHeaders(client: ImapFlow, uids: number[]): Promise<FetchedLike[]> {
  if (uids.length === 0) return [];
  const rows = await client.fetchAll(toSequenceSet(uids), HEADER_QUERY, { uid: true });
  stillConnected(client);
  return rows as unknown as FetchedLike[];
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
 */
export function upsertFetched(
  ctx: EngineContext,
  folder: FolderRow,
  fetched: FetchedLike[],
): { added: number[]; updated: number[] } {
  const r = ctx.messages.upsertHeaders(
    fetched.map((m) => fetchedToHeader(folder.account_id, folder.id, m)),
  );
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
  if (result.kind !== 'unchanged') clearTries(ctx, folder.id, 'sync');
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
    result = await initialSync(ctx, client, folder, mb, syncDays);
  } else if (decision === 'first' || state.uidnext === null) {
    result = await initialSync(ctx, client, folder, mb, syncDays);
  } else {
    result = await incrementalSync(ctx, client, folder, mb, state);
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
): Promise<SyncResult> {
  const res = emptyResult('initial');
  const checked = await checkStoredRows(ctx, client, folder, mb);
  res.updated.push(...checked.updated);
  res.removed.push(...checked.removed);
  // After a UIDVALIDITY change: the rows that stayed have their new UIDs now.
  if (folder.uidvalidity !== null) ctx.folders.saveSyncState(folder.id, { uidvalidity: Number(mb.uidValidity) });
  const since = new Date(ctx.now() - syncDays * 86_400_000);
  // (Else all mail older than the window looks new to the next sync.)
  const top = mb.exists > 0 && !mb.uidNext ? await highestUid(client) : 0;
  const found = mb.exists > 0 ? answered(await client.search({ since }, { uid: true })) : [];
  const max = folder.role === 'inbox' ? INITIAL_MAX_INBOX : INITIAL_MAX_OTHER;
  const picks = pickInitialUids(found, max);
  const next = nextUid(mb, [...picks, top]);
  let done = 0;
  for (const batch of chunk(picks, FETCH_BATCH)) {
    const fetched = await fetchPatiently(ctx, client, folder.id, 'sync', batch);
    const { added, updated } = upsertFetched(ctx, folder, fetched);
    learnContacts(ctx, added);
    res.added.push(...added);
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
  res.removed.push(...joinTwins(ctx, folder.id));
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
  return res;
}

async function incrementalSync(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: Mailbox,
  state: NonNullable<ReturnType<EngineContext['folders']['syncState']>>,
): Promise<SyncResult> {
  const res = emptyResult('incremental');
  const serverModseq = mb.highestModseq !== undefined ? mb.highestModseq.toString() : null;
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
    ctx.folders.saveSyncState(folder.id, { lastSyncAt: ctx.now() });
    return emptyResult('unchanged');
  }

  const fromUid = state.uidnext ?? 1;
  const oldest = state.oldestSyncedUid ?? 1;

  let next = Math.max(nextUid(mb, []), fromUid);

  // 1. New messages. (A server that does not tell UIDNEXT is always asked.)
  if (mb.exists > 0 && (!mb.uidNext || mb.uidNext > fromUid)) {
    const rows = (await fetchFrom(fromUid)).filter((m) => m.uid >= fromUid);
    next = Math.max(next, nextUid(mb, rows.map((m) => m.uid)));
    await takeNew(rows);
  }

  async function fetchFrom(from: number): Promise<FetchedLike[]> {
    try {
      return (await client.fetchAll(`${from}:*`, HEADER_QUERY, { uid: true })) as unknown as FetchedLike[];
    } catch (e) {
      if (!goOnAfter(ctx, client, folder.id, 'sync', e)) throw e;
    }
    const uids = answered(await client.search({ uid: `${from}:*` }, { uid: true })).filter((uid) => uid >= from);
    next = nextUid({ ...mb, uidNext: next }, uids); // also behind the mail that is left out
    return fetchPatiently(ctx, client, folder.id, 'sync', uids);
  }

  async function takeNew(rows: FetchedLike[]): Promise<void> {
    const { added, updated } = upsertFetched(ctx, folder, rows);
    learnContacts(ctx, added);
    await addSnippets(ctx, client, folder, rows, added);
    res.added.push(...added);
    res.updated.push(...updated);
    const unseen = new Set(rows.filter((m) => !flagsToSet(m.flags).seen).map((m) => m.uid));
    if (unseen.size > 0) {
      const rowsByUid = new Map(
        ctx.messages.flagRows(folder.id, fromUid).map((r) => [r.uid, r.id]),
      );
      for (const uid of unseen) {
        const id = rowsByUid.get(uid);
        if (id !== undefined && added.includes(id)) res.newUnread.push(id);
      }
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
  for (const part of chunk(late, FETCH_BATCH)) {
    await takeNew((await fetchPatiently(ctx, client, folder.id, 'sync', part)).filter((m) => part.includes(m.uid)));
  }
  next = nextUid({ ...mb, uidNext: next }, late);
  if (serverUids) {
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
  const added = res.added;
  const updated = res.updated.filter((id) => !added.includes(id));
  if (added.length || updated.length || res.removed.length) {
    ctx.hub.changed({ folderIds: [folder.id], added, updated, removed: res.removed });
  }
  ctx.hub.emit({
    type: 'sync:progress',
    accountId: folder.account_id,
    folderId: folder.id,
    phase: 'incremental',
    done: added.length,
    total: null,
  });
  return res;
}

/** Fetch the next page of older messages (sync.loadOlder). */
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
  if (state.historyComplete || oldest === null || oldest <= 1) {
    ctx.folders.saveSyncState(folderId, { historyComplete: true });
    return { fetched: 0, reachedStart: true };
  }
  const mb = await client.mailboxOpen(folder.path, { readOnly: true });
  if (state.uidvalidity !== null && Number(mb.uidValidity) !== state.uidvalidity) {
    // Folder changed under us; a normal sync will purge and restart.
    return { fetched: 0, reachedStart: false };
  }
  const older = answered(await client.search({ uid: `1:${oldest - 1}` }, { uid: true }));
  const picks = pickInitialUids(older, OLDER_PAGE);
  let fetched = 0;
  for (const batch of chunk(picks, FETCH_BATCH)) {
    const rows = await fetchPatiently(ctx, client, folder.id, 'sync', batch);
    const { added, updated } = upsertFetched(ctx, folder, rows);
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
  const reachedStart = picks.length >= older.length;
  ctx.folders.saveSyncState(folderId, {
    oldestSyncedUid: picks.length > 0 ? Math.min(...picks) : 1,
    historyComplete: reachedStart,
  });
  ctx.folders.recomputeCounts(folderId);
  ctx.hub.touchCounts();
  return { fetched, reachedStart };
}
