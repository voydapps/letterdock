// Which copies of a draft on the server are ours?
//
// Every save of a draft puts a new copy on the server, under the same Message-ID, and deletes the older ones.
// Another PC does the same with the same draft. So a copy with our Message-ID that we do not know can hold
// newer text that was written there: it is never deleted. Known are the copies that were uploaded or opened
// here by their UID, and our uploads also by a random word in their header (the answer to an upload can get
// lost, and the server can number the folder again). Size and date prove nothing: two texts of the same length
// can be saved in the same second. When a server drops the header, our own copy looks foreign: that leaves a
// draft too many, and loses no text. The words of the list are explained in migration 024.
import { randomUUID } from 'node:crypto';
import type { ImapFlow } from 'imapflow';
import { COPY_HEADER, parseCopyWord, toDateMs, type FetchedLike } from '../imap/parse';
import { fetchHeaders } from '../imap/syncFolder';
import { chunk, FETCH_BATCH } from '../imap/syncDiff';

export const uidWord = (uidvalidity: number, uid: number): string => `u:${uidvalidity}:${uid}`;
export const markWord = (mark: string): string => `m:${mark}`;

/** A draft for the Drafts folder on the server, with a word of its own in the header. (Sent mail has none.) */
export function markUpload(raw: Buffer): { raw: Buffer; mark: string } {
  const mark = randomUUID();
  return { raw: Buffer.concat([Buffer.from(`${COPY_HEADER}: ${mark}\r\n`), raw]), mark };
}

/** The newest copy without a word that has the date of `raw`. */
export function lastWithDate(raw: Buffer, copies: SortedCopies): number | undefined {
  const date = Date.parse(/^Date: (.+)$/im.exec(raw.subarray(0, 4096).toString('latin1'))?.[1] ?? '');
  const same = copies.others.filter((m) => !copies.marks.has(m.uid) && toDateMs(m.envelope?.date) === date);
  return same.length > 0 ? Math.max(...same.map((m) => m.uid)) : undefined;
}

export interface SortedCopies {
  ours: number[];
  /** Not ours: another PC wrote them. */
  others: FetchedLike[];
  /** The word in the header of each copy that had to be looked at. */
  marks: Map<number, string>;
}

/** Sort copies with our Message-ID, in the open Drafts folder. Throws when the server gives no answer. */
export async function sortCopies(
  client: ImapFlow,
  uidvalidity: number,
  uids: number[],
  known: ReadonlySet<string>,
): Promise<SortedCopies> {
  const out: SortedCopies = { ours: uids.filter((u) => known.has(uidWord(uidvalidity, u))), others: [], marks: new Map() };
  for (const part of chunk(uids.filter((u) => !out.ours.includes(u)), FETCH_BATCH)) {
    // (A copy that is not in the answer is gone, or cannot be read: it is left alone.)
    for (const m of await fetchHeaders(client, part)) {
      if (!part.includes(m.uid)) continue;
      const mark = parseCopyWord(m.headers);
      if (mark) out.marks.set(m.uid, mark);
      if (mark && known.has(markWord(mark))) out.ours.push(m.uid);
      else out.others.push(m);
    }
  }
  return out;
}
