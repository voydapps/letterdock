// @vitest-environment jsdom
// History, for a clean-up of one single message: "0 of 1 restored" is not how people say it.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppEvent } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let listeners: ((e: AppEvent) => void)[] = [];

async function show(entry: object, answer: object = {}) {
  listeners = [];
  const e = {
    id: 1,
    ts: Date.now(),
    kind: 'manual',
    senders: 1,
    address: 'a@x',
    name: 'A',
    count: 1,
    restored: 0,
    gone: 0,
    undone: false,
    ...entry,
  };
  (window as unknown as { api: unknown }).api = {
    invoke: async (channel: string) =>
      channel === 'cleanupLog.undo' ? answer : { items: [e], nextCursor: null },
    on: (_: unknown, cb?: (e: AppEvent) => void) => {
      listeners.push(cb ?? (_ as (e: AppEvent) => void));
      return () => undefined;
    },
  };
  const { HistoryTab } = await import('../../src/renderer/src/features/senders/HistoryTab');
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root!.render(createElement(HistoryTab)));
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
});

describe('History with one message', () => {
  it.each([
    [{ gone: 1, undone: true }, 'Not restored'],
    [{ restored: 1, undone: true }, 'Restored'],
    [{ count: 2, gone: 1, restored: 1, undone: true }, '1 of 2 restored'],
  ])('the hint of an entry that is over (%o)', async (entry, words) => {
    const host = await show(entry);
    expect(host.querySelector('.snd-hint')!.textContent).toBe(words);
  });

  it.each([
    [{ restored: 0, unsure: 1, still: 1 }, 'The message was not restored. It is still in Trash.'],
    [
      { restored: 0, unsure: 1, maybe: 1 },
      'The message was not restored. It may still be in Trash. Please look there.',
    ],
  ])('what Undo says (%o)', async (r, words) => {
    const host = await show({}, { asked: 1, gone: 0, later: 0, ...r });
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label^="Undo"]')!.click(),
    );
    expect(host.querySelector('.snd-said')!.textContent).toBe(words);
  });

  it('the server refuses it after Undo said "restored"', async () => {
    const host = await show({}, { asked: 1, restored: 1, gone: 0, later: 0, unsure: 0 });
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label^="Undo"]')!.click(),
    );
    expect(host.querySelector('.snd-said')!.textContent).toBe('1 message restored.');
    await act(async () =>
      listeners.forEach((l) =>
        l({
          type: 'undo:changed',
          notBack: 0,
          refused: [{ undoToken: 'cleanup:1', count: 1, maybe: 0 }],
        }),
      ),
    );
    expect(host.querySelector('.snd-said')!.textContent).toBe(
      'The message was not restored. It is still in Trash.',
    );
  });
});
