// Deletes attachment files that belong to no message any more: <data>/attachments/<account>/<message>/.
// Mail that is deleted, moved away on the server or gone with its folder leaves its files behind.
// Everything in this folder can be downloaded again. Attachments of drafts are in <data>/compose and
// files of unsent mail in <data>/outbox and <data>/scheduled: this job never looks there.
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { EngineContext } from '../context';
import { deletingFiles } from './attachmentFiles';

/** Younger files are left alone: they can belong to a download that is not in the database yet. */
export const SWEEP_MIN_AGE_MS = 24 * 3_600_000;
const YIELD_EVERY = 50;

async function names(dir: string, kind: 'dirs' | 'files'): Promise<string[]> {
  try {
    // A link is neither: it is not followed and not deleted.
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => (kind === 'dirs' ? e.isDirectory() : e.isFile()))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** Returns how many files were deleted. `stopped` is asked between the folders. */
export async function sweepAttachments(ctx: EngineContext, stopped: () => boolean = () => false): Promise<number> {
  const root = join(ctx.dataDir, 'attachments');
  const owner = ctx.db.prepare('SELECT account_id AS a FROM message WHERE id = ?');
  const used = ctx.db.prepare('SELECT cached_path AS p FROM attachment WHERE message_pk = ? AND cached_path IS NOT NULL');
  const before = Date.now() - SWEEP_MIN_AGE_MS;
  let deleted = 0;
  let seen = 0;
  for (const account of await names(root, 'dirs')) {
    for (const message of await names(join(root, account), 'dirs')) {
      if (stopped()) return deleted;
      if (++seen % YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r));
      if (!/^\d{1,15}$/.test(message)) continue; // not made by the app
      const dir = join(root, account, message);
      // Skipped while a download writes there: next time.
      await deletingFiles(dir, async () => {
        for (const file of await names(dir, 'files')) {
          const path = join(dir, file);
          const st = await stat(path).catch(() => null);
          if (!st || Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs) > before) continue;
          const id = Number(message);
          const alive = (owner.get(id) as { a: string } | undefined)?.a === account;
          if (alive && (used.all(id) as { p: string }[]).some((r) => basename(r.p).toLowerCase() === file.toLowerCase())) continue;
          // A file that is open in another program cannot be deleted: next time.
          await rm(path).then(
            () => deleted++,
            () => undefined,
          );
        }
        await rmdir(dir).catch(() => undefined); // only when it is empty now
      });
    }
    await rmdir(join(root, account)).catch(() => undefined);
  }
  if (deleted > 0) ctx.log.info({ deleted }, 'old attachment files deleted');
  return deleted;
}
