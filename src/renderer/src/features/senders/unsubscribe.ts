// Unsubscribe from senders: one request or email per account (DESIGN-SPEC 0.8 C1, C2).
import type { SenderUnsubscribe, UnsubscribeMethodKind } from '../../../../shared/ipc';
import { call } from '../../lib/api';
import { useApp } from '../../store/app';

/** The method that needs no web page: only when the sender check said the mail is really from them. */
export function directMethod(u: SenderUnsubscribe): UnsubscribeMethodKind | null {
  if (!u.info.available || u.info.auth !== 'verified') return null;
  return u.info.methods.find((m) => m.kind !== 'page')?.kind ?? null;
}

export const accountName = (id: string) =>
  useApp.getState().accounts.find((a) => a.id === id)?.displayName ?? 'Account';

export interface UnsubscribeOutcome {
  ok: string[];
  failed: string[];
}

/** Run it in each account of this list. The names are account names. */
export async function unsubscribeAll(list: SenderUnsubscribe[]): Promise<UnsubscribeOutcome> {
  const out: UnsubscribeOutcome = { ok: [], failed: [] };
  for (const u of list) {
    const method = directMethod(u);
    if (!method) continue;
    let ok: boolean;
    try {
      ok = (await call('unsubscribe.run', { messageId: u.messageId, method })).ok;
    } catch {
      ok = false;
    }
    (ok ? out.ok : out.failed).push(accountName(u.accountId));
  }
  return out;
}

/** "Unsubscribed." / "Unsubscribed: Personal. Couldn't unsubscribe: Work." */
export function outcomeWords(o: UnsubscribeOutcome): string {
  if (o.failed.length === 0) return 'Unsubscribed.';
  if (o.ok.length === 0) return "Couldn't unsubscribe.";
  return `Unsubscribed: ${o.ok.join(', ')}. Couldn't unsubscribe: ${o.failed.join(', ')}.`;
}

/** Ask the web page of the sender to open in the browser. */
export async function openPage(u: SenderUnsubscribe): Promise<boolean> {
  try {
    return (await call('unsubscribe.run', { messageId: u.messageId, method: 'page' })).ok;
  } catch {
    return false;
  }
}
