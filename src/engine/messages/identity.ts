// Is the row behind a remembered id still the same mail? (See shared/messageKey.ts for why it may not be.)
import { messageKey } from '../../shared/messageKey';
import type { MailId } from '../imap/moveMails';
import type { EngineContext } from '../context';
import type { MessageRow } from '../db/repos/messageRepo';

export function rowKey(r: Pick<MessageRow, 'account_id' | 'message_id' | 'date_ms' | 'from_addr' | 'subject'>): string {
  return messageKey({
    accountId: r.account_id,
    messageId: r.message_id,
    dateMs: r.date_ms,
    from: r.from_addr,
    subject: r.subject,
  });
}

/**
 * What is remembered of a mail while its row can go away. The Message-ID alone does not tell it from the copy that came
 * through a mailing list. What an older version did not remember is missing.
 */
export interface Remembered {
  /** Message-ID header. */
  mid: string | null;
  /** Fingerprint (shared/messageKey.ts). */
  key?: string;
  date?: number;
  size?: number | null;
}

export function remember(r: MessageRow): Required<Remembered> {
  return { mid: r.message_id, key: rowKey(r), date: r.date_ms, size: r.size };
}

/** What tells this mail from another one on the server. */
export function mailId(row: MessageRow): Required<MailId> {
  return { accountId: row.account_id, ...remember(row), subject: row.subject };
}

/** Can the two be the same mail? Only a difference that is known for certain says no. */
export function sameMail(a: Remembered, b: Remembered): boolean {
  if (a.key !== undefined && b.key !== undefined ? a.key !== b.key : a.mid !== b.mid) return false;
  if (a.date !== undefined && b.date !== undefined && a.date !== b.date) return false;
  return a.size == null || b.size == null || a.size === b.size;
}

/**
 * The same mail in several folders of a Gmail account: Message-ID, date and size are equal. The Message-ID alone is
 * not enough: a copy from a mailing list and a direct copy have the same one, and they are two messages.
 */
export function copyKey(r: { account_id: string; message_id: string; date_ms: number; size: number | null }): string {
  return `${r.account_id}\n${r.message_id}\n${r.date_ms}\n${r.size ?? ''}`;
}

/** The rows of remembered messages that are still the same mail (undo of snooze, pin and mute). */
export function stillSame(ctx: EngineContext, items: readonly { id: number; key: string }[]): MessageRow[] {
  const out: MessageRow[] = [];
  for (const i of items) {
    const row = ctx.messages.row(i.id);
    if (row && rowKey(row) === i.key) out.push(row);
  }
  return out;
}
