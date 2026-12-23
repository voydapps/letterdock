// Moving mail on the server, and finding out what became of it. Every message ends in one of these ways:
//   moved : it is in the target folder (`uid`: its number there, null when the server does not tell; `was`: its
//           number in the source folder, when it was seen there).
//   home  : it is still in the source folder, and it is certain that this command did not move it.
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
import { isTransientRefusal } from './errors';
import { fetchedToHeader, type FetchedLike } from './parse';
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
}

/** The numbers of a mailbox. */
export interface Mark {
  uv: number | null;
  /** The next mail that arrives there gets this uid or a higher one. */
  next: number | null;
}

export interface MoveItem extends MailId {
  /** Uid in the source folder; null: not known. */
  uid: number | null;
  /** Set when a move of this mail was sent before and its answer is not known. */
  sent?: Mark;
  /** A mail that is flagged on the server stays where it is. */
  holdFlagged?: boolean;
  /** Only find out where it is; if it is still in the source folder it stays there. */
  onlyLook?: boolean;
}

export type MoveOutcome =
  | { is: 'moved'; uid: number | null; was: number | null }
  | { is: 'home'; uid: number; why: 'flagged' | 'looked' }
  | { is: 'home'; uid: number; why: 'refused'; error: AppError }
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
  /** There are no more mails like this one in the folder than were asked for. */
  alone: boolean;
}

/**
 * Look for mails in the open mailbox. With a Message-ID the date must be the same too (some senders use one id for
 * every mail); of several, the one with the same size is taken. Without one: date, sender and subject.
 * Two mails never get the same number.
 */
export async function findMails<T extends MailId>(c: ImapFlow, wanted: readonly T[], from = 1): Promise<Map<T, Hit>> {
  const out = new Map<T, Hit>();
  const box = c.mailbox;
  if (!box) throw lost();
  if (wanted.length === 0 || box.exists === 0 || box.uidNext <= from) return out;
  let range: string;
  if (wanted.length > ASK_ONE_BY_ONE || (from > 1 && box.uidNext - from <= MAX_NEW)) range = `${from}:*`;
  else {
    const uids = new Set<number>();
    for (const w of wanted) {
      const hits = w.mid
        ? await search(c, { header: { 'message-id': w.mid } })
        : w.date === undefined
          ? []
          : // The server compares days, in the time zone of the mail.
            await search(c, { sentSince: new Date(w.date - DAY_MS), sentBefore: new Date(w.date + 2 * DAY_MS) });
      for (const u of hits) if (u >= from) uids.add(u);
    }
    if (uids.size === 0) return out;
    range = toSequenceSet([...uids]);
  }
  const list = (await c.fetchAll(range, { uid: true, envelope: true, internalDate: true, size: true }, { uid: true })) as unknown as FetchedLike[];
  if (!c.usable || !c.mailbox) throw lost();
  interface Found {
    uid: number;
    date: number;
    size: number | null;
  }
  const byKey = new Map<string, Found[]>();
  const keyOf = (accountId: string, m: FetchedLike): { key: string; hit: Found } => {
    const r = fetchedToHeader(accountId, 0, m);
    return {
      key: messageKey({ accountId, messageId: r.messageId, dateMs: r.dateMs, from: r.from?.address ?? null, subject: r.subject }),
      hit: { uid: m.uid, date: r.dateMs, size: r.size },
    };
  };
  for (const m of [...list].sort((a, b) => b.uid - a.uid)) {
    if (m.uid < from) continue; // "5:*" always holds the last mail, whatever its number is
    const { key, hit } = keyOf(wanted[0]!.accountId, m);
    const l = byKey.get(key);
    if (l) l.push(hit);
    else byKey.set(key, [hit]);
  }
  const taken = new Set<number>();
  const keyFor = (w: T) => w.key ?? messageKey({ accountId: w.accountId, messageId: w.mid, dateMs: 0, from: null, subject: '' });
  const looksLike = (w: T, h: Found, exact: boolean) =>
    (w.mid === null || w.date === undefined || h.date === w.date) && (!exact || (w.size != null && h.size === w.size));
  const asked = new Map<string, number>();
  const kind = (w: T) => `${keyFor(w)}|${w.date}|${w.size}`;
  for (const w of wanted) asked.set(kind(w), (asked.get(kind(w)) ?? 0) + 1);
  const pass = (exact: boolean) => {
    for (const w of wanted) {
      if (out.has(w)) continue;
      const like = (byKey.get(keyFor(w)) ?? []).filter((h) => looksLike(w, h, exact));
      const hit = like.find((h) => !taken.has(h.uid));
      if (!hit) continue;
      taken.add(hit.uid);
      out.set(w, { uid: hit.uid, sameSize: exact, otherSize: !exact && w.size != null && hit.size !== null, alone: like.length <= asked.get(kind(w))! });
    }
  };
  pass(true);
  pass(false);
  return out;
}

/**
 * Open a folder and find where these mails are in it now. `expectedUv`: the UIDVALIDITY that the uids belong to; when
 * the folder has another one, or a uid is not known, the mail is looked for. `uv` null: there is no such folder.
 * `forGood`: for a permanent delete a mail that is looked for must be known exactly, and there must be no second one like
 * it. `unclear`: these were not taken because of that.
 */
export async function locate<T extends MailId & { uid: number | null }>(
  c: ImapFlow,
  path: string,
  expectedUv: number | null,
  items: readonly T[],
  forGood = false,
): Promise<{ uv: number | null; rebuilt: boolean; at: Map<T, number>; unclear: T[] }> {
  const at = new Map<T, number>();
  const unclear: T[] = [];
  const box = await openBox(c, path);
  if (!box) return { uv: null, rebuilt: false, at, unclear };
  const uv = Number(box.uidValidity);
  const rebuilt = expectedUv !== null && uv !== expectedUv;
  const known = rebuilt ? [] : items.filter((i) => i.uid !== null);
  const there = await present(c, known.map((i) => i.uid!));
  for (const i of known) if (there.has(i.uid!)) at.set(i, i.uid!);
  for (const [i, hit] of await findMails(c, items.filter((i) => rebuilt || i.uid === null))) {
    if (hit.otherSize) continue;
    if (forGood && !(hit.sameSize && hit.alone && i.date !== undefined)) unclear.push(i);
    else at.set(i, hit.uid);
  }
  return { uv, rebuilt, at, unclear };
}

/**
 * Move mails from one folder to another and say for each one what happened. `beforeSend` is called with the
 * numbers of the target right before a command goes out that can move `items`; it must be stored safely then.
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
    beforeSend(mark: Mark, items: readonly T[]): void;
  },
): Promise<MoveResult<T>> {
  const res: MoveResult<T> = { of: new Map(), srcUv: null, destUv: null, rebuilt: false };
  const open = () => o.items.filter((i) => !res.of.has(i));
  const canMove = c.capabilities.has('MOVE');

  // 1. Where are they now?
  const here = await locate(c, o.from, o.fromUv, o.items);
  const at = here.at;
  const src = here.uv !== null;
  res.srcUv = here.uv;
  res.rebuilt = here.rebuilt;

  // 2. Sent before, or not in the source any more: look in the target.
  const unsure = o.items.filter((i) => i.sent || !at.has(i));
  if (unsure.length > 0) {
    const found = await inTarget(unsure);
    const twice: T[] = [];
    for (const i of unsure) {
      const hit = found.get(i);
      if (!at.has(i)) res.of.set(i, hit ? { is: 'moved', uid: hit.uid, was: null } : i.sent ? { is: 'moved', uid: null, was: null } : { is: 'gone' });
      // Without the MOVE command a move is "copy, then delete": here only the copy was made.
      else if (hit?.sameSize && i.sent && !canMove) {
        twice.push(i);
        res.of.set(i, { is: 'moved', uid: hit.uid, was: at.get(i)! });
      }
    }
    if (src) await openBox(c, o.from);
    // A flag that was set since the copy was made is only on the first one: that one stays, and so does the copy.
    const flagged = await flaggedOf(twice);
    for (const i of flagged) res.of.set(i, { is: 'home', uid: at.get(i)!, why: 'flagged' });
    const rest = twice.filter((i) => !flagged.has(i));
    if (rest.length > 0) await remove(rest);
  }
  if (!src || open().length === 0) return res;

  // 3. Mail that has to stay.
  for (const i of open()) if (i.onlyLook) res.of.set(i, { is: 'home', uid: at.get(i)!, why: 'looked' });
  for (const i of await flaggedOf(open())) res.of.set(i, { is: 'home', uid: at.get(i)!, why: 'flagged' });

  // 4. Send.
  let created = false;
  for (let tries = 0; ; tries++) {
    const items = open();
    if (items.length === 0) return res;
    const mark = await numbersOf(c, o.to);
    if (mark.uv !== null) res.destUv = mark.uv;
    o.beforeSend(mark, items);
    clearCommandFailure(c);
    const answer = await send(items);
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

  /** Mail in the source folder that must stay there because it is flagged on the server. */
  async function flaggedOf(items: readonly T[]): Promise<Set<T>> {
    const hold = items.filter((i) => i.holdFlagged);
    const uids = new Set<number>();
    for (const part of chunk(hold.map((i) => at.get(i)!), BATCH)) {
      for (const u of await search(c, { uid: toSequenceSet(part), flagged: true })) uids.add(u);
    }
    return new Set(hold.filter((i) => uids.has(at.get(i)!)));
  }

  function no(i: T, e: AppException): MoveOutcome {
    const error = toAppError(e);
    return error.retryable ? { is: 'later', uid: at.get(i)!, error } : { is: 'home', uid: at.get(i)!, why: 'refused', error };
  }

  /** Not in the source folder any more. `ours`: the server said that it moved them. */
  async function settleMissing(items: T[], mark: Mark, ours: boolean): Promise<void> {
    if (items.length === 0) return;
    const found = await inTarget(items.map((i) => ({ ...i, sent: mark, item: i })));
    const uidOf = new Map([...found].map(([k, hit]) => [k.item, hit.uid]));
    for (const i of items) {
      const uid = uidOf.get(i);
      const was = at.get(i)!;
      res.of.set(i, uid !== undefined ? { is: 'moved', uid, was } : ours ? { is: 'moved', uid: null, was } : { is: 'gone' });
    }
    await openBox(c, o.from);
  }

  /**
   * Look in the target folder. When a command went out, the mail can only be behind the mark: one before it that looks
   * the same was there already. All of the folder counts only when there is no mark, or the folder was rebuilt since.
   */
  async function inTarget<I extends MoveItem>(items: readonly I[]): Promise<Map<I, Hit>> {
    const out = new Map<I, Hit>();
    const dest = await openBox(c, o.to, true);
    if (!dest) return out;
    res.destUv = Number(dest.uidValidity);
    const marked = items.filter((i) => i.sent?.next != null && i.sent.uv === res.destUv);
    const next = marked.reduce((n, i) => Math.min(n, i.sent!.next!), Infinity);
    for (const [i, hit] of await findMails(c, marked, next)) out.set(i, hit);
    const used = new Set([...out.values()].map((v) => v.uid));
    for (const [i, hit] of await findMails(c, items.filter((i) => !marked.includes(i)))) if (!used.has(hit.uid) && !hit.otherSize) out.set(i, hit);
    return out;
  }

  async function send(items: T[]): Promise<{ uidMap?: Map<number, number>; uidValidity?: bigint } | false> {
    const set = toSequenceSet(items.map((i) => at.get(i)!));
    if (canMove) {
      const r = await c.messageMove(set, o.to, { uid: true });
      if (r === undefined) throw lost();
      return r;
    }
    const r = await c.messageCopy(set, o.to, { uid: true });
    if (r === undefined) throw lost();
    if (r) await remove(items);
    return r;
  }

  /** The second half of "copy, then delete". A temporary problem throws: the mark says that the copy may be there. */
  async function remove(items: T[]): Promise<void> {
    clearCommandFailure(c);
    if (await c.messageDelete(toSequenceSet(items.map((i) => at.get(i)!)), { uid: true })) return;
    const e = refusal(c, o.what, takeCommandFailure(c), o.log);
    if (e.appError.retryable) throw e;
    for (const i of items) res.of.set(i, no(i, e));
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
