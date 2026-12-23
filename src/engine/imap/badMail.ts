// One mail that the server cannot give out must not stop a folder. Some servers refuse a whole FETCH because of
// it, or leave it out of the answer every time. Then the others are fetched without it, and it is asked for again
// later: new mail by the next syncs (newMail.ts), other mail by the check for missing mail (gapCheck.ts).
// When nothing at all comes in, it is more likely that the server has a problem: the work fails, nothing is
// skipped, and it is done again. Only after some tries it goes on. The tries are counted in the table kv, so a
// new connection does not start over.
import type { FetchQueryObject, ImapFlow } from 'imapflow';
import type { EngineContext } from '../context';
import { readFolderNote, writeFolderNote } from '../db/folderNotes';
import { takeCommandFailure } from './connectionPool';
import { isTransientRefusal } from './errors';
import { wantMail } from './gapCheck';
import type { FetchedLike } from './parse';
import { chunk, FETCH_BATCH } from './syncDiff';
import { fetchHeaders, stillConnected } from './syncFolder';

const MAX_TRIES = 3;
/** The server says it is busy, or refuses several mails and gives none: most likely that passes. */
const MAX_BUSY_TRIES = 10;
/** So many refusals one after the other, without any mail: the rest is not asked for now. */
const REFUSED_IN_A_ROW = 12;

const HOUR = 3_600_000;
/** What is fetched. Each kind has its own count. */
export type TryKind = 'first' | 'new' | 'older' | 'widen' | 'rows' | 'gap';
/** The tries of these must also take this long: a short problem of the server is over by then. */
const MIN_TIME: Partial<Record<TryKind, number>> = { new: HOUR / 2, older: HOUR / 2, widen: HOUR / 2 };
/** After this time without a failure the count starts again. (Some kinds are not tried more often than once a day.) */
const FORGET: Record<TryKind, number> = { first: 6 * HOUR, new: 6 * HOUR, older: 6 * HOUR, widen: 72 * HOUR, rows: 72 * HOUR, gap: 72 * HOUR };

interface Count {
  n: number;
  first: number;
  last: number;
}
interface Refusal {
  code?: string;
  responseStatus?: string;
  serverResponseCode?: string;
  responseText?: string;
}

/** The server answered with NO or BAD: not a broken connection, and not a server that asks us to slow down. */
export function isRefusal(client: ImapFlow, error: unknown): boolean {
  const e = error as Refusal;
  if (client.usable === false || !client.mailbox || e.code === 'ETHROTTLE') return false;
  return e.responseStatus === 'NO' || e.responseStatus === 'BAD';
}

export interface Fetched {
  rows: FetchedLike[];
  /** The server refused these. */
  refused: number[];
  /** Not asked for: the server refused very much. */
  unasked: number[];
  error?: unknown;
}

/** Like fetchHeaders, but a part that is refused is asked for in halves, so only the bad mail is left out. */
export async function fetchEach(client: ImapFlow, uids: number[], limit = REFUSED_IN_A_ROW, query?: FetchQueryObject): Promise<Fetched> {
  const out: Fetched = { rows: [], refused: [], unasked: [] };
  let inRow = 0;
  const get = async (part: number[]): Promise<void> => {
    if (inRow >= limit) {
      out.unasked.push(...part);
      return;
    }
    try {
      out.rows.push(...(await fetchHeaders(client, part, query)));
      inRow = 0;
      return;
    } catch (e) {
      if (!isRefusal(client, e)) throw e;
      out.error = e;
      inRow++;
    }
    if (part.length === 1) out.refused.push(part[0]!);
    else {
      const half = Math.ceil(part.length / 2);
      await get(part.slice(0, half));
      await get(part.slice(half));
    }
  };
  for (const part of chunk(uids, FETCH_BATCH)) await get(part);
  stillConnected(client);
  return out;
}

/**
 * The same for mail of which nothing came in the last time: at most three commands while that stays so. All of it,
 * then two single mails (others at each `turn`, for some may be bad). When one comes in, the rest is fetched too,
 * beginning with its neighbours: bad mails often stand together.
 */
export async function fetchWary(client: ImapFlow, uids: number[], turn: number): Promise<Fetched> {
  const out = await fetchEach(client, uids, 1);
  if (out.unasked.length === 0) return out;
  const add = (f: Fetched): void => {
    out.rows.push(...f.rows);
    out.refused.push(...f.refused);
    out.error = f.error ?? out.error;
  };
  let left = out.unasked;
  for (let i = 0; i < 2 && left.length > 0 && out.rows.length === 0; i++) {
    const at = Math.floor((((turn * 2 + i) * 0.618) % 1) * left.length); // (spread over the whole list)
    const uid = left[at]!;
    left = [...left.slice(at + 1), ...left.slice(0, at)];
    add(await fetchEach(client, [uid]));
  }
  out.unasked = [];
  if (out.rows.length > 0) {
    const rest = await fetchEach(client, left);
    add(rest);
    left = rest.unasked;
  }
  out.unasked = left;
  return out;
}

/** The tries of one kind of work in one folder. Make one for each run: however much fails in it, it is one try. */
export class Tries {
  private counted: Count | null = null;
  /** The server gave out some mail in this run. */
  private came = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly client: ImapFlow,
    private readonly folderId: number,
    private readonly kind: TryKind,
  ) {}

  private get note(): string {
    return `bad_mail:${this.kind}`;
  }

  private count(): Count {
    if (this.counted) return this.counted;
    const now = this.ctx.now();
    const c = readFolderNote<Count>(this.ctx.db, this.note, this.folderId);
    // (A time in the future: the clock was set back.)
    const goesOn = c && now >= c.last && now - c.last <= FORGET[this.kind];
    this.counted = goesOn ? { n: c.n + 1, first: c.first, last: now } : { n: 1, first: now, last: now };
    writeFolderNote(this.ctx.db, this.note, this.folderId, this.counted);
    return this.counted;
  }

  private enough(busy: boolean): boolean {
    const c = this.count();
    return c.n >= (busy ? MAX_BUSY_TRIES : MAX_TRIES) && c.last - c.first >= (MIN_TIME[this.kind] ?? 0);
  }

  /** Is it time to go on without the mail that causes this error? `all`: several mails were refused, and none came. */
  goOnAfter(error: unknown, all = false): boolean {
    if (!isRefusal(this.client, error)) return false;
    const e = error as Refusal;
    return this.enough(all || isTransientRefusal({ code: e.serverResponseCode, text: e.responseText }));
  }

  /** The same when there is no answer about a mail: it is not in the answer, or a search for it was refused. */
  goOnWithout(error: unknown): boolean {
    const e = error as Refusal;
    if (e.responseStatus || e.code === 'ETHROTTLE') return this.goOnAfter(e);
    return this.enough(isTransientRefusal(takeCommandFailure(this.client))); // (imapflow only tells that a search was refused)
  }

  /** It worked. */
  clear(): void {
    writeFolderNote(this.ctx.db, this.note, this.folderId, null);
  }

  /**
   * The mail that comes in. What does not is left to the check for missing mail. When nothing came in during this
   * run it throws, until there were enough tries.
   */
  async fetch(uids: number[]): Promise<FetchedLike[]> {
    const { rows, refused, unasked, error } = await fetchEach(this.client, uids);
    if (rows.length > 0) this.came = true;
    const missed = refused.length + unasked.length;
    if (missed > 0) {
      if (!this.came && !this.goOnAfter(error, missed > 1)) throw error;
      this.ctx.log.warn({ folderId: this.folderId, asked: uids.length, refused: missed }, 'the server refuses to give out some mail; asking for it later');
    }
    if (rows.length < uids.length) {
      const got = new Set(rows.map((m) => m.uid));
      wantMail(this.ctx, this.folderId, uids.filter((u) => !got.has(u)));
    }
    return rows;
  }
}
