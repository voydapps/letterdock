// Mail that is on the server but not (or not any more) on this PC.
import type { ImapFlow, SearchObject } from 'imapflow';
import { AppException } from '../../shared/errors';
import { findProviderByHost } from '../../shared/providers';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { fetchEach } from './badMail';
import { findMails, openBox, type MailId } from './moveMails';
import { checkStoredRows, setRowsChecked } from './rowCheck';
import { chunk } from './syncDiff';
import { learnContacts, upsertFetched } from './syncFolder';

/** Gmail's "All Mail" and "Starred" hold everything twice: they are never synced, only searched. */
export function isNeverSynced(ctx: EngineContext, folder: FolderRow): boolean {
  const host = ctx.accounts.get(folder.account_id)?.imap.host ?? '';
  return folder.role !== null && ((findProviderByHost(host)?.skipSyncRoles ?? []) as string[]).includes(folder.role);
}

/**
 * May rows of this open folder be stored outside of its normal sync? The uids of a folder mean something only
 * together with its UIDVALIDITY.
 *   - A synced folder: only when it is still the one we know. A rebuilt one waits for its sync.
 *   - Another one (All Mail of Gmail): always. When the server has numbered it again, the rows that are here get
 *     their new numbers first. Rows that were never checked wait for the check after the connect (rowCheck.ts).
 */
export async function openUids(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  mb: { exists: number; uidValidity: bigint },
): Promise<boolean> {
  const uv = Number(mb.uidValidity);
  const known = ctx.folders.syncState(folder.id)?.uidvalidity ?? null;
  if (known === uv) return true;
  if (folder.uidnext !== null) return false;
  const checked = () => setRowsChecked(ctx, folder.id, uv);
  if (known !== null) await checkStoredRows(ctx, client, folder, { exists: mb.exists, uidValidity: mb.uidValidity }, checked);
  else if (ctx.messages.minUid(folder.id) !== null) return true;
  else checked();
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

/**
 * Look for these mails in one folder on the server and store their headers. `unsure`: these may be there all the same,
 * the server does not give them out. `alike`: there is one that is the same but for its size.
 */
export async function fetchMails<T extends MailId>(
  ctx: EngineContext,
  client: ImapFlow,
  folder: FolderRow,
  wanted: readonly T[],
): Promise<{ unsure: Set<T>; alike: Set<T> }> {
  const alike = new Set<T>();
  if (wanted.length === 0) return { unsure: new Set(), alike };
  const mb = await openBox(client, ctx.pendingOps?.serverPath?.(folder) ?? folder.path, true);
  if (!mb) return { unsure: new Set(), alike };
  if (!(await openUids(ctx, client, folder, mb))) {
    throw new AppException('SERVER_REJECTED', 'The folder changed on the server. Try again in a moment.', { retryable: true });
  }
  const { hits, unsure } = await findMails(client, wanted);
  const missing = [...hits.values()].map((h) => h.uid).filter((u) => ctx.messages.idAt(folder.id, u) === null);
  let added = 0;
  for (const part of chunk(missing, 100)) {
    const { rows } = await fetchEach(client, part); // (one that is refused does not stop the others)
    const res = upsertFetched(ctx, folder, Number(mb.uidValidity), rows);
    learnContacts(ctx, res.added);
    added += res.added.length;
    ctx.hub.changed({ folderIds: [folder.id], added: res.added });
  }
  if (added > 0) ctx.folders.recomputeCounts(folder.id);
  for (const [w, h] of hits) {
    if (h.otherSize && !h.other) alike.add(w);
    else if (ctx.messages.idAt(folder.id, h.uid) === null) unsure.add(w);
  }
  return { unsure, alike };
}
