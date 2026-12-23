// One mail that the server cannot give out must not stop a folder. Some servers refuse a whole FETCH because of
// it, or leave it out of the answer every time. The first tries count as "no answer", so that a passing problem
// loses nothing; from the third one on the folder goes on without that mail. (The check for missing mail in
// gapCheck.ts looks for it again.) The tries are counted in the table kv, so a new connection does not start over.
import type { ImapFlow } from 'imapflow';
import type { EngineContext } from '../context';
import { takeCommandFailure } from './connectionPool';
import { isTransientRefusal } from './errors';
import type { FetchedLike } from './parse';
import { chunk, FETCH_BATCH } from './syncDiff';
import { fetchHeaders, stillConnected } from './syncFolder';

export const MAX_TRIES = 3;
/** The server says it is busy, or refuses every mail: most likely that passes. (Some say "busy" about one mail.) */
const MAX_BUSY_TRIES = 10;

/** `sync`: download; `rows`: the check of stored rows; `gap`: the check for missing mail. */
export type TryKind = 'sync' | 'rows' | 'gap';
const keyOf = (folderId: number, kind: TryKind): string => `bad_mail:${kind}:${folderId}`;

/** Counts this try. Returns how many there were. */
export function countTry(ctx: EngineContext, folderId: number, kind: TryKind): number {
  return ctx.db
    .prepare(
      `INSERT INTO kv (k, v) VALUES (?, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)
       RETURNING CAST(v AS INTEGER)`,
    )
    .pluck()
    .get(keyOf(folderId, kind)) as number;
}

export function clearTries(ctx: EngineContext, folderId: number, kind: TryKind): void {
  ctx.db.prepare('DELETE FROM kv WHERE k = ?').run(keyOf(folderId, kind));
}

interface Refusal {
  code?: string;
  responseStatus?: string;
  serverResponseCode?: string;
  responseText?: string;
}

/**
 * The server answered a FETCH with NO or BAD. Is it time to go on without the mail that causes it? False for
 * all other errors: a broken connection, or a server that asks us to slow down.
 */
export function goOnAfter(ctx: EngineContext, client: ImapFlow, folderId: number, kind: TryKind, error: unknown): boolean {
  const e = error as Refusal;
  if (client.usable === false || !client.mailbox || e.code === 'ETHROTTLE') return false;
  if (e.responseStatus !== 'NO' && e.responseStatus !== 'BAD') return false;
  return countTry(ctx, folderId, kind) >= (isBusy(e) ? MAX_BUSY_TRIES : MAX_TRIES);
}
const isBusy = (e: Refusal): boolean => isTransientRefusal({ code: e.serverResponseCode, text: e.responseText });

/** The same when there is no answer about a mail: it is not in the answer, or a search for it was refused. */
export function goOnWithout(ctx: EngineContext, client: ImapFlow, folderId: number, kind: TryKind, error: unknown): boolean {
  const e = error as Refusal;
  if (e.responseStatus || e.code === 'ETHROTTLE') return goOnAfter(ctx, client, folderId, kind, e);
  const busy = isTransientRefusal(takeCommandFailure(client)); // (imapflow only tells that a search was refused)
  return countTry(ctx, folderId, kind) >= (busy ? MAX_BUSY_TRIES : MAX_TRIES);
}

/** Like fetchHeaders. When the server keeps refusing, mail by mail, without the ones it refuses. */
export async function fetchPatiently(
  ctx: EngineContext,
  client: ImapFlow,
  folderId: number,
  kind: TryKind,
  uids: number[],
): Promise<FetchedLike[]> {
  const out: FetchedLike[] = [];
  for (const part of chunk(uids, FETCH_BATCH)) {
    try {
      out.push(...(await fetchHeaders(client, part)));
      continue;
    } catch (e) {
      if (!goOnAfter(ctx, client, folderId, kind, e)) throw e;
    }
    let refused = 0;
    let last: unknown;
    for (const uid of part) {
      try {
        out.push(...(await fetchHeaders(client, [uid])));
      } catch (e) {
        stillConnected(client);
        if ((e as Refusal).code === 'ETHROTTLE') throw e;
        refused++;
        last = e;
      }
    }
    if (refused === part.length && refused > 1 && countTry(ctx, folderId, kind) < MAX_BUSY_TRIES) throw last;
    ctx.log.warn({ folderId, asked: part.length, refused }, 'the server refuses to give out some mail; left out');
  }
  return out;
}
