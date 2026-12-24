// @vitest-environment jsdom
// After a start: Letterdock was closed in the middle of a "Select all" that moves or deletes.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import type { AppEvent, SelectionCut } from '../../src/shared/ipc';
import { useAppEvents } from '../../src/renderer/src/lib/hooks';
import { cutOffText } from '../../src/renderer/src/lib/queueFailures';
import { useToasts } from '../../src/renderer/src/store/toasts';

const text = (action: SelectionCut['action'], moved: number, gone: number, stayed: number) =>
  cutOffText({ action, moved, gone, stayed });

it('the words', () => {
  expect(text('delete', 1240, 0, 1858)).toBe(
    'Letterdock was closed while it moved messages: 1,240 are in Trash, 1,858 stayed. Select the rest again to finish.',
  );
  expect(text('delete', 1, 20, 3)).toBe(
    'Letterdock was closed while it moved messages: 1 is in Trash, 20 were deleted for good, 3 stayed. Select the rest again to finish.',
  );
  expect(text('deletePermanent', 0, 1, 3)).toBe(
    'Letterdock was closed while it deleted messages: 1 was deleted for good, 3 stayed. Select the rest again to finish.',
  );
  expect(text('spam', 7, 0, 3)).toBe(
    'Letterdock was closed while it moved messages: 7 are in Spam, 3 stayed. Select the rest again to finish.',
  );
  expect(text('archive', 200, 0, 300)).toBe(
    'Letterdock was closed while it moved messages: 200 were moved, 300 stayed. Select the rest again to finish.',
  );
});

it('is said after the start, and when the engine started again, until the user closes it', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let cut: SelectionCut | null = null;
  let ready = false;
  let event: (e: AppEvent) => void = () => undefined;
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string) => {
      if (channel !== 'selection.cutOff' || !ready) {
        return Promise.reject({ code: 'INTERNAL', message: 'no' });
      }
      const was = cut;
      cut = null;
      return Promise.resolve(was);
    },
    on: (fn: (e: AppEvent) => void) => {
      event = fn;
      return () => undefined;
    },
  };
  const Shell = () => {
    useAppEvents();
    return null;
  };
  const root = createRoot(document.createElement('div'));
  const lines = () =>
    useToasts
      .getState()
      .items.filter((t) => t.message.includes(' stayed.'))
      .map((t) => [t.message, t.duration]);
  const restarted = () =>
    act(async () => {
      event({ type: 'engine:restarted' });
      await new Promise((r) => setTimeout(r, 20));
    });

  // The engine needs long to start: it cannot answer yet.
  cut = { action: 'delete', moved: 5, gone: 0, stayed: 6 };
  await act(async () => root.render(createElement(Shell)));
  expect(lines()).toEqual([]);
  ready = true;
  await restarted();
  const closed = 'Letterdock was closed while it moved messages: 5 are in Trash, 6 stayed. Select the rest again to finish.';
  expect(lines()).toEqual([[closed, 0]]);
  await restarted();
  expect(lines()).toHaveLength(1);
  // Now only the engine stopped; the app was open all the time.
  cut = { action: 'delete', moved: 7, gone: 0, stayed: 8 };
  await restarted();
  expect(lines()[1]).toEqual([
    'The mail engine stopped while it moved messages: 7 are in Trash, 8 stayed. Select the rest again to finish.',
    0,
  ]);
  await act(async () => root.unmount());
});
