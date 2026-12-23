// Mail that is on the server but not (or not any more) on this PC, found by its Message-ID.
import type { ImapFlow } from 'imapflow';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { fetchedToHeader, type FetchedLike } from './parse';
import { chunk } from './syncDiff';
import { fetchHeaders, learnContacts } from './syncFolder';

/** More missing mail than this: read the list of the folder once instead of asking for each message. */
const ASK_ONE_BY_ONE = 20;

/**
 * Before rows are stored outside of a normal sync. The uids of a folder mean something only together with
 * its UIDVALIDITY, so it is remembered for a folder that is never synced (Gmail "All Mail").
 * False: the folder was rebuilt on the server since we last looked. Nothing may be stored now.
 */
export function uidsAreValid(ctx: EngineContext, folder: FolderRow, serverUidValidity: number, synced: boolean): boolean {
  const known = ctx.folders.syncState(folder.id)?.uidvalidity ?? null;
  if (known === serverUidValidity) return true;
  if (known !== null && synced) return false; // the next sync of the folder rebuilds it
  // Never synced: rows from an earlier search have uids of an unknown or an older list. Forget them.
  const removed = ctx.messages.purgeFolder(folder.id);
  if (removed.length > 0) {
    ctx.folders.recomputeCounts(folder.id);
    ctx.hub.changed({ folderIds: [folder.id], removed });
  }
  ctx.folders.saveSyncState(folder.id, { uidvalidity: serverUidValidity });
  return true;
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
  if (!uidsAreValid(ctx, folder, Number(mb.uidValidity), true)) return 0;
  const uids = new Set<number>();
  if (messageIds.length > ASK_ONE_BY_ONE) {
    const wanted = new Set(messageIds);
    const all = (await client.fetchAll('1:*', { uid: true, envelope: true }, { uid: true })) as unknown as FetchedLike[];
    for (const m of all) if (m.envelope?.messageId && wanted.has(m.envelope.messageId)) uids.add(m.uid);
  } else {
    for (const mid of messageIds) {
      for (const u of (await client.search({ header: { 'message-id': mid } }, { uid: true })) || []) uids.add(u);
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
