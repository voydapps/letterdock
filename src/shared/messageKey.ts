// A short fingerprint of one message. SQLite gives the id of a deleted row to the next new row, so an id
// that was remembered for a while (a notification in the Action Center, an undo, a waiting change) can
// belong to another mail by now. Whoever remembers an id remembers this too and compares it before acting.
//
// It is made of the Message-ID; for mail without one, of date, sender and subject. It stays the same
// when the message moves to another folder. It is no security feature: it only tells mails apart.

export interface MessageIdentity {
  accountId: string;
  messageId: string | null;
  dateMs: number;
  from: string | null;
  subject: string;
}

/** cyrb53 (public domain): 53 bits, fast, no dependency, the same in every process. */
function hash53(s: string, seed: number): string {
  let a = 0xdeadbeef ^ seed;
  let b = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export function messageKey(m: MessageIdentity): string {
  const text = m.messageId
    ? `id\n${m.accountId}\n${m.messageId}`
    : `no\n${m.accountId}\n${m.dateMs}\n${(m.from ?? '').toLowerCase()}\n${m.subject}`;
  return `${hash53(text, 1)}-${hash53(text, 2)}`;
}
