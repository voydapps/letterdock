// Mail that is on the server but not (or not any more) on this PC, found by its Message-ID.
import type { ImapFlow, SearchObject } from 'imapflow';
import { AppException } from '../../shared/errors';
import { findProviderByHost } from '../../shared/providers';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { fetchedToHeader, type FetchedLike } from './parse';
import { chunk } from './syncDiff';
import { fetchHeaders, learnContacts } from './syncFolder';

/** More missing mail than this: read the list of the folder once instead of asking for each message. */
const ASK_ONE_BY_ONE = 20;

/** Gmail's "All Mail" and "Starred" hold everything twice: they are never synced, only searched. */
export function isNeverSynced(ctx: EngineContext, folder: FolderRow): boolean {
  const host = ctx.accounts.get(folder.account_id)?.imap.host ?? '';
  return folder.role !== null && ((findProviderByHost(host)?.skipSyncRoles ?? []) as string[]).includes(folder.role);
}

/**
 * May rows of this folder be stored outside of its normal sync? The uids of a folder mean something only
 * together with its UIDVALIDITY.
 *   - A synced folder: only when it is still the one we know. A rebuilt one waits for its sync.
 *   - A folder that is never synced: its UIDVALIDITY is remembered here, so a move that waits can notice a
 *     change. Rows with older numbers are forgotten first.
 */
export function uidsAreValid(ctx: EngineContext, folder: FolderRow, serverUidValidity: number): boolean {
  const known = ctx.folders.syncState(folder.id)?.uidvalidity ?? null;
  if (known === serverUidValidity) return true;
  if (!isNeverSynced(ctx, folder)) return false;
  const removed = ctx.messages.purgeFolder(folder.id);
  if (removed.length > 0) {
    ctx.folders.recomputeCounts(folder.id);
    ctx.hub.changed({ folderIds: [folder.id], removed });
  }
  ctx.folders.saveSyncState(folder.id, { uidvalidity: serverUidValidity });
  return true;
}

/** SEARCH that never takes "no answer" for "nothing found": imapflow returns false for both a refusal and a lost connection. */
export async function searchUids(client: ImapFlow, query: SearchObject): Promise<number[]> {
  const found = await client.search(query, { uid: true });
  if (found) return found;
  throw client.usable
    ? new AppException('SERVER_REJECTED', 'The server did not accept the search.', { retryable: true })
    : new AppException('HOST_UNREACHABLE', 'The connection to the server was lost.');
}

/** Fetch and store the headers of these messages of one folder. Returns how many rows are new. */
export async function fetchByMessageId(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  messageIds: readonly string[],
): Promise<number> {
  const mb = await client.mailboxOpen(ctx.pendingOps?.serverPath?.(folder) ?? folder.path, { readOnly: true });
  if (mb.exists === 0 || messageIds.length === 0) return 0;
  if (!uidsAreValid(ctx, folder, Number(mb.uidValidity))) {
    throw new AppException('SERVER_REJECTED', 'The folder changed on the server. Try again in a moment.', { retryable: true });
  }
  const uids = new Set<number>();
  if (messageIds.length > ASK_ONE_BY_ONE) {
    const wanted = new Set(messageIds);
    const all = (await client.fetchAll('1:*', { uid: true, envelope: true }, { uid: true })) as unknown as FetchedLike[];
    if (all.length === 0) throw new AppException('SERVER_REJECTED', 'The server did not list the folder.', { retryable: true });
    for (const m of all) if (m.envelope?.messageId && wanted.has(m.envelope.messageId)) uids.add(m.uid);
  } else {
    for (const mid of messageIds) {
      for (const u of await searchUids(client, { header: { 'message-id': mid } })) uids.add(u);
    }
  }
  const missing = [...uids].filter((u) => ctx.messages.idAt(folder.id, u) === null);
  let added = 0;
  for (const part of chunk(missing, 100)) {
    const rows = await fetchHeaders(client, part);
    const res = ctx.messages.upsertHeaders(rows.map((m) => fetchedToHeader(folder.account_id, folder.id, m)));
    learnContacts(ctx, res.added);
    added += res.added.length;
    ctx.hub.changed({ folderIds: [folder.id], added: res.added });
  }
  if (added > 0) ctx.folders.recomputeCounts(folder.id);
  return added;
}
