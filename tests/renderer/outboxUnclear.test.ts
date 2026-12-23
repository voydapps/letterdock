// @vitest-environment jsdom
// What the user sees of a message that may have been sent, of a damaged one, and while Letterdock closes.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { statusOf } from '../../src/renderer/src/features/outbox/OutboxPane';
import { showClosing } from '../../src/renderer/src/lib/hooks';
import { rightItems } from '../../src/renderer/src/lib/statusBar';
import { handleOutboxEvent } from '../../src/renderer/src/store/outbox';
import { useToasts } from '../../src/renderer/src/store/toasts';
import type { OutboxItem } from '../../src/shared/ipc';

const item = (over: Partial<OutboxItem> = {}): OutboxItem => ({
  id: 1,
  accountId: 'a',
  subject: 'Hi',
  state: 'failed',
  lastError: 'The connection to the mail server was lost before it confirmed the message.',
  sendAt: 0,
  attempts: 0,
  ...over,
});

beforeEach(() => {
  useToasts.setState({ items: [] });
  vi.stubGlobal('api', { invoke: async () => ({ ok: true, value: [] }), on: () => () => undefined });
});

describe('while Letterdock closes', () => {
  it('one notice that follows what happens, and goes when the user keeps the app open', () => {
    const texts = () => useToasts.getState().items.map((t) => t.message);
    showClosing(2, false);
    expect(texts()).toEqual(['Sending 2 messages. Letterdock closes right after that.']);
    showClosing(0, true);
    expect(texts()).toEqual(['Letterdock is closing...']);
    showClosing(0, false);
    expect(texts()).toEqual([]);
  });
});

describe('a message that may have been sent', () => {
  it('never says "Couldn\'t send"', () => {
    const s = statusOf(item({ maybeSent: true }), 0);
    expect(s).toEqual({
      text: 'This message may have been sent. The connection to the mail server was lost before it confirmed the message. Check with the receiver before you send it again.',
      tone: 'bad',
    });
    expect(statusOf(item(), 0).text).toMatch(/^Couldn't send/);
    expect(statusOf(item({ damaged: true, lastError: 'This message is damaged.' }), 0).text).toBe('This message is damaged.');
  });

  it('the status bar says it too, unless another message really failed', () => {
    const text = (l: OutboxItem[]) => rightItems(null, l, 0).find((i) => i.id === 'outbox')!.text;
    expect(text([item({ maybeSent: true })])).toBe('1 message may have been sent');
    expect(text([item({ maybeSent: true }), item({ id: 2, maybeSent: true })])).toBe('2 messages may have been sent');
    expect(text([item({ maybeSent: true }), item({ id: 2 })])).toBe('2 messages need your attention');
    expect(text([item({ id: 2 })])).toBe("1 message couldn't be sent");
  });

  it('the toast opens the Outbox', () => {
    handleOutboxEvent({ type: 'send:result', outboxId: 1, ok: false, maybeSent: true });
    const [t] = useToasts.getState().items;
    expect(t).toMatchObject({ tone: 'danger', actionLabel: 'Open Outbox' });
    expect(t!.message).toMatch(/may have been sent/);
  });
});
