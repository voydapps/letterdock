// Moving mail on the server, and finding out what became of it. Every message ends in one of these ways:
//   moved : it is in the target folder (`uid`: its number there, null when the server does not tell; `was`: its
//           number in the source folder, when it was seen there).
//   home  : it is still in the source folder, and it is certain that this command did not move it.
//           The same when the server does not say if it is there: nothing was sent for it.
//   gone  : it is in neither folder.
//   later : it is still in the source folder, and the server said "try again later".
// When that cannot be known (the connection broke), moveMails throws. The caller has written down before the
// command went out where new mail in the target would start (`Mark`), so the next try can look there first.
import type { ImapFlow } from 'imapflow';
import { AppException, toAppError } from '../../shared/errors';
import type { AppError } from '../../shared/ipc';
import { messageKey } from '../../shared/messageKey';
import type { Logger } from '../logger';
import { clearCommandFailure, takeCommandFailure, type CommandFailure } from './connectionPool';
import { fetchEach, isRefusal } from './badMail';
import { isTransientRefusal } from './errors';
import { fetchedToHeader, type FetchedLike, wholeMails } from './parse';
import { chunk, toSequenceSet } from './syncDiff';

/** What tells one mail from another on the server. */
export interface MailId {
  accountId: string;
  /** Message-ID. */
  mid: string | null;
  /** Fingerprint (shared/messageKey.ts). */
  key?: string;
  date?: number;
  size?: number | null;
  /** Only used to tell another mail with this Message-ID, date and another size from this one. */
  subject?: string;
}

/** The numbers of a mailbox. */
export interface Mark {
  uv: number | null;
  /** The next mail that arrives there gets this uid or a higher one. */
  next: number | null;
  /** Without the MOVE command: the flags (of `CARRIED`) that a mail had when its copy was made behind this mark. */
  flags?: string[];
}

export interface MoveItem extends MailId {
  /** Uid in the source folder; null: not known. */
  uid: number | null;
  /** Set when a move of this mail was sent before and its answer is not known. */
  sent?: Mark;
  /**
   * A copy of this very mail was made in the target behind this mark, and the server did not let us delete this one
   * (only without the MOVE command). While the copy is there, no other one is made.
   */
  copied?: Mark;
  /** A mail that is flagged on the server stays where it is. */
  holdFlagged?: boolean;
  /** Only find out where it is; if it is still in the source folder it stays there. */
  onlyLook?: boolean;
}

export type MoveOutcome =
  | { is: 'moved'; uid: number | null; was: number | null }
  | { is: 'home'; uid: number; why: 'flagged' | 'looked' }
  /** (`uid` null: it was looked for, and its number is not known.) */
  /** `notSure`: one that looks almost the same is there (`notToldError`). */
  /** `copied`: without the MOVE command, the copy in the target was made, and this one could not be deleted. */
  | { is: 'home'; uid: number | null; why: 'refused'; error: AppError; notSure?: true; copied?: { uid: number | null } }
  | { is: 'later'; uid: number; error: AppError }
  | { is: 'gone' };

export interface MoveResult<T> {
  of: Map<T, MoveOutcome>;
  /** UIDVALIDITY of the two folders now (null: the folder is not there, or was not looked at). */
  srcUv: number | null;
  destUv: number | null;
  /** The source folder has another UIDVALIDITY than expected. */
  rebuilt: boolean;
}

/** What a user changes on a mail, here and in other programs. */
const CARRIED = ['\\Flagged', '\\Seen', '\\Answered', '$Forwarded'];

const BATCH = 500;
/** More mails than this to look for: read the list of the folder instead of asking for each. */
const ASK_ONE_BY_ONE = 20;
/** More new mail in the target than this: ask for the mails instead of reading all of it. */
const MAX_NEW = 5000;
const DAY_MS = 86_400_000;

const lost = () => new AppException('HOST_UNREACHABLE', 'The connection to the server was lost.');

/** What the server said when it refused a command, as an error. */
export function refusal(c: ImapFlow, what: string, f: CommandFailure | undefined, log?: Logger): AppException {
  if (!c.usable) return lost();
  const reason = [f?.code ? `[${f.code}]` : '', f?.text ?? ''].filter(Boolean).join(' ');
  const transient = isTransientRefusal(f);
  log?.warn({ what, status: f?.status, code: f?.code, text: f?.text, command: f?.command, transient }, 'server refused a command');
  return new AppException('SERVER_REJECTED', `The server did not accept the ${what}.${reason ? ` It said: ${reason}` : ''}`, {
    retryable: transient,
    ...(reason ? { details: reason } : {}),
  });
}

/** The server has a mail that may be this one, and it does not give it out or it looks a little different. */
export const notToldError = (what: string): AppError =>
  new AppException('SERVER_REJECTED', `The ${what} was not done, because Letterdock could not tell for sure which message on the server it is.`, { retryable: false }).appError;

/** One of the two folders was built anew while we looked in the other: the numbers are of other mail now. Begin again. */
class Renumbered extends Error {}
/** After so many times it is not a rebuilt folder, but a server that gives new numbers at every open. */
const MAX_RENUMBERED = 3;

/** Runs `moveMails` again, at once and on the same connection, as long as one of its folders gets new numbers. */
export async function whenRenumbered<R>(move: (again: number) => Promise<R>): Promise<R> {
  for (let again = 0; ; again++) {
    try {
      return await move(again);
    } catch (e) {
      if (!(e instanceof Renumbered)) throw e;
    }
  }
}

/** SEARCH; no answer is an error, never "nothing found". */
async function search(c: ImapFlow, q: Parameters<ImapFlow['search']>[0]): Promise<number[]> {
  clearCommandFailure(c);
  const found = await c.search(q, { uid: true });
  if (found) return found;
  throw refusal(c, 'request', takeCommandFailure(c));
}

/** Which of these uids are in the open mailbox (`live`: not only waiting to be removed). */
async function present(c: ImapFlow, uids: readonly number[], live = false): Promise<Set<number>> {
  const out = new Set<number>();
  for (const part of chunk([...uids], BATCH)) {
    for (const u of await search(c, { uid: toSequenceSet(part), ...(live ? { deleted: false } : {}) })) out.add(u);
  }
  return out;
}

/**
 * Which mails were marked as deleted by us. The line can drop between the mark and the delete, and the next try (perhaps
 * after a restart) finds a mark and must know whose it is. So it is stored, right before the command goes out.
 */
export interface OurMarks {
  has(uid: number): boolean;
  /** These are marked now, or not any more. */
  set(uids: readonly number[], marked: boolean): void;
}

/**
 * Runs a delete of these. The server marks them as deleted first and then takes them away: when it refuses the second
 * half, the mark goes again, else nobody shows the mail any more, and it is still there. (Not a mark that was there before.)
 */
export async function deleteOrLeave<R>(c: ImapFlow, uids: readonly number[], ours: OurMarks, run: () => Promise<R>): Promise<R> {
  const live = [...(await present(c, uids, true))];
  if (live.length > 0) ours.set(live, true);
  try {
    return await run();
  } catch (e) {
    await takeBack(c, uids, ours);
    throw e;
  }
}

/** A delete that did not happen: our marks go. When the line drops now, it is not over: the next try does it. */
async function takeBack(c: ImapFlow, uids: readonly number[], ours: OurMarks): Promise<void> {
  const mine = uids.filter((u) => ours.has(u));
  if (await unmark(c, mine)) ours.set(mine, false);
  else if (!c.usable) throw lost();
}

/** Not to be deleted any more. False: the server did not do it for all. */
async function unmark(c: ImapFlow, uids: readonly number[]): Promise<boolean> {
  for (const part of chunk([...uids], BATCH)) {
    if (!c.usable || !(await c.messageFlagsRemove(toSequenceSet(part), ['\\Deleted'], { uid: true }).catch(() => false))) return false;
  }
  return true;
}

/** Opens a mailbox. Null: the server has no such folder. */
export async function openBox(c: ImapFlow, path: string, readOnly = false) {
  try {
    return await c.mailboxOpen(path, { readOnly });
  } catch (e) {
    if (!c.usable || (e as { responseStatus?: string }).responseStatus !== 'NO') throw e;
    if ((await c.list()).some((f) => f.path === path)) throw e;
    return null;
  }
}

/** A mail that was found by what it looks like. */
export interface Hit {
  uid: number;
  sameSize: boolean;
  /** Both sizes are known and not the same: another mail with this Message-ID, or a server that counts anew. */
  otherSize: boolean;
  /** `otherSize`, and the subject is another one too: it is not this mail. */
  other: boolean;
  /** There are no more mails like this one in the folder than were asked for. */
  alone: boolean;
}

export interface Search<T> {
  hits: Map<T, Hit>;
  /**
   * Not found, and that does not mean that they are not there: the server did not give out all mail that can be one of
   * these, or too little is known of them.
   */
  unsure: Set<T>;
}

const ID_QUERY = { uid: true, envelope: true, internalDate: true, size: true };
/** More mails than this that may be one of those the server refused: do not ask for each. */
const MAX_ASK = 100;

/** The server compares days, in the time zone of the mail. */
const around = (date: number) => ({ sentSince: new Date(date - DAY_MS), sentBefore: new Date(date + 2 * DAY_MS) });

/** Without these there is nothing to compare. */
const knownBy = (w: MailId): boolean => w.mid !== null || (w.key !== undefined && w.date !== undefined);
const keyFor = (w: MailId): string => w.key ?? messageKey({ accountId: w.accountId, messageId: w.mid, dateMs: 0, from: null, subject: '' });
const looksLike = (w: MailId, h: { date: number; size: number | null }, exact: boolean): boolean =>
  (w.mid === null || w.date === undefined || h.date === w.date) && (!exact || (w.size != null && h.size === w.size));

interface Listed {
  uid: number;
  mid: string | null;
  key: string;
  date: number;
  size: number | null;
  subject: string;
}

/** (The History keeps the first 200 characters.) */
const otherSubject = (w: MailId, h: Listed): boolean => w.subject !== undefined && w.subject.slice(0, 200) !== h.subject.slice(0, 200);

/** What the mails of the open mailbox look like. `missed`: the server has these, and did not give them out; `said`: why. */
async function list(
  c: ImapFlow,
  accountId: string,
  range: string,
  uids: number[] | null,
): Promise<{ mails: Listed[]; missed: number[]; said: CommandFailure | undefined }> {
  let rows: FetchedLike[] | null = null;
  try {
    rows = wholeMails((await c.fetchAll(range, ID_QUERY, { uid: true })) as unknown as FetchedLike[]);
  } catch (e) {
    if (!isRefusal(c, e)) throw e; // else one bad mail is enough for that: ask for smaller parts
  }
  if (!c.usable || !c.mailbox) throw lost();
  let said: CommandFailure | undefined;
  let all = uids;
  if (!rows) {
    all ??= await search(c, { uid: range });
    clearCommandFailure(c);
    ({ rows } = await fetchEach(c, all, undefined, ID_QUERY));
    said = takeCommandFailure(c);
  } else if (!all && range === '1:*' && rows.length < c.mailbox.exists) all = await search(c, { uid: range });
  const got = new Set(rows.map((m) => m.uid));
  const mails = rows.map((m): Listed => {
    const r = fetchedToHeader(accountId, 0, m);
    const key = messageKey({ accountId, messageId: r.messageId, dateMs: r.dateMs, from: r.from?.address ?? null, subject: r.subject });
    return { uid: m.uid, mid: r.messageId, key, date: r.dateMs, size: r.size, subject: r.subject };
  });
  return { mails, missed: (all ?? []).filter((u) => !got.has(u)), said };
}

/**
 * Another mail than `w`, for certain. Without a Message-ID (a draft gets one here that the server does not have) it is
 * another one when two of these are different: date, size, subject. One alone can be a server that counts anew.
 */
function isOther(w: MailId, h: Listed): boolean {
  if (w.key === h.key) return false;
  if (w.mid && h.mid) return w.mid !== h.mid;
  const differ = [w.date !== undefined && w.date !== h.date, w.size != null && h.size !== null && w.size !== h.size, otherSubject(w, h)];
  return differ.filter(Boolean).length > 1;
}

/**
 * What is under these numbers of the open mailbox: `there`: a mail, and not another one. `other`: for certain not this
 * mail. A mail that the server has and does not give out counts as this one.
 */
export async function lookAt<T extends MailId & { uid: number }>(c: ImapFlow, items: readonly T[]): Promise<{ there: Set<T>; other: Set<T> }> {
  const there = new Set<T>();
  const other = new Set<T>();
  for (const part of chunk([...items], BATCH)) {
    const uids = part.map((i) => i.uid);
    const { mails, missed } = await list(c, part[0]!.accountId, toSequenceSet(uids), uids);
    const byUid = new Map(mails.map((m) => [m.uid, m]));
    const refused = missed.length > 0 ? await present(c, missed) : new Set<number>();
    for (const i of part) {
      const m = byUid.get(i.uid);
      if (m ? !isOther(i, m) : refused.has(i.uid)) there.add(i);
      else if (m) other.add(i);
    }
  }
  return { there, other };
}

/**
 * Look for mails in the open mailbox. With a Message-ID the date must be the same too (some senders use one id for
 * every mail); of several, the one with the same size is taken. Without one: date, sender and subject.
 * A mail that the server does not give out is taken when it is the only one there with this Message-ID, and the server
 * finds it by its date and size too.
 * Two mails never get the same number.
 */
export async function findMails<T extends MailId>(c: ImapFlow, wanted: readonly T[], from = 1): Promise<Search<T>> {
  const out = new Map<T, Hit>();
  const unsure = new Set<T>();
  const box = c.mailbox;
  if (!box) throw lost();
  if (wanted.length === 0 || box.exists === 0 || box.uidNext <= from) return { hits: out, unsure };
  const answers = new Map<T, number[]>();
  const ask = async (w: T): Promise<number[]> => {
    let uids = answers.get(w);
    if (!uids) {
      uids = w.mid
        ? await search(c, { header: { 'message-id': w.mid } })
        : w.date === undefined
          ? []
          : await search(c, around(w.date));
      answers.set(w, (uids = uids.filter((u) => u >= from)));
    }
    return uids;
  };
  /** The server does not show us this one: does it have the date and the size of `w`? */
  const isIt = async (w: T, uid: number): Promise<boolean> => {
    if (w.date === undefined) return false;
    const size = w.size ? { larger: w.size - 1, smaller: w.size + 1 } : {};
    return (await search(c, { uid: String(uid), ...around(w.date), ...size })).includes(uid);
  };
  let range = `${from}:*`;
  let asked: number[] | null = null;
  if (wanted.length <= ASK_ONE_BY_ONE && !(from > 1 && box.uidNext - from <= MAX_NEW)) {
    const uids = new Set<number>();
    for (const w of wanted) for (const u of await ask(w)) uids.add(u);
    asked = [...uids];
    range = toSequenceSet(asked);
  }
  const { mails, missed, said } = asked?.length === 0 ? { mails: [], missed: [], said: undefined } : await list(c, wanted[0]!.accountId, range, asked);
  const byKey = new Map<string, Listed[]>();
  for (const m of [...mails].sort((a, b) => b.uid - a.uid)) {
    if (m.uid < from) continue; // "5:*" always holds the last mail, whatever its number is
    const l = byKey.get(m.key);
    if (l) l.push(m);
    else byKey.set(m.key, [m]);
  }
  const taken = new Set<number>();
  const kind = (w: T) => `${keyFor(w)}|${w.date}|${w.size}`;
  const same = new Map<string, number>();
  for (const w of wanted) same.set(kind(w), (same.get(kind(w)) ?? 0) + 1);
  const pass = (exact: boolean) => {
    for (const w of wanted) {
      if (out.has(w)) continue;
      const like = (byKey.get(keyFor(w)) ?? []).filter((h) => looksLike(w, h, exact));
      const free = like.filter((h) => !taken.has(h.uid));
      const hit = free.find((h) => !otherSubject(w, h)) ?? free[0];
      if (!hit) continue;
      taken.add(hit.uid);
      const otherSize = !exact && w.size != null && hit.size !== null;
      out.set(w, { uid: hit.uid, sameSize: exact, otherSize, other: otherSize && otherSubject(w, hit), alone: like.length <= same.get(kind(w))! });
    }
  };
  pass(true);
  pass(false);

  // Can it be one that the server did not give out?
  const bad = new Set(missed.filter((u) => u >= from));
  let asks = 0;
  for (const w of wanted) {
    if (out.has(w)) continue;
    if (!knownBy(w)) unsure.add(w);
    if (bad.size === 0 || unsure.has(w)) continue;
    const uids = answers.has(w) || asks++ < MAX_ASK ? await ask(w) : null;
    if (uids && !uids.some((u) => bad.has(u))) continue;
    const only = uids?.length === 1 && w.mid && same.get(kind(w)) === 1 && !taken.has(uids[0]!) ? uids[0]! : null;
    const uid = only !== null && (await isIt(w, only)) ? only : null;
    if (uid === null) unsure.add(w);
    else {
      taken.add(uid);
      out.set(w, { uid, sameSize: false, otherSize: false, other: false, alone: false });
    }
  }
  // Nothing at all came, and the server says that this passes: ask again later.
  if (unsure.size > 0 && mails.length === 0 && isTransientRefusal(said)) throw refusal(c, 'request', said);
  return { hits: out, unsure };
}

/**
 * Open a folder and find where these mails are in it now. `expectedUv`: the UIDVALIDITY that the uids belong to; when
 * the folder has another one, or a uid is not known, the mail is looked for. Null: it is not known which one that is,
 * so a uid only counts when it is the number of that mail. `uv` null: there is no such folder.
 * `forGood`: for a permanent delete a mail that is looked for must be known exactly, and there must be no second one like
 * it. `unclear`: these were not taken because of that. `unsure`: see findMails; also when all but the size is the same
 * (another copy, or a server that counts anew). `wrong`: with `forGood`, these uids are the numbers of other
 * mail: then the mail is looked for, and the folder must be checked (`repairFolder`). `live`: these are certainly not
 * marked as deleted (only known without `forGood`).
 */
export async function locate<T extends MailId & { uid: number | null }>(
  c: ImapFlow,
  path: string,
  expectedUv: number | null,
  items: readonly T[],
  forGood = false,
): Promise<{ uv: number | null; rebuilt: boolean; at: Map<T, number>; unclear: T[]; unsure: Set<T>; wrong: number[]; live: Set<T> }> {
  const at = new Map<T, number>();
  const live = new Set<T>();
  const other = new Map<MailId, number>();
  const unclear: T[] = [];
  const box = await openBox(c, path);
  if (!box) return { uv: null, rebuilt: false, at, unclear, unsure: new Set(), wrong: [], live };
  const uv = Number(box.uidValidity);
  const rebuilt = expectedUv !== null && uv !== expectedUv;
  const known = rebuilt ? [] : items.filter((i) => i.uid !== null);
  if (expectedUv !== null && forGood) {
    const seen = await lookAt(c, known.map((i) => ({ ...i, uid: i.uid!, item: i })));
    for (const { item, uid } of seen.there) at.set(item, uid);
    for (const { item, uid } of seen.other) other.set(item, uid);
  } else if (expectedUv !== null) {
    // (One question for nearly all mail: hardly ever one is marked as deleted, or gone.)
    const unmarked = await present(c, known.map((i) => i.uid!), true);
    const rest = known.filter((i) => !unmarked.has(i.uid!));
    const marked = rest.length > 0 ? await present(c, rest.map((i) => i.uid!)) : new Set<number>();
    for (const i of known) {
      if (unmarked.has(i.uid!)) live.add(i);
      if (unmarked.has(i.uid!) || marked.has(i.uid!)) at.set(i, i.uid!);
    }
  } else if (known.length > 0) {
    const uids = known.map((i) => i.uid!);
    const { mails } = await list(c, known[0]!.accountId, toSequenceSet(uids), uids);
    const byUid = new Map(mails.map((m) => [m.uid, m]));
    for (const i of known) {
      const m = byUid.get(i.uid!);
      if (m && m.key === keyFor(i) && looksLike(i, m, i.size != null) && (!forGood || (i.size != null && i.date !== undefined))) at.set(i, m.uid);
    }
  }
  const { hits, unsure } = await findMails(c, items.filter((i) => rebuilt || i.uid === null || other.has(i) || (expectedUv === null && !at.has(i))));
  for (const [i, hit] of hits) {
    if (hit.otherSize) {
      if (!hit.other) unsure.add(i);
      continue;
    }
    if (!forGood || (hit.sameSize && hit.alone && i.date !== undefined)) at.set(i, hit.uid);
    else if (other.has(i)) unsure.add(i);
    else unclear.push(i);
  }
  return { uv, rebuilt, at, unclear, unsure, wrong: [...other.values()], live };
}

/**
 * Move mails from one folder to another and say for each one what happened. `beforeSend` is called with the
 * numbers of the target right before a command goes out that can move `items`; it must be stored safely then, for each
 * one with its `flagsOf`. `nowFlags`: from now on these count as the flags that the mail had when its copy was made.
 * Call it in `whenRenumbered`. `again`: how often it had to begin again. After MAX_RENUMBERED times what is left stays
 * where it is.
 */
export async function moveMails<T extends MoveItem>(
  c: ImapFlow,
  o: {
    from: string;
    fromUv: number | null;
    to: string;
    items: readonly T[];
    what: string;
    log?: Logger;
    again: number;
    beforeSend(mark: Mark, items: readonly T[], flagsOf: (i: T) => string[] | undefined): void;
    nowFlags(i: T, flags: string[]): void;
    /** The copies of these are in the target already, and now they are taken out of the source. Store that too. */
    beforeRemove(items: readonly T[]): void;
    /** Was this one marked as deleted by us? And: these are now, or not any more (see `OurMarks`). */
    isOurs(i: T): boolean;
    setOurs(items: readonly T[], marked: boolean): void;
  },
): Promise<MoveResult<T>> {
  const res: MoveResult<T> = { of: new Map(), srcUv: null, destUv: null, rebuilt: false };
  const open = () => o.items.filter((i) => !res.of.has(i));
  const canMove = c.capabilities.has('MOVE');
  const withUid = (uids: readonly number[]) => o.items.filter((i) => at.has(i) && uids.includes(at.get(i)!));
  const ours: OurMarks = { has: (uid) => withUid([uid]).some((i) => o.isOurs(i)), set: (uids, marked) => o.setOurs(withUid(uids), marked) };

  // 1. Where are they now?
  const here = await locate(c, o.from, o.fromUv, o.items);
  const at = here.at;
  const src = here.uv !== null;
  res.srcUv = here.uv;
  res.rebuilt = here.rebuilt;

  // 2. Sent before, or not in the source any more: look in the target.
  const unsure = o.items.filter((i) => i.sent || i.copied || !at.has(i));
  if (unsure.length > 0) {
    const found = await inTarget(unsure);
    const twice: T[] = [];
    for (const i of unsure) {
      const hit = found.hits.get(i);
      if (!at.has(i)) {
        if (hit) res.of.set(i, { is: 'moved', uid: hit.uid, was: null });
        // (Sent before, and it is not in the target: then it is this one here.)
        else if (here.unsure.has(i) && !(i.sent && found.unsure.has(i))) res.of.set(i, { is: 'home', uid: null, why: 'refused', notSure: true, error: notToldError(o.what) });
        else res.of.set(i, i.sent || (knownBy(i) && found.unsure.has(i)) ? { is: 'moved', uid: null, was: null } : { is: 'gone' });
      }
      // Without the MOVE command a move is "copy, then delete": here only the copy was made.
      else if (hit?.sameSize && (i.sent || i.copied) && !canMove) {
        twice.push(i);
        res.of.set(i, { is: 'moved', uid: hit.uid, was: at.get(i)! });
      } else if (i.copied && !i.sent && !canMove && (hit || found.unsure.has(i))) {
        res.of.set(i, { is: 'home', uid: at.get(i)!, why: 'refused', notSure: true, error: notToldError(o.what), copied: { uid: null } });
      }
    }
    if (src && !(await backToSource(twice, (i) => found.hits.get(i)!.uid))) return res;
    // A flag that was set since the copy was made is only on the first one: that one stays, and so does the copy.
    const flagged = await flaggedOf(twice);
    for (const i of flagged) res.of.set(i, { is: 'home', uid: at.get(i)!, why: 'flagged' });
    if (flagged.size > 0) await takeBack(c, [...flagged].map((i) => at.get(i)!), ours); // (from a try that broke off)
    const rest = twice.filter((i) => !flagged.has(i));
    if (rest.length > 0) {
      if (!(await bringFlags(rest, (i) => found.hits.get(i)!.uid))) return res;
      o.beforeRemove(rest);
      await remove(rest, (i) => found.hits.get(i)!.uid);
    }
  }
  if (!src || open().length === 0) return res;

  // 3. Mail that has to stay.
  for (const i of open()) if (i.onlyLook) res.of.set(i, { is: 'home', uid: at.get(i)!, why: 'looked' });
  for (const i of await flaggedOf(open())) res.of.set(i, { is: 'home', uid: at.get(i)!, why: 'flagged' });

  // 4. Send. The user wants these, so they are not to be deleted any more: a mark goes with the mail to the other folder,
  // and there the next program that cleans up takes it away. (Left by a delete that broke off, or by another program.)
  const doubt = open().filter((i) => !here.live.has(i)).map((i) => at.get(i)!);
  if (doubt.length > 0) {
    const live = await present(c, doubt, true);
    if (!(await unmark(c, doubt.filter((u) => !live.has(u)))) && !c.usable) throw lost();
  }
  let created = false;
  for (let tries = 0; ; tries++) {
    const items = open();
    if (items.length === 0) return res;
    const mark = await numbersOf(c, o.to);
    if (mark.uv !== null) res.destUv = mark.uv;
    const flags = canMove ? null : await carriedOf(items.map((i) => at.get(i)!));
    o.beforeSend(mark, items, (i) => flags?.get(at.get(i)!));
    clearCommandFailure(c);
    const answer = await send(items, mark);
    if (open().length === 0) return res; // copied, but the server does not let us delete
    if (answer) {
      const uv = answer.uidValidity === undefined ? mark.uv : Number(answer.uidValidity);
      if (uv !== null) res.destUv = uv;
      const untold: T[] = [];
      for (const i of items) {
        const uid = answer.uidMap?.get(at.get(i)!);
        if (uid === undefined) untold.push(i);
        else res.of.set(i, { is: 'moved', uid, was: at.get(i)! });
      }
      if (untold.length === 0) return res;
      // The server did not say where these went, or it moved only some of them.
      const still = await present(c, untold.map((i) => at.get(i)!), !canMove);
      await settleMissing(untold.filter((i) => !still.has(at.get(i)!)), mark, true);
      if (tries === 0 || open().length === 0) continue;
      for (const i of open()) res.of.set(i, no(i, new AppException('SERVER_REJECTED', `The server did not do the ${o.what}.`)));
      return res;
    }
    const f = takeCommandFailure(c);
    if (!c.usable) throw lost();
    // Refused. Some of them may be gone (another device), and then the others can still go.
    const there = await present(c, items.map((i) => at.get(i)!));
    const missing = items.filter((i) => !there.has(at.get(i)!));
    if (missing.length > 0) {
      o.log?.info({ what: o.what, gone: missing.length, left: items.length - missing.length, code: f?.code, text: f?.text }, 'messages are gone from the server folder; skipped');
      await settleMissing(missing, mark, false);
      continue;
    }
    if (!created && /TRYCREATE|NONEXISTENT/i.test(f?.code ?? '')) {
      created = true;
      try {
        await c.mailboxCreate(o.to);
      } catch {
        /* already there, or not allowed: the next try tells */
      }
      continue;
    }
    const error = refusal(c, o.what, f, o.log);
    for (const i of open()) res.of.set(i, no(i, error));
    return res;
  }

  /**
   * After a look in the target, when there is still something to do in the source. The numbers in `at` must still be of
   * the same mail: else begin again. False: that did not help, and everything has its result. `copied`: these are in
   * the target, and are to be deleted here.
   */
  async function backToSource(copied: readonly T[] = [], copyOf: (i: T) => number | null = () => null): Promise<boolean> {
    if (copied.length + open().length === 0) return true;
    const box = await openBox(c, o.from);
    // (Object.is: a server that gives no UIDVALIDITY.)
    if (box && Object.is(Number(box.uidValidity), here.uv)) return true;
    return beginAgain(copied, copyOf);
  }

  /** Or, when that did not help: what is left stays where it is. */
  function beginAgain(copied: readonly T[], copyOf: (i: T) => number | null): false {
    if (o.again < MAX_RENUMBERED) throw new Renumbered();
    const error = notToldError(o.what);
    for (const i of open()) res.of.set(i, { is: 'home', uid: null, why: 'refused', notSure: true, error });
    for (const i of copied) res.of.set(i, { is: 'home', uid: null, why: 'refused', error, copied: { uid: copyOf(i) } });
    return false;
  }

  /** The flags of these mails in the open folder. (A server that does not tell them does not hold up the move.) */
  async function carriedOf(uids: readonly number[]): Promise<Map<number, string[]>> {
    const out = new Map<number, string[]>();
    try {
      for (const part of chunk([...uids], BATCH)) {
        for (const m of await c.fetchAll(toSequenceSet(part), { uid: true, flags: true }, { uid: true })) {
          if (m.flags) out.set(m.uid, CARRIED.filter((f) => m.flags!.has(f)));
        }
      }
    } catch (e) {
      if (!c.usable) throw e;
    }
    if (!c.usable || !c.mailbox) throw lost();
    return out;
  }

  /** Mail in the source folder that must stay there because it is flagged on the server. */
  async function flaggedOf(items: readonly T[]): Promise<Set<T>> {
    const hold = items.filter((i) => i.holdFlagged);
    const uids = new Set<number>();
    for (const part of chunk(hold.map((i) => at.get(i)!), BATCH)) {
      for (const u of await search(c, { uid: toSequenceSet(part), flagged: true })) uids.add(u);
    }
    return new Set(hold.filter((i) => uids.has(at.get(i)!)));
  }

  /**
   * The first mail goes, and the copy was made before. When the two have not the same flags, the newer change counts:
   * the one of the mail that is not as it was when the copy was made. (Not known how that was: nothing is taken away
   * from the copy.) False: see `backToSource`.
   */
  async function bringFlags(items: readonly T[], copyOf: (i: T) => number): Promise<boolean> {
    const first = await carriedOf(items.map((i) => at.get(i)!));
    const box = await openBox(c, o.to);
    // (The copies went with the folder, or the numbers are of other mail.)
    if (!box || !Object.is(Number(box.uidValidity), res.destUv)) return beginAgain(items, () => null);
    const copies = await carriedOf(items.map(copyOf));
    const changes = new Map<string, { add: number[]; remove: number[] }>(CARRIED.map((f) => [f, { add: [], remove: [] }]));
    for (const i of items) {
      const [mine, its] = [first.get(at.get(i)!), copies.get(copyOf(i))];
      if (!mine || !its) continue;
      const then = (i.sent ?? i.copied)?.flags;
      for (const f of CARRIED) {
        const has = mine.includes(f);
        if (has !== its.includes(f) && has !== (then?.includes(f) ?? false)) changes.get(f)![has ? 'add' : 'remove'].push(copyOf(i));
      }
    }
    let done = true;
    for (const [f, { add, remove: off }] of changes) {
      for (const part of chunk(add, BATCH)) done = (await c.messageFlagsAdd(toSequenceSet(part), [f], { uid: true })) && done;
      for (const part of chunk(off, BATCH)) done = (await c.messageFlagsRemove(toSequenceSet(part), [f], { uid: true })) && done;
    }
    if (!c.usable) throw lost();
    for (const i of done ? items : []) {
      const mine = first.get(at.get(i)!);
      if (mine) o.nowFlags(i, mine);
    }
    return backToSource(items, copyOf);
  }

  function no(i: T, e: AppException): MoveOutcome {
    const error = toAppError(e);
    return error.retryable ? { is: 'later', uid: at.get(i)!, error } : { is: 'home', uid: at.get(i)!, why: 'refused', error };
  }

  /** Not in the source folder any more. `ours`: the server said that it moved them. */
  async function settleMissing(items: T[], mark: Mark, ours: boolean): Promise<void> {
    if (items.length === 0) return;
    const found = await inTarget(items.map((i) => ({ ...i, sent: mark, item: i })));
    const maybe = new Set([...found.unsure].filter(knownBy).map((k) => k.item));
    const uidOf = new Map([...found.hits].map(([k, hit]) => [k.item, hit.uid]));
    for (const i of items) {
      const uid = uidOf.get(i);
      const was = at.get(i)!;
      res.of.set(i, uid !== undefined ? { is: 'moved', uid, was } : ours || maybe.has(i) ? { is: 'moved', uid: null, was } : { is: 'gone' });
    }
    await backToSource();
  }

  /**
   * Look in the target folder. When a command went out, the mail can only be behind the mark: one before it that looks
   * the same was there already. All of the folder counts only when there is no mark, or the folder was rebuilt since.
   */
  async function inTarget<I extends MoveItem>(items: readonly I[]): Promise<Search<I>> {
    const out = new Map<I, Hit>();
    const dest = await openBox(c, o.to, true);
    if (!dest) return { hits: out, unsure: new Set() };
    res.destUv = Number(dest.uidValidity);
    const markOf = (i: I): Mark | undefined => i.sent ?? i.copied;
    const marked = items.filter((i) => markOf(i)?.next != null && markOf(i)!.uv === res.destUv);
    const next = marked.reduce((n, i) => Math.min(n, markOf(i)!.next!), Infinity);
    const behind = await findMails(c, marked, next);
    for (const [i, hit] of behind.hits) out.set(i, hit);
    const used = new Set([...out.values()].map((v) => v.uid));
    const all = await findMails(c, items.filter((i) => !marked.includes(i)));
    for (const [i, hit] of all.hits) {
      if (used.has(hit.uid)) continue;
      if (!hit.otherSize) out.set(i, hit);
      else if (!hit.other) all.unsure.add(i);
    }
    return { hits: out, unsure: new Set([...behind.unsure, ...all.unsure]) };
  }

  async function send(items: T[], mark: Mark): Promise<{ uidMap?: Map<number, number>; uidValidity?: bigint } | false> {
    const set = toSequenceSet(items.map((i) => at.get(i)!));
    if (canMove) {
      const r = await c.messageMove(set, o.to, { uid: true });
      if (r === undefined) throw lost();
      return r;
    }
    const r = await c.messageCopy(set, o.to, { uid: true });
    if (r === undefined) throw lost();
    if (r) await remove(items, (i) => r.uidMap?.get(at.get(i)!) ?? null, mark);
    return r;
  }

  /** The second half of "copy, then delete". A temporary problem throws: the mark says that the copy may be there. */
  async function remove(items: T[], copyOf: (i: T) => number | null, mark?: Mark): Promise<void> {
    const live = await present(c, items.map((i) => at.get(i)!), true);
    if (live.size > 0) ours.set([...live], true);
    clearCommandFailure(c);
    if (await c.messageDelete(toSequenceSet(items.map((i) => at.get(i)!)), { uid: true })) return;
    const e = refusal(c, o.what, takeCommandFailure(c), o.log);
    if (e.appError.retryable) {
      // (The user can still take the move back, and then it must not be marked.)
      await takeBack(c, items.map((i) => at.get(i)!), ours);
      throw e;
    }
    // Marked as deleted, only not taken away: then it is hidden there, here and in other programs.
    const shown = await present(c, items.map((i) => at.get(i)!), true);
    // (A server without UIDPLUS did not say where the copies are.)
    const untold = items.filter((i) => mark && shown.has(at.get(i)!) && copyOf(i) === null);
    const looked = new Map<T, number>();
    if (untold.length > 0) {
      for (const [k, hit] of (await inTarget(untold.map((i) => ({ ...i, sent: mark, item: i })))).hits) if (hit.sameSize) looked.set(k.item, hit.uid);
    }
    for (const i of items) {
      const [uid, copy] = [at.get(i)!, copyOf(i) ?? looked.get(i) ?? null];
      res.of.set(i, shown.has(uid) ? { is: 'home', uid, why: 'refused', error: e.appError, copied: { uid: copy } } : { is: 'moved', uid: copy, was: uid });
    }
  }
}

/** Where new mail in this folder will start. */
async function numbersOf(c: ImapFlow, path: string): Promise<Mark> {
  try {
    const s = await c.status(path, { uidNext: true, uidValidity: true });
    if (s) return { uv: s.uidValidity === undefined ? null : Number(s.uidValidity), next: s.uidNext ?? null };
  } catch (e) {
    if ((e as { code?: string }).code === 'NotFound') return { uv: null, next: null };
    throw e;
  }
  if (!c.usable) throw lost();
  return { uv: null, next: null };
}
