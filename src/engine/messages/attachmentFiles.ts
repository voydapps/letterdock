// Who works with files in the data folder right now: the downloads of a message (<data>/attachments/<account>/<message>/),
// files of the compose window, finished messages. They are written before the database knows them, and a job that
// deletes files must not come in between.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineContext } from '../context';

/** Folder (or one file) -> how many are writing or reading there. */
const inUse = new Map<string, number>();
/** Folder -> a job deletes there now. */
const deleting = new Map<string, Promise<unknown>>();

export function attachmentDir(ctx: EngineContext, accountId: string, messageId: number): string {
  return join(ctx.dataDir, 'attachments', accountId, String(messageId));
}

/** Nothing in `dir` is deleted while `work` runs. (It may be called again inside `work`.) */
export async function usingFiles<T>(dir: string, work: () => Promise<T>): Promise<T> {
  inUse.set(dir, (inUse.get(dir) ?? 0) + 1);
  try {
    await deleting.get(dir);
    return await work();
  } finally {
    const left = inUse.get(dir)! - 1;
    if (left > 0) inUse.set(dir, left);
    else inUse.delete(dir);
  }
}

/** Run `work`, which deletes in `dir`, unless somebody uses the folder. New users wait until it is done. */
export async function deletingFiles(dir: string, work: () => Promise<void>): Promise<void> {
  if (inUse.has(dir) || deleting.has(dir)) return;
  const run = work().catch(() => undefined);
  deleting.set(dir, run);
  await run;
  deleting.delete(dir);
}

/**
 * Delete the files of a message whose download was just taken out of the database. Not when it was downloaded
 * again since then (or a new message has got its number). What stays by that is found by the daily clean-up.
 */
export function deleteAttachmentFiles(ctx: EngineContext, accountId: string, messageId: number): Promise<void> {
  const dir = attachmentDir(ctx, accountId, messageId);
  return deletingFiles(dir, async () => {
    const linked = ctx.db.prepare('SELECT 1 FROM attachment WHERE message_pk = ? AND cached_path IS NOT NULL LIMIT 1').get(messageId);
    if (!linked) await rm(dir, { recursive: true, force: true });
  });
}
