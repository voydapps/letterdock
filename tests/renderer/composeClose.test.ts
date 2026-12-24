// @vitest-environment jsdom
// Closing the compose window never loses text: a save that fails or does not answer keeps the window
// open and asks, a slow save still closes it.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));
import { OPEN_CHANNELS } from '../../src/main/ipcRouter';
import { DEFAULT_SETTINGS } from '../../src/main/settings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const account = { id: 'a1', email: 'me@example.com', displayName: 'Me', enabled: true, badge: 'M' };
const draft = {
  draftId: 'd1',
  accountId: 'a1',
  to: [{ address: 'you@example.com' }],
  cc: [],
  bcc: [],
  subject: 'Hello',
  html: '<div>body</div>',
  attachments: [],
};

let save: () => Promise<{ savedAt: number }>;
let calls: string[];
let close: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLElement;

beforeEach(async () => {
  vi.resetModules();
  calls = [];
  save = () => Promise.resolve({ savedAt: 1 });
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string) => {
      calls.push(channel);
      if (channel === 'compose.saveDraft') return save();
      if (channel === 'accounts.list') return Promise.resolve([account]);
      if (channel === 'accounts.statuses') return Promise.resolve([]);
      if (channel === 'settings.get') return Promise.resolve(DEFAULT_SETTINGS);
      if (channel === 'compose.prepare') return Promise.resolve(draft);
      if (channel === 'scheduled.count') return Promise.resolve({ total: 0 });
      return Promise.resolve(undefined);
    },
    on: () => () => undefined,
  };
  window.matchMedia = (() => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  document.execCommand = (() => true) as typeof document.execCommand;
  document.queryCommandState = (() => false) as typeof document.queryCommandState;
  close = vi.fn();
  window.close = close as unknown as () => void;
  const { ComposeApp } = await import('../../src/renderer/src/features/compose/ComposeApp');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root.render(createElement(ComposeApp, { request: { mode: 'new', draftId: 'd1' } })),
  );
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function typeSubject(text: string) {
  const input = host.querySelector<HTMLInputElement>('#subject')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const tick = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const escape = () =>
  act(
    async () =>
      void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })),
  );
const unload = () => {
  const e = new Event('beforeunload', { cancelable: true });
  act(() => void window.dispatchEvent(e));
  return e.defaultPrevented;
};
const dialog = () => document.querySelector('[role="dialog"]');
const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => b.textContent === label,
  ) as HTMLButtonElement;
const saves = () => calls.filter((c) => c === 'compose.saveDraft').length;

describe('closing the compose window', () => {
  it('keeps the window open when the save fails, shows the reason, and closes only when asked to', async () => {
    save = () =>
      Promise.reject({ code: 'DB_ERROR', message: 'The disk is full.', retryable: false });
    typeSubject('Changed');
    await escape();
    await tick();
    expect(close).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('This draft could not be saved.');
    expect(dialog()!.textContent).toContain('The disk is full.');
    expect(document.activeElement?.textContent).toBe('Try again');
    act(() => button('Close without saving').click());
    expect(close).toHaveBeenCalledTimes(1);
    // The older stored copy stays.
    expect(calls).not.toContain('compose.discard');
    expect(unload()).toBe(false);
  });

  it('Try again closes once the save works', async () => {
    save = () => Promise.reject(new Error('boom'));
    typeSubject('Changed');
    await escape();
    await tick();
    save = () => Promise.resolve({ savedAt: 2 });
    await act(async () => button('Try again').click());
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a slow but working save closes the window, and a second Esc starts no second write', async () => {
    let done!: (v: { savedAt: number }) => void;
    save = () => new Promise((r) => (done = r));
    typeSubject('Changed');
    await escape();
    await tick(5000);
    await escape();
    expect(unload()).toBe(true);
    expect(saves()).toBe(1);
    await act(async () => done({ savedAt: 3 }));
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('asks when there is no answer, and closes if the save arrives while still asking', async () => {
    let done!: (v: { savedAt: number }) => void;
    save = () => new Promise((r) => (done = r));
    typeSubject('Changed');
    await escape();
    await tick(10_000);
    expect(dialog()!.textContent).toContain('taking too long');
    expect(close).not.toHaveBeenCalled();
    await act(async () => done({ savedAt: 4 }));
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('Try again after no answer waits for the same write, so an older one can never land last', async () => {
    let done!: (v: { savedAt: number }) => void;
    save = () => new Promise((r) => (done = r));
    typeSubject('Changed');
    await escape();
    await tick(10_000);
    await act(async () => button('Try again').click());
    expect(dialog()).toBeNull();
    await tick(10_000);
    expect(dialog()!.textContent).toContain('taking too long');
    expect(saves()).toBe(1);
    await act(async () => button('Try again').click());
    await act(async () => done({ savedAt: 6 }));
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('Keep editing keeps the window, also when the slow save ends later', async () => {
    let done!: (v: { savedAt: number }) => void;
    save = () => new Promise((r) => (done = r));
    typeSubject('Changed');
    await escape();
    await tick(10_000);
    act(() => button('Keep editing').click());
    expect(dialog()).toBeNull();
    await act(async () => done({ savedAt: 5 }));
    await tick();
    expect(close).not.toHaveBeenCalled();
  });

  it('the X button (beforeunload) is held back while unsaved, then the window closes itself', async () => {
    typeSubject('Changed');
    expect(unload()).toBe(true);
    await tick();
    expect(saves()).toBe(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(unload()).toBe(false);
  });

  it('nothing changed: the X button closes at once', () => {
    expect(unload()).toBe(false);
    expect(saves()).toBe(0);
  });
});

it('the main process knows every request that the window makes before it has its draft', () => {
  // (When one fails, the window shows the error and must not keep the draft from opening again: see openDrafts.ts.)
  const first = calls.slice(0, calls.indexOf('compose.prepare') + 1);
  expect(new Set(first)).toEqual(OPEN_CHANNELS);
});
