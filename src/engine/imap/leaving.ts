// Headers from the server of mail that is on its way out of the folder.
import type { EngineContext } from '../context';
import type { HeaderInput } from '../db/repos/messageRepo';
import type { FolderRow } from '../db/repos/folderRepo';

/**
 * Only the mail that stays in this folder. The server still has mail here whose move away waits; its row is shown in
 * the folder it goes to, and a second row here would be mail that the user "moved" and sees again. `uv`: the
 * UIDVALIDITY that the uids of `rows` belong to.
 */
export function withoutLeaving(ctx: EngineContext, folder: FolderRow, uv: number, rows: HeaderInput[]): HeaderInput[] {
  const leaving = ctx.pendingOps?.leaving?.(folder.account_id, folder.id, uv, rows);
  return leaving && leaving.size > 0 ? rows.filter((r) => !leaving.has(r.uid)) : rows;
}
