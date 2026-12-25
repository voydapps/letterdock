// @vitest-environment jsdom
// Keys pressed with the focus in the mail text (its own frame): what goes on to the window.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { passFrameKeys } from '../../src/renderer/src/features/reading/frameKeys';
import { useGlobalShortcuts } from '../../src/renderer/src/features/shell/useGlobalShortcuts';
import { useUi } from '../../src/renderer/src/store/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let doc: Document;
const heard = vi.fn();
const listen = (e: KeyboardEvent) => heard(e.key);

/** A key in the mail text; true = the frame took it. */
function press(key: string, mods: KeyboardEventInit = {}): boolean {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
  act(() => void doc.body.dispatchEvent(ev));
  return ev.defaultPrevented;
}

beforeEach(() => {
  (window as unknown as { api: unknown }).api = { invoke: () => Promise.resolve(null), on: () => () => undefined };
  heard.mockClear();
  document.body.innerHTML = '<div id="pane-reading"><iframe></iframe></div><div id="root"></div>';
  doc = document.querySelector('iframe')!.contentDocument!;
  root = createRoot(document.getElementById('root')!);
  const App = () => {
    useGlobalShortcuts();
    return null;
  };
  act(() => root.render(createElement(App)));
  window.addEventListener('keydown', listen);
  useUi.getState().set({ cheatsheetOpen: false, commandBoxOpen: false });
});
afterEach(() => {
  act(() => root.unmount());
  window.removeEventListener('keydown', listen);
  delete document.documentElement.dataset['window'];
});

describe('main window', () => {
  it.each([
    ['F1', {}],
    ['/', { ctrlKey: true }],
  ])('%s in the mail text opens the list of shortcuts, once', (key, mods) => {
    passFrameKeys(doc);
    expect(press(key, mods)).toBe(true);
    expect(useUi.getState().cheatsheetOpen).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('nothing else is passed on, as before', () => {
    passFrameKeys(doc);
    for (const [key, mods] of [['k', { ctrlKey: true }], ['Delete', {}], ['Escape', {}], ['/', {}], ['F1', { ctrlKey: true }], ['x', {}]] as const) expect(press(key, mods), key).toBe(false);
    expect(heard).not.toHaveBeenCalled();
    expect(useUi.getState().cheatsheetOpen).toBe(false);
  });

  it('with a dialog open nothing opens on top', () => {
    passFrameKeys(doc);
    document.body.insertAdjacentHTML('beforeend', '<div class="modal"></div>');
    press('F1');
    expect(useUi.getState().cheatsheetOpen).toBe(false);
  });
});

describe('message window', () => {
  it('passes its own keys on, and not the list, which it does not have', () => {
    act(() => root.render(null)); // (it has its own keys, not those of the main window)
    document.documentElement.dataset['window'] = 'message';
    passFrameKeys(doc);
    expect(press('p', { ctrlKey: true })).toBe(true);
    expect(press('Escape')).toBe(true);
    expect(press('F1')).toBe(false);
    expect(heard.mock.calls.flat()).toEqual(['p', 'Escape']);
  });
});

it('a mail cannot press a key itself: its frame runs no scripts', () => {
  const src = readFileSync('src/renderer/src/features/reading/HtmlFrame.tsx', 'utf8');
  expect(src.match(/sandbox="([^"]*)"/g)).toEqual(['sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"']);
  expect(src).toContain('passFrameKeys(doc);');
});
