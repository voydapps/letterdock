// Which copies of a draft on the server are ours?
//
// Every save of a draft puts a new copy on the server, under the same Message-ID, and deletes the older ones.
// Another PC does the same with the same draft. So a copy with our Message-ID that we do not know can hold
// newer text that was written there: it is never deleted. Known are the copies that were uploaded or opened
// here, by UID, or by size and date when the UID is not known (the answer to an upload got lost, or the
// server numbered the folder again). The words are explained in migration 024.
import type { ImapFlow } from 'imapflow';
import { fetchedToHeader } from '../imap/parse';
import { fetchHeaders } from '../imap/syncFolder';
import { chunk, FETCH_BATCH } from '../imap/syncDiff';
import type { FetchedLike } from '../imap/parse';

export const uidWord = (uidvalidity: number | null, uid: number): string => `u:${uidvalidity ?? '?'}:${uid}`;
export const markWord = (mark: string): string => `m:${mark}`;

/** Size and date (whole seconds) of a copy. Every save has its own date. Size null: the server does not tell it exactly. */
export const markOf = (size: number | null, dateMs: number): string => `${size ?? '?'}|${Math.floor(dateMs / 1000)}`;

/** The mark a message will have on the server. */
export function uploadMark(raw: Buffer, exactSizes: boolean): string {
  const head = raw.subarray(0, 4096).toString('latin1');
  return markOf(exactSizes ? raw.length : null, Date.parse(/^Date: (.+)$/im.exec(head)?.[1] ?? ''));
}

export interface SortedCopies {
  ours: number[];
  /** Not ours: another PC wrote them. */
  others: FetchedLike[];
  /** The mark of each copy that had to be looked at. */
  marks: Map<number, string>;
}

/** Sort copies with our Message-ID, in the open Drafts folder. Throws when the server gives no answer. */
export async function sortCopies(
  client: ImapFlow,
  uidvalidity: number,
  uids: number[],
  known: ReadonlySet<string>,
  exactSizes: boolean,
): Promise<SortedCopies> {
  const out: SortedCopies = { ours: uids.filter((u) => known.has(uidWord(uidvalidity, u))), others: [], marks: new Map() };
  for (const part of chunk(uids.filter((u) => !out.ours.includes(u)), FETCH_BATCH)) {
    // (A copy that is not in the answer is gone, or cannot be read: it is left alone.)
    for (const m of await fetchHeaders(client, part)) {
      if (!part.includes(m.uid)) continue;
      const h = fetchedToHeader('', 0, m);
      const mark = markOf(exactSizes ? h.size : null, h.dateMs);
      out.marks.set(m.uid, mark);
      if (known.has(markWord(mark))) out.ours.push(m.uid);
      else out.others.push(m);
    }
  }
  return out;
}
