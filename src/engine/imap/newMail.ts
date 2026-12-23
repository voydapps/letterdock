// New mail stays new until the rules, the light features and the notification have seen it, whatever happens on
// the way. Two lists per folder (table kv) take care of that:
//   waits : new mail that the server lists and did not give out. The folder goes on without it, and the next syncs
//           ask for it again, less and less often. After enough tries and half an hour the check for missing mail
//           (gapCheck.ts) takes over. When it comes in within a day, by any way, it is new mail. (Mail that an
//           old version skipped is not in this list: it comes in quietly.)
//   news  : new mail that was stored and not handed over yet. It is written together with the mail, and removed
//           together with the notification: so a sync that breaks off, or the end of the app, does not lose it.
import type { EngineContext } from '../context';
import { readFolderNote, writeFolderNote } from '../db/folderNotes';
import type { FolderRow } from '../db/repos/folderRepo';
import { newMailToAnnounce } from '../notify';
import { wantMail } from './gapCheck';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const MIN_TRIES = 5;
const MIN_TIME = 30 * MIN;
/** More new mail than this that cannot be read is a server with a problem, not bad mail. */
export const MAX_WAITS = 200;

interface Wait {
  /** When it was refused first. */
  since: number;
  last: number;
  tries: number;
  /** The syncs do not ask for it any more. */
  over?: true;
}
interface Note {
  uidvalidity: number;
  waits: Record<string, Wait>;
  /** UID -> when we saw first that it is there. */
  news: Record<string, number>;
  /**
   * The last try got nothing at all: most likely the server has a problem, and not one mail. All waits then have
   * the same pause, counted from that try. Any mail that comes in ends this. The number of such tries.
   */
  stuck?: number;
}
const NAME = 'new_mail';

function read(ctx: EngineContext, folderId: number): Note | null {
  const s = ctx.folders.syncState(folderId);
  // (0: the folder is synced, and its server gives no UIDVALIDITY.)
  const uidvalidity = s?.uidvalidity ?? (s && s.uidnext !== null ? 0 : null);
  if (uidvalidity === null) return null;
  const n = readFolderNote<Note>(ctx.db, NAME, folderId);
  return n?.uidvalidity === uidvalidity && n.waits && n.news ? n : { uidvalidity, waits: {}, news: {} };
}

function write(ctx: EngineContext, folderId: number, n: Note): void {
  const now = ctx.now();
  const old: number[] = [];
  for (const [uid, w] of Object.entries(n.waits)) {
    // (Set back: a time in the future would never pass.)
    if (w.since > now) n.waits[uid] = { ...w, since: now, last: now };
    else if (now - w.since > DAY) {
      delete n.waits[uid];
      if (!w.over) old.push(Number(uid)); // (the app was closed most of the time)
    }
  }
  wantMail(ctx, folderId, old);
  const empty = Object.keys(n.waits).length + Object.keys(n.news).length === 0;
  if (Object.keys(n.waits).length === 0) delete n.stuck;
  writeFolderNote(ctx.db, NAME, folderId, empty ? null : n);
}

const isNew = (ctx: EngineContext, w: Wait): boolean => ctx.now() - w.since <= DAY;

function active(ctx: EngineContext, folderId: number): [number, Wait][] {
  const n = read(ctx, folderId);
  const waits = Object.entries(n?.waits ?? {})
    .filter(([, w]) => !w.over && isNew(ctx, w))
    .map(([uid, w]): [number, Wait] => [Number(uid), w]);
  if (!n?.stuck) return waits;
  // (The newest mail counts: it is asked for as soon as if it were alone.)
  const since = waits.reduce((max, [, w]) => Math.max(max, w.since), 0);
  const last = waits.reduce((max, [, w]) => Math.max(max, w.last), 0);
  return waits.map(([uid, w]) => [uid, { ...w, since, last }]);
}

/** How many tries in a row got nothing at all (0 = the last one got something). */
export const stuckFor = (ctx: EngineContext, folderId: number): number => read(ctx, folderId)?.stuck ?? 0;

/** Is there a note for any folder? (Quick: most of the time there is none.) */
export const anyNotes = (ctx: EngineContext): boolean =>
  ctx.db.prepare(`SELECT 1 FROM kv WHERE k >= '${NAME}:' AND k < '${NAME};' LIMIT 1`).get() !== undefined;

/** New mail that the syncs still ask for. (Nothing else has to look for it.) */
export const activeWaits = (ctx: EngineContext, folderId: number): Set<number> =>
  new Set(active(ctx, folderId).map(([uid]) => uid));

/** What this sync should ask for again, below its cursor. First the mail that was asked for least. */
export function dueWaits(ctx: EngineContext, folderId: number, below: number): number[] {
  const now = ctx.now();
  return active(ctx, folderId)
    .filter(([uid, w]) => uid < below && (now < w.last || now - w.last >= Math.min((now - w.since) / 10, MIN)))
    .sort((a, b) => a[1].tries - b[1].tries || a[0] - b[0])
    .map(([uid]) => uid);
}

/** How long until the next sync for this mail: `first`, then half of the time that it takes already, at most `max`. */
export function askAgainIn(ctx: EngineContext, folderId: number, first: number, max: number): number | null {
  const now = ctx.now();
  const waits = active(ctx, folderId).map(([, w]) => {
    const pause = Math.min(Math.max(first, (w.last - w.since) / 2), max);
    return now < w.last ? first : Math.max(first, w.last + pause - now);
  });
  return waits.length > 0 ? Math.min(...waits) : null;
}

/**
 * These new mails are on the server and did not come in. `unasked`: they were not even asked for. `nothing`: this
 * sync got no new mail at all; then it was a try for all of them.
 */
export function noteWaits(ctx: EngineContext, folderId: number, uids: number[], unasked: number[] = [], nothing = false): void {
  const n = uids.length + unasked.length > 0 ? read(ctx, folderId) : null;
  if (!n) return;
  const now = ctx.now();
  let fresh = 0;
  const over: number[] = [];
  const asked = new Set(nothing ? [...uids, ...unasked] : uids);
  if (nothing) n.stuck = (n.stuck ?? 0) + 1;
  for (const uid of [...uids, ...unasked]) {
    let w = n.waits[uid];
    if (!w) fresh++;
    if (!w || w.since > now) w = { since: now, last: now, tries: 0 };
    if (asked.has(uid)) w = { ...w, last: now, tries: w.tries + 1 };
    if (!w.over && w.tries >= MIN_TRIES && now - w.since >= MIN_TIME) {
      w = { ...w, over: true };
      over.push(uid);
    }
    n.waits[uid] = w;
  }
  write(ctx, folderId, n);
  if (fresh > 0) ctx.log.warn({ folderId, count: fresh }, 'the server does not give out some new mail; asking again soon');
  if (over.length > 0) {
    wantMail(ctx, folderId, over);
    ctx.log.warn({ folderId, count: over.length }, 'the server still does not give out some new mail; the check for missing mail asks for it later');
  }
}

/** The server told all UIDs it has: what is not there any more is not waited for. */
export function dropWaits(ctx: EngineContext, folderId: number, isGone: (uid: number) => boolean): void {
  const n = read(ctx, folderId);
  const gone = Object.keys(n?.waits ?? {}).filter((uid) => isGone(Number(uid)));
  if (!n || gone.length === 0) return;
  for (const uid of gone) delete n.waits[uid];
  write(ctx, folderId, n);
}

/**
 * Mail was stored (call it in the same transaction). `fresh`: it is new mail. Else it only is when it was waited
 * for. A mail that was here already is not. Returns the rows that were waited for and are new mail.
 */
export function noteArrived(ctx: EngineContext, folderId: number, uids: number[], added: number[], fresh: boolean): number[] {
  const n = read(ctx, folderId);
  if (!n || (!fresh && Object.keys(n.waits).length === 0)) return [];
  const now = ctx.now();
  const stored = new Map(added.map((id) => [ctx.messages.row(id)?.uid, id]));
  const late: number[] = [];
  let changed = n.stuck !== undefined && uids.length > 0;
  if (changed) delete n.stuck;
  for (const uid of uids) {
    const w = n.waits[uid];
    delete n.waits[uid];
    const since = w && isNew(ctx, w) ? w.since : fresh ? now : null;
    if (stored.has(uid) && since !== null) n.news[uid] = since;
    if (stored.has(uid) && w && isNew(ctx, w)) late.push(stored.get(uid)!);
    changed ||= w !== undefined || (stored.has(uid) && since !== null);
  }
  if (changed) write(ctx, folderId, n);
  return late;
}

/** New mail that did not come in yet, also what the syncs do not ask for any more: UID -> when it was refused first. */
export const waitedSince = (ctx: EngineContext, folderId: number): Map<number, number> =>
  new Map(Object.entries(read(ctx, folderId)?.waits ?? {}).filter(([, w]) => isNew(ctx, w)).map(([uid, w]) => [Number(uid), w.since]));

/** All new mail that the server listed and did not give out. */
export const refusedNews = (ctx: EngineContext, folderId: number): number[] =>
  Object.keys(read(ctx, folderId)?.waits ?? {}).map(Number);

/** UIDs of stored mail that waits for deliverNews. */
export const newsUids = (ctx: EngineContext, folderId: number): Set<number> =>
  new Set(Object.keys(read(ctx, folderId)?.news ?? {}).map(Number));

const running = new WeakMap<EngineContext, Map<number, Promise<void>>>();

/** Hand over the new mail of a folder: rules, choices for senders, light features, notification. Each mail once; one run at a time. */
export function deliverNews(ctx: EngineContext, folderId: number): Promise<void> {
  let runs = running.get(ctx);
  if (!runs) running.set(ctx, (runs = new Map()));
  const mine = (runs.get(folderId) ?? Promise.resolve()).catch(() => undefined).then(() => deliver(ctx, folderId));
  runs.set(folderId, mine);
  const done = () => {
    if (runs.get(folderId) === mine) runs.delete(folderId);
  };
  mine.then(done, done);
  return mine;
}

async function deliver(ctx: EngineContext, folderId: number): Promise<void> {
  const folder = ctx.folders.row(folderId);
  const news = Object.entries(read(ctx, folderId)?.news ?? {});
  if (!folder || news.length === 0) return;
  const seenAt = new Map<number, number>();
  for (const [uid, since] of news) {
    const id = ctx.messages.idAt(folderId, Number(uid));
    if (id !== null) seenAt.set(id, since);
  }
  const added = [...seenAt.keys()];
  const res = { kind: 'incremental' as const, added, newUnread: added };
  const failed = (what: string) => (e: unknown) =>
    ctx.log.warn({ err: String((e as Error)?.message ?? e) }, `${what} failed on new mail`);
  // Rules sort the new mail first, so mail that is moved, read or deleted does not notify.
  await ctx.rules?.onNewMail(folder, res).catch(failed('rules'));
  // Choices for single senders: mail that goes straight to Trash does not notify either.
  await ctx.senders?.afterSync(folder, res).catch(failed('the choices for senders'));
  // Mute and "a reply wakes the snoozed conversation" (also before the notification).
  await ctx.light?.onNewMail(folder, res).catch(failed('light features'));
  announce(ctx, folder, newMailToAnnounce(ctx, folder, res, seenAt));
  const n = read(ctx, folderId);
  if (!n) return;
  for (const [uid] of news) delete n.news[uid];
  write(ctx, folderId, n);
}

function announce(ctx: EngineContext, folder: FolderRow, messages: ReturnType<typeof newMailToAnnounce>): void {
  // An account hidden from All inboxes sends no new-mail notifications.
  if (messages.length === 0 || ctx.accounts.get(folder.account_id)?.inUnified === false) return;
  ctx.hub.emit({
    type: 'notify:newMail',
    accountId: folder.account_id,
    messages,
    archiveAvailable: !!(ctx.folders.rowByRole(folder.account_id, 'archive') || ctx.folders.rowByRole(folder.account_id, 'all')),
  });
}
