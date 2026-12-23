// Mail that is on the server but not (or not any more) on this PC.
import type { ImapFlow, SearchObject } from 'imapflow';
import { AppException } from '../../shared/errors';
import { findProviderByHost } from '../../shared/providers';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { findMails, openBox, type MailId } from './moveMails';
import { checkStoredRows } from './rowCheck';
import { chunk } from './syncDiff';
import { fetchHeaders, learnContacts, upsertFetched } from './syncFolder';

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
 *     change. Rows with older numbers are forgotten first; while some have to stay (a pin), the answer is no:
 *     `openUids` looks for them on the server.
 */
export function uidsAreValid(ctx: EngineContext, folder: FolderRow, serverUidValidity: number): boolean {
  const known = ctx.folders.syncState(folder.id)?.uidvalidity ?? null;
  if (known === serverUidValidity) return true;
  if (!isNeverSynced(ctx, folder)) return false;
  const removed = ctx.messages.purgeFolder(folder.id, true);
  if (removed.length > 0) {
    ctx.folders.recomputeCounts(folder.id);
    ctx.hub.changed({ folderIds: [folder.id], removed });
  }
  if (ctx.messages.serverRows(folder.id).length > 0) return false;
  ctx.folders.saveSyncState(folder.id, { uidvalidity: serverUidValidity });
  return true;
}

/** The same with the folder open: in one that is never synced, the rows that have to stay get their new numbers. */
export async function openUids(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: { exists: number; uidValidity: bigint },
): Promise<boolean> {
  const uv = Number(mb.uidValidity);
  if (uidsAreValid(ctx, folder, uv)) return true;
  if (!isNeverSynced(ctx, folder)) return false;
  await checkStoredRows(ctx, client, folder, mb);
  ctx.folders.saveSyncState(folder.id, { uidvalidity: uv });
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

/** Look for these mails in one folder on the server and store their headers. Returns how many rows are new. */
export async function fetchMails(ctx: EngineContext, client: ImapFlow, folder: FolderRow, wanted: readonly MailId[]): Promise<number> {
  if (wanted.length === 0) return 0;
  const mb = await openBox(client, ctx.pendingOps?.serverPath?.(folder) ?? folder.path, true);
  if (!mb) return 0;
  if (!(await openUids(ctx, client, folder, mb))) {
    throw new AppException('SERVER_REJECTED', 'The folder changed on the server. Try again in a moment.', { retryable: true });
  }
  const found = await findMails(client, wanted);
  const missing = [...found.values()].map((h) => h.uid).filter((u) => ctx.messages.idAt(folder.id, u) === null);
  let added = 0;
  for (const part of chunk(missing, 100)) {
    const rows = await fetchHeaders(client, part);
    const res = upsertFetched(ctx, folder, Number(mb.uidValidity), rows);
    learnContacts(ctx, res.added);
    added += res.added.length;
    ctx.hub.changed({ folderIds: [folder.id], added: res.added });
  }
  if (added > 0) ctx.folders.recomputeCounts(folder.id);
  return added;
}
