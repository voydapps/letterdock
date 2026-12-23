// Is the row behind a remembered id still the same mail? (See shared/messageKey.ts for why it may not be.)
import { messageKey } from '../../shared/messageKey';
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

/** The rows of remembered messages that are still the same mail (undo of snooze, pin and mute). */
export function stillSame(ctx: EngineContext, items: readonly { id: number; key: string }[]): MessageRow[] {
  const out: MessageRow[] = [];
  for (const i of items) {
    const row = ctx.messages.row(i.id);
    if (row && rowKey(row) === i.key) out.push(row);
  }
  return out;
}
