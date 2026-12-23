// @vitest-environment jsdom
// History shows the time of day as the mail list does: in the format of the PC, not a fixed one.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { listDate } from '../../src/renderer/src/lib/format';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('History times', () => {
  it('writes today like the mail list does', async () => {
    const ts = new Date().setHours(15, 5, 0, 0);
    const entry = { id: 1, ts, kind: 'manual', senders: 1, address: 'a@x', name: 'A', count: 2, restored: 0, gone: 0, undone: false };
    (window as unknown as { api: unknown }).api = {
      invoke: async () => ({ items: [entry], nextCursor: null }),
      on: () => () => undefined,
    };
    const { HistoryTab } = await import('../../src/renderer/src/features/senders/HistoryTab');
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(HistoryTab)));
    expect(host.querySelector('.snd-when')!.textContent).toBe(`Today ${listDate(ts)}`);
    await act(async () => root.unmount());
  });
});
