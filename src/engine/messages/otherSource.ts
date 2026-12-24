// Is the text that came from the server really the text of this mail? (Its number can be the one of another mail.)
import type { MessageRow } from '../db/repos/messageRepo';
import { headerPart } from './unsubscribeService';

const DAY_MS = 86_400_000;

/**
 * Is this the source of another mail than the one of the row? Only what is certain counts: the Message-ID (a mail can
 * have it twice, and servers write it a little differently), and when one of the two has none, two of date, sender and size.
 */
export function isOtherSource(row: MessageRow, source: Uint8Array): boolean {
  const head = Buffer.from(headerPart(source)).toString('latin1');
  const values = (name: string): string[] =>
    [...head.matchAll(new RegExp(`^${name}[ \\t]*:(.*(?:\\r?\\n[ \\t].*)*)`, 'gim'))].map((m) => m[1]!.replace(/\r?\n/g, ' ').trim());
  const bare = (id: string): string => id.replace(/[\s<>]/g, '').toLowerCase();
  const ids = values('message-id').map(bare).filter(Boolean);
  const own = bare(row.message_id ?? '');
  if (own && ids.length > 0) return !ids.some((id) => id.includes(own) || own.includes(id));
  const date = Date.parse(values('date')[0] ?? '');
  const from = values('from')[0]?.toLowerCase();
  const differ = [
    // (A date in the future is not taken over: fetchedToHeader.)
    !Number.isNaN(date) && date <= row.internal_ms + DAY_MS && Math.abs(date - row.date_ms) >= 1000,
    from !== undefined && !!row.from_addr && !from.includes(row.from_addr.toLowerCase()),
    row.size !== null && row.size !== source.length,
  ];
  return differ.filter(Boolean).length > 1;
}
