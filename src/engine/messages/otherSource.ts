// Is the text that came from the server really the text of this mail? (Its number can be the one of another mail.)
import type { MessageRow } from '../db/repos/messageRepo';
import { headerPart } from './unsubscribeService';

const DAY_MS = 86_400_000;

/**
 * Is this the source of another mail than the one of the row? Only what is certain counts: the Message-ID (a mail can
 * have it twice, and servers write it a little differently), and when one of the two has none, two of date, sender, size
 * and subject.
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
  const subject = plainSubject(values('subject')[0] ?? '');
  const differ = [
    // (A date in the future is not taken over: fetchedToHeader.)
    !Number.isNaN(date) && date <= row.internal_ms + DAY_MS && Math.abs(date - row.date_ms) >= 1000,
    from !== undefined && !!row.from_addr && !from.includes(row.from_addr.toLowerCase()),
    row.size !== null && row.size !== source.length,
    subject !== null && !row.subject.includes('\ufffd') && letters(subject) !== letters(row.subject),
  ];
  return differ.filter(Boolean).length > 1;
}

const letters = (s: string): string => s.replace(/\s+/g, '').normalize('NFC');

/** A Subject header (read as latin1) as text. Null: it cannot be read for certain, so it says nothing. */
function plainSubject(header: string): string | null {
  const decode = (charset: string, bytes: Buffer): string => new TextDecoder(charset, { fatal: true }).decode(bytes);
  // A letter can be cut in two between two of these: put parts of the same kind together first.
  const words = /=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bq])\?([^?\s]*)\?=(?:\s+(?==\?))?/gi;
  try {
    const parts: { charset: string; bytes: Buffer }[] = [];
    const add = (charset: string, bytes: Buffer) => {
      const last = parts.at(-1);
      if (last?.charset === charset) last.bytes = Buffer.concat([last.bytes, bytes]);
      else if (bytes.length > 0) parts.push({ charset, bytes });
    };
    let end = 0;
    for (const m of header.matchAll(words)) {
      add('utf-8', Buffer.from(header.slice(end, m.index), 'latin1'));
      const [, charset, kind, text] = m as unknown as [string, string, string, string];
      const q = text.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_a, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      add(charset.toLowerCase(), /b/i.test(kind) ? Buffer.from(text, 'base64') : Buffer.from(q, 'latin1'));
      end = m.index + m[0].length;
    }
    add('utf-8', Buffer.from(header.slice(end), 'latin1'));
    return parts.map((p) => decode(p.charset, p.bytes)).join('');
  } catch {
    return null; // an unknown or a wrong character set
  }
}
