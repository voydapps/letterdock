// Is mail missing here that the server has? (rowCheck.ts asks the other way round: is the mail we have still there?)
//
// A folder sync only asks for mail from its cursor on, so a mail it left out once was never asked for again
// (0.2.5 to 0.6.20 skipped mail that arrived in the middle of a sync). This check compares the whole range that
// a folder is supposed to have with the server, and downloads what is missing:
//   - once for every folder (also the first time after the update), and once a week;
//   - when a sync sees a UID on the server that is not here (noteGaps). The sync has the list of all UIDs
//     anyway, so that costs nothing.
// Mail can be left out on purpose: it is older than the "keep mail" window. Those UIDs are written down, so
// they are looked at once, not at every sync. What was moved, deleted or thrown away here is still on the
// server until the change was sent: while anything waits for the account, nothing is checked.
//
// Found mail is stored like the mail of a first download: with its own date and read state, but without rules
// and without a notification. It can be weeks old, and read on another device: a rule that moves or deletes it
// now, or a sound for it, would be a surprise. (Rules can be run on a folder by hand.) The choices for senders
// ("always to Trash") leave it alone for good. Only new mail that the server refused less than a day ago is still new
// mail (newMail.ts). A clean-up whose numbers were shown before takes neither.
import type { ImapFlow, SearchObject } from 'imapflow';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { fetchEach, Tries } from './badMail';
import type { KnownMail } from '../messages/pendingQueue';
import { activeWaits, newsUids, refusedNews } from './newMail';
import { fetchedToHeader, type FetchedLike } from './parse';
import { findMissing, toSequenceSet } from './syncDiff';
import { addSnippets, answered, learnContacts, stillConnected, upsertFetched } from './syncFolder';

const DAY_MS = 86_400_000;
const AGAIN_MS = 7 * DAY_MS;
/** Mails per step. Between two steps other work gets its turn. */
const STEP = 50;
/** More than this in one folder is not a few skipped mails: it is downloaded, but the app does not call it "missing". */
const MANY = 100;

/** What is written down per folder (table kv; it is not in the backups, so a repaired database checks again). */
interface Note {
  uidvalidity: number;
  /** 0 = the whole folder is here ("load older" reached the start), else the "keep mail" window in days. */
  scope: number;
  /** UIDs that are not here on purpose, as a UID set. */
  left: string;
  /** UIDs that the server did not give out, as a UID set: they are asked for whatever their date is. */
  want?: string;
  /**
   * Of `left`: UIDs that the server listed and did not give out, so nobody has seen that mail here. Missing: an older
   * version wrote this note, and did not say which ones these are.
   */
  unseen?: string;
  /** When the last complete check ended (0 = never). */
  at: number;
  /** Something is missing, or the check did not finish. */
  open?: boolean;
  /** Very much was missing: say nothing about it. */
  quiet?: boolean;
  /** Mail that this check fetched so far, also before a pause or a restart. */
  fetched?: number;
  /** What the user was not told about yet (see takeFound). */
  found?: number;
}

const keyOf = (folderId: number): string => `gap_check:${folderId}`;

function readNote(ctx: EngineContext, folder: FolderRow): Note | null {
  const r = ctx.db.prepare('SELECT v FROM kv WHERE k = ?').get(keyOf(folder.id)) as { v: string } | undefined;
  if (!r) return null;
  try {
    const n = JSON.parse(r.v) as Note;
    return n.uidvalidity === folder.uidvalidity && typeof n.left === 'string' ? n : null;
  } catch {
    return null;
  }
}

function writeNote(ctx: EngineContext, folder: FolderRow, n: Note): void {
  ctx.db
    .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(keyOf(folder.id), JSON.stringify(n));
}

export function uidsOf(set: string): Set<number> {
  const out = new Set<number>();
  for (const part of set.split(',')) {
    const [a, b] = part.split(':').map(Number);
    if (a) for (let u = a; u <= (b ?? a); u++) out.add(u);
  }
  return out;
}

/** The server did not give out this mail. Look for it soon. */
export function wantMail(ctx: EngineContext, folderId: number, uids: number[]): void {
  const folder = ctx.folders.row(folderId);
  if (!folder || folder.uidvalidity === null || folder.uidnext === null || uids.length === 0) return; // (its first check comes anyway)
  const n = readNote(ctx, folder) ?? { uidvalidity: folder.uidvalidity, scope: -1, left: '', at: 0 };
  writeNote(ctx, folder, { ...n, open: true, want: toSequenceSet([...new Set([...uidsOf(n.want ?? ''), ...uids])]) });
}

const scopeOf = (folder: FolderRow, days: number): number => (folder.history_complete === 1 ? 0 : days);

/** All UIDs we have, also of snoozed mail and of mail marked as deleted. */
const uidsHere = (ctx: EngineContext, folderId: number): Set<number> =>
  new Set(ctx.db.prepare('SELECT uid FROM message WHERE folder_id = ? AND uid > 0').pluck().all(folderId) as number[]);

/**
 * For "load older": the mail in the downloaded range (from `from` on) that is not here because of its date. Only
 * mail that nobody asked for: refused mail is asked for elsewhere. The answer is for the UIDs of `server`, a list
 * that the server gives later. Null: not a time to compare, see `changesWait`.
 */
export function leftForAge(ctx: EngineContext, folder: FolderRow, from: number): ((server: number[]) => number[]) | null {
  if (folder.uidnext === null || changesWait(ctx, folder)) return null;
  const to = folder.uidnext;
  const n = readNote(ctx, folder);
  const not = new Set([...uidsHere(ctx, folder.id), ...activeWaits(ctx, folder.id), ...uidsOf(n?.unseen ?? ''), ...uidsOf(n?.want ?? '')]);
  return (server) => server.filter((u) => u >= from && u < to && !not.has(u));
}

/** Should this folder be checked? */
export function gapCheckDue(ctx: EngineContext, folder: FolderRow, days: number): boolean {
  if (folder.uidvalidity === null || folder.uidnext === null) return false; // its first sync did not finish
  const n = readNote(ctx, folder);
  if (!n || n.open || n.scope !== scopeOf(folder, days)) return true;
  return Math.abs(ctx.now() - n.at) > AGAIN_MS;
}

/** What was found in this folder since the user was told last. After this it counts as told. */
export function takeFound(ctx: EngineContext, folder: FolderRow): number {
  const n = readNote(ctx, folder);
  if (!n?.found) return 0;
  const { found, ...rest } = n;
  writeNote(ctx, folder, rest);
  return found;
}

/** Something of this account is not on the server yet, so what the server has and we do not proves nothing. */
export function changesWait(ctx: EngineContext, folder: FolderRow): boolean {
  if ((ctx.pendingOps?.count(folder.account_id) ?? 0) > 0) return true;
  if (folder.role !== 'drafts') return false;
  const some = ctx.db.prepare(
    `SELECT 1 FROM draft_state WHERE account_id = @a AND server_dirty = 1 AND content_json IS NOT NULL
     UNION ALL SELECT 1 FROM draft_tombstone WHERE account_id = @a
     UNION ALL SELECT 1 FROM draft_old_copy WHERE account_id = @a AND ready = 1`,
  );
  return some.get({ a: folder.account_id }) !== undefined;
}

/** Mail that belongs here could not be read from the server: look for it soon. */
export function askGapCheck(ctx: EngineContext, folder: FolderRow): void {
  const n = readNote(ctx, folder);
  if (n && !n.open) writeNote(ctx, folder, { ...n, open: true });
}

/** Called by a sync that has the UIDs of the folder: does one of them (`oldest` up to `next`) need a check? */
export function noteGaps(
  ctx: EngineContext,
  folder: FolderRow,
  server: ReadonlySet<number>,
  oldest: number,
  next: number,
): void {
  const n = readNote(ctx, folder);
  if (!n || n.open || changesWait(ctx, folder)) return; // checked soon anyway, or not a time to compare
  const missing = findMissing([...server], uidsHere(ctx, folder.id)).filter((u) => u >= oldest && u < next);
  if (missing.length === 0) return;
  const left = uidsOf(n.left);
  for (const u of activeWaits(ctx, folder.id)) left.add(u); // the syncs ask for it
  if (missing.some((u) => !left.has(u))) writeNote(ctx, folder, { ...n, open: true });
}

/**
 * The mail of this folder that the user can know. Another mail there is one that nobody has seen on this PC. When a
 * check has ended, it is known which mail is left out on purpose; else the "keep mail" window tells it.
 */
export function knownMail(ctx: EngineContext, folder: FolderRow, days: number): KnownMail {
  const n = readNote(ctx, folder);
  const scope = scopeOf(folder, days);
  const checked = n !== null && n.at > 0 && n.scope === scope && n.unseen !== undefined;
  const missed = new Set([...uidsOf(n?.unseen ?? ''), ...uidsOf(n?.want ?? ''), ...refusedNews(ctx, folder.id)]);
  const all = checked ? uidsOf(n.left) : new Set<number>();
  for (const u of missed) all.delete(u);
  for (const u of uidsHere(ctx, folder.id)) {
    all.add(u);
    missed.delete(u);
  }
  return {
    from: scope === 0 ? 1 : (folder.oldest_synced_uid ?? 1),
    uids: toSequenceSet([...all]),
    ...(missed.size > 0 ? { missed: toSequenceSet([...missed]) } : {}),
    ...(checked || scope === 0 ? {} : { since: ctx.now() - scope * DAY_MS }),
  };
}

/**
 * Is there mail with a UID below `to` in the open folder that is not in `known`? (The same question as gapStep's.)
 * `search` must throw when the server gives no answer.
 */
export async function hasUnknown(search: (q: SearchObject) => Promise<number[]>, known: KnownMail, to: number): Promise<boolean> {
  const { from, since } = known;
  if (from >= to) return false;
  const range = `${from}:${to - 1}`;
  const uids = uidsOf(known.uids);
  const other = (await search({ uid: range })).filter((u) => u >= from && u < to && !uids.has(u));
  if (other.length === 0 || since === undefined) return other.length > 0;
  const missed = uidsOf(known.missed ?? '');
  if (other.some((u) => missed.has(u))) return true;
  const recent = new Set(await search({ uid: range, since: new Date(since) }));
  return other.some((u) => recent.has(u));
}

/** What one check of one folder did so far. */
export interface GapWork {
  /** Folder numbers and window that the lists below belong to. */
  about: string;
  /** Still to download, newest first. Null: compare first. */
  todo: number[] | null;
  /** Looked at, and not downloaded. */
  left: Set<number>;
  /** Of these, the ones that the server lists and does not give out. */
  unseen: Set<number>;
  /** The whole check, also what it did before it was put off. */
  fetched: number;
  /** Fetched mail that was nowhere on this PC (what the user was told already is not in it). */
  found: number;
}
export const newGapWork = (): GapWork => ({ about: '', todo: null, left: new Set(), unseen: new Set(), fetched: 0, found: 0 });

export type GapAnswer = 'more' | 'done' | 'later';

/**
 * One step: compare (at the start and at the end), and download at most STEP missing mails. 'more': call it again. 'done': nothing is missing
 * any more, and that is written down. 'later': something changed meanwhile or waits; ask again later. It throws
 * when the server refuses or the connection breaks; the check is not done then.
 */
export async function gapStep(
  ctx: EngineContext,
  client: ImapFlow,
  folderId: number,
  days: () => number,
  work: GapWork,
): Promise<GapAnswer> {
  const now = ctx.folders.row(folderId);
  if (!now || now.uidvalidity === null || now.uidnext === null) return 'later';
  const folder: FolderRow & { uidvalidity: number; uidnext: number } = { ...now, uidvalidity: now.uidvalidity, uidnext: now.uidnext };
  const window = days();
  const scope = scopeOf(folder, window);
  const about = `${folder.uidvalidity} ${scope}`;
  if (work.about !== about) {
    const { fetched = 0, found = 0 } = readNote(ctx, folder) ?? {};
    Object.assign(work, { about, todo: null, left: new Set(), unseen: new Set(), fetched, found });
  }
  /** Nothing waits, and the range is still the one we asked for. */
  const same = (): boolean => {
    const f = ctx.folders.row(folderId);
    return (
      f !== null &&
      f.path === folder.path &&
      f.uidvalidity === folder.uidvalidity &&
      f.oldest_synced_uid === folder.oldest_synced_uid &&
      f.history_complete === folder.history_complete &&
      days() === window &&
      !changesWait(ctx, f)
    );
  };
  if (!same()) return 'later';

  // 1. Ask. A mail is only missing when it was not here before the question either: what is moved or deleted
  //    while the server answers is not.
  const before = uidsHere(ctx, folderId);
  const from = scope === 0 ? 1 : (folder.oldest_synced_uid ?? 1);
  const to = folder.uidnext - 1; // (what is newer belongs to the next sync, with its rules and notifications)
  const mb = await client.mailboxOpen(folder.path, { readOnly: true });
  if (Number(mb.uidValidity) !== folder.uidvalidity) return 'later'; // a normal sync rebuilds the folder
  const since = new Date(ctx.now() - window * DAY_MS);
  const tries = new Tries(ctx, client, folderId, 'gap');
  const want = uidsOf(readNote(ctx, folder)?.want ?? '');
  if (work.todo === null && (await compare())) return 'done';
  const todo = work.todo;
  if (todo === null || !same()) return 'later';

  /** Makes the list of what to download. True: nothing is missing, and that is written down. */
  async function compare(): Promise<boolean> {
    const server =
      mb.exists > 0 && to >= from
        ? answered(await client.search({ uid: `${from}:${to}` }, { uid: true })).filter((u) => u >= from && u <= to)
        : [];
    stillConnected(client);
    const waits = activeWaits(ctx, folderId); // new mail that the syncs still ask for
    const missing = findMissing(server, before).filter((u) => !waits.has(u));
    let picks = missing.filter((u) => !work.left.has(u));
    if (picks.length > 0 && scope !== 0) {
      const inWindow = new Set(answered(await client.search({ uid: `${from}:${to}`, since }, { uid: true })));
      for (const u of want) inWindow.add(u);
      for (const u of picks) if (!inWindow.has(u)) work.left.add(u);
      picks = picks.filter((u) => inWindow.has(u));
    }
    stillConnected(client);
    if (!same()) return false;
    if (picks.length > MANY) {
      const n = readNote(ctx, folder) ?? { uidvalidity: folder.uidvalidity, scope, left: '', at: 0 };
      writeNote(ctx, folder, { ...n, open: true, quiet: true }); // (also for the rest, after a pause or a restart)
    }
    if (picks.length === 0) {
      const unseen = missing.filter((u) => work.unseen.has(u));
      const still = missing.filter((u) => want.has(u)); // (asked for again by the next check)
      writeNote(ctx, folder, {
        uidvalidity: folder.uidvalidity,
        scope,
        left: toSequenceSet(missing),
        at: ctx.now(),
        unseen: toSequenceSet(unseen),
        ...(still.length > 0 ? { want: toSequenceSet(still) } : {}),
        ...(work.found > 0 ? { found: work.found } : {}),
      });
      tries.clear();
      // Always in the log, also when nothing was missing. Numbers only.
      ctx.log.info(
        {
          accountId: folder.account_id,
          folderId,
          role: folder.role,
          whole: scope === 0,
          from,
          to,
          onServer: server.length,
          missing: missing.length + work.fetched,
          fetched: work.fetched,
          leftOut: missing.length,
        },
        'checked a folder for missing mail',
      );
      return true;
    }
    work.todo = picks.sort((a, b) => b - a);
    return false;
  }

  // 2. Download, newest first.
  const note = readNote(ctx, folder);
  const picks = todo.slice(0, STEP);
  const answer = await fetchEach(client, picks);
  const got = answer.rows.filter((m) => picks.includes(m.uid));
  const refused = [...answer.refused, ...answer.unasked];
  // Refused mail: the rest is stored, then this check ends as failed. After some tries it is left out.
  const failed = refused.length > 0 && !tries.goOnAfter(answer.error, got.length === 0 && refused.length > 1);
  if (refused.length > 0 && !failed) {
    ctx.log.warn({ folderId, count: refused.length }, 'the server refuses to give out some mail; left out');
    for (const u of refused) [work.left, work.unseen].forEach((s) => s.add(u));
  }
  const silent = picks.filter((u) => !refused.includes(u) && !got.some((m) => m.uid === u));
  if (silent.length > 0) {
    const there = answered(await client.search({ uid: toSequenceSet(silent) }, { uid: true }));
    if (got.length === 0 && refused.length === 0 && there.length > 0) {
      const e = new Error('the server did not send the missing mail');
      if (!tries.goOnWithout(e)) throw e;
      ctx.log.warn({ folderId, count: there.length }, 'the server lists mail that it does not send; left out');
    }
    for (const u of silent) work.left.add(u);
    for (const u of there) work.unseen.add(u);
  }

  // 3. Store, in one go with the last look at what is here.
  if (!same()) return 'later';
  const here = uidsHere(ctx, folderId);
  const fresh: FetchedLike[] = [];
  for (const m of got) {
    if (here.has(m.uid)) continue;
    // (SINCE means a whole day. What the window left out by the minute stays out.)
    if (scope !== 0 && !want.has(m.uid) && fetchedToHeader(folder.account_id, folderId, m).internalMs < since.getTime()) work.left.add(m.uid);
    else fresh.push(m);
  }
  const { added } = upsertFetched(ctx, folder, folder.uidvalidity, fresh);
  const news = newsUids(ctx, folderId); // refused as new mail a short time ago: deliverNews takes it from here
  // Before anything else can look at them.
  ctx.senders?.foundLate(folder, added.filter((id) => !news.has(ctx.messages.row(id)!.uid)), false);
  const stored = uidsHere(ctx, folderId);
  for (const m of fresh) if (!stored.has(m.uid)) work.left.add(m.uid); // a draft that is not shown on purpose
  work.todo = todo.length > STEP ? todo.slice(STEP) : null;
  if (added.length > 0) {
    const quiet: number[] = [];
    const known = uidsOf(note?.left ?? '');
    const twin = ctx.db.prepare('SELECT 1 FROM message WHERE account_id = ? AND message_id = ? AND id <> ? LIMIT 1');
    const done = ctx.db.prepare('UPDATE message SET rules_done = 1 WHERE id = ?');
    for (const id of added) {
      const r = ctx.messages.row(id)!;
      if (news.has(r.uid)) continue;
      done.run(id);
      quiet.push(id);
      // Not worth telling: hidden mail, another copy of a mail we have (Gmail labels), and mail that was left
      // out on purpose and comes in now because the window is wider.
      const twice = r.message_id !== null && twin.get(r.account_id, r.message_id, id) !== undefined;
      if (r.flag_deleted === 0 && !twice && !note?.quiet && !known.has(r.uid)) work.found++;
    }
    work.fetched += added.length;
    const n = readNote(ctx, folder) ?? { uidvalidity: folder.uidvalidity, scope: -1, left: '', at: 0 };
    writeNote(ctx, folder, { ...n, open: true, fetched: work.fetched, found: work.found });
    const lowest = Math.min(...fresh.map((m) => m.uid));
    if (lowest < (folder.oldest_synced_uid ?? 1)) ctx.folders.saveSyncState(folderId, { oldestSyncedUid: lowest });
    learnContacts(ctx, added);
    ctx.folders.recomputeCounts(folderId);
    ctx.hub.touchCounts();
    ctx.hub.changed({ folderIds: [folderId], added });
    await ctx.light?.onNewMail(folder, { kind: 'initial', added: quiet }); // the mark of muted conversations
    await addSnippets(ctx, client, folder, fresh, added);
  }
  if (failed) throw answer.error;
  return 'more';
}
