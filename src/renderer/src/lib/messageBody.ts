import type { MessageBody, MessageId } from '../../../shared/ipc';
import { call } from './api';

/**
 * Loads a message to show it. When only its text is on this PC (`filesUnknown`), it is shown again as soon as the engine
 * has its files. `auto`: it does not count as opened. Returns the function that ends it.
 */
export function loadBody(messageId: MessageId, auto: boolean, show: (body: MessageBody) => void, failed: (e: unknown) => void): () => void {
  let alive = true;
  let waiting = false;
  let changed = false; // (the event can come before the answer)
  const again = () => {
    changed = false;
    call('messages.get', { messageId, auto: true }).then(take, () => undefined);
  };
  const take = (body: MessageBody) => {
    if (!alive) return;
    show(body);
    waiting = !!body.filesUnknown;
    if (waiting && changed) again();
  };
  const off = window.api.on((e) => {
    if (e.type !== 'messages:changed' || !e.updated.includes(messageId)) return;
    if (waiting) again();
    else changed = true;
  });
  call('messages.get', { messageId, ...(auto ? { auto: true } : {}) }).then(take, (e: unknown) => alive && failed(e));
  return () => {
    alive = false;
    off();
  };
}
