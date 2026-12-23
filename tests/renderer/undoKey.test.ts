// @vitest-environment jsdom
// Ctrl+Z also works where there is no message list: the Senders page and its History.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Ctrl+Z', () => {
  it('takes back the last step on the Senders page, and leaves text fields alone', async () => {
    vi.resetModules();
    const tokens: string[] = [];
    (window as unknown as { api: unknown }).api = {
      invoke: async (c: string, r: { undoToken?: string }) => {
        if (c !== 'messages.undo') return [];
        tokens.push(r.undoToken!);
        return { restored: [1] };
      },
      on: () => () => undefined,
    };
    const { useUi } = await import('../../src/renderer/src/store/ui');
    const { useUndo } = await import('../../src/renderer/src/store/undo');
    const { useGlobalShortcuts } = await import('../../src/renderer/src/features/shell/useGlobalShortcuts');
    useUi.setState({ view: { kind: 'senders' }, page: 'mail' });
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const Keys = () => {
      useGlobalShortcuts();
      return null;
    };
    await act(async () => root.render(createElement(Keys)));
    await act(async () => useUndo.getState().push({ tokens: ['cleanup:7'], count: 1, kind: 'delete' }));
    const field = document.body.appendChild(document.createElement('input'));
    const button = document.body.appendChild(document.createElement('button'));
    const press = (el: Element) =>
      act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })));
    await press(field);
    expect(tokens).toEqual([]);
    await press(button);
    expect(tokens).toEqual(['cleanup:7']);
    await act(async () => root.unmount());
  });
});
