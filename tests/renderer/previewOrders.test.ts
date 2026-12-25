// @vitest-environment jsdom
// The bar of the preview (app page) and the view with the file (main) must come and go together, in every order of clicks,
// keys, crashes and reloads, however late each side hears from the other (DESIGN-SPEC 3.17). Both sides are the real
// ones, with the real check of the calls between them; only Electron and the engine are not. What one side says waits in
// a queue, and chance decides what happens next.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ViewEvents } from '../../src/main/preview/manager';
import type * as Host from '../../src/renderer/src/features/preview/PreviewHost';
import type * as Atts from '../../src/renderer/src/features/reading/Attachments';
import type * as File from '../../src/renderer/src/features/reading/fileMode';
import type * as Store from '../../src/renderer/src/store/preview';
import { AppException } from '../../src/shared/errors';
import type { AppEvent } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The views on the screen now. */
const views: ViewEvents[] = [];
let windowGone = () => {};
const win = {
  id: 1, isDestroyed: () => false, isFocused: () => true, isMinimized: () => false, getContentSize: () => [1000, 700],
  isFullScreen: () => false, setFullScreen: () => {}, isFullScreenable: () => true, setFullScreenable: () => {},
  webContents: { send: (_c: string, e: AppEvent) => void toPage.push(() => listener?.(e)), getZoomFactor: () => 1, focus: () => {} },
};
vi.mock('electron', () => ({
  app: {}, clipboard: {}, dialog: {}, shell: {}, ipcMain: {}, net: { isOnline: () => true },
  nativeTheme: { on: () => {}, shouldUseDarkColors: false }, BrowserWindow: { fromWebContents: () => win },
}));
vi.mock('../../src/main/preview/viewSession', () => ({ VIEW_SCHEME: 'x' }));
vi.mock('../../src/main/preview/viewHost', () => ({
  ViewHost: class {
    createView = (_w: unknown, _o: unknown, on: ViewEvents) => {
      views.push(on);
      const none = () => {};
      return { send: none, setBounds: none, setBackground: none, focus: none, memory: () => null, destroy: () => void views.splice(views.indexOf(on), 1) };
    };
  },
  watchWindow: (_w: unknown, on: { gone: () => void }) => ((windowGone = on.gone), () => {}),
}));

// ---- the way between the two: first in, first out; answers have a way of their own ----
type Step = () => unknown;
const toMain: Step[] = [];
const toPage: Step[] = [];
const answers: Step[] = [];
let listener: ((e: AppEvent) => void) | null = null;
/** Another one for every load of the page: what an old one says after its end is not heard. */
let page = 0;
let alive = false;
let engineFails = false;

const engine = {
  request: async (channel: string) => {
    if (channel === 'preview.list') return { messageId: null, accountId: null, folderId: null, files: LIST };
    if (channel === 'preview.progress') return null;
    if (engineFails) throw new AppException('TIMEOUT', 'x');
    return { filename: 'a.pdf', data: new TextEncoder().encode('%PDF-1.7') };
  },
};
const LIST = [1, 2, 3].map((id) => ({ id, filename: `file${id}.pdf`, contentType: 'application/pdf', size: 1000, contentId: null, inline: false }));

let dispatch: (channel: string, req: unknown) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>;
let m: { Host: typeof Host; Atts: typeof Atts; File: typeof File; store: typeof Store };
beforeAll(async () => {
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string, req: unknown) => {
      const from = page;
      return new Promise((yes, no) => {
        if (from !== page || !alive) return;
        toMain.push(async () => {
          const r = await dispatch(channel, req);
          answers.push(() => from === page && (r.ok ? yes(r.value) : no(r.error)));
        });
      });
    },
    on: (f: (e: AppEvent) => void) => {
      listener = f;
      return () => (listener = null);
    },
  };
  const log = { info: () => {}, warn: () => {}, error: () => {} } as never;
  const { Previews } = await import('../../src/main/preview');
  const router = await import('../../src/main/ipcRouter');
  const previews = new Previews({ engine: engine as never, rendererDir: '', mainWindow: () => null, accent: () => null, openCompose: () => {}, log });
  isOpen = () => previews.isOpen(win as never);
  key = (k: string) => previews.takesKey({} as never, { type: 'keyDown', key: k, control: false, shift: false, alt: false, meta: false } as never);
  dispatch = (channel, req) => router.dispatch({ engine: engine as never, mainHandlers: previews.handlers() as never, log }, channel, req, {} as never);
  m = {
    Host: await import('../../src/renderer/src/features/preview/PreviewHost'),
    Atts: await import('../../src/renderer/src/features/reading/Attachments'),
    File: await import('../../src/renderer/src/features/reading/fileMode'),
    store: await import('../../src/renderer/src/store/preview'),
  };
  await import('../../src/renderer/src/features/preview/PreviewLayer');
});
let isOpen: () => boolean;
let key: (k: string) => boolean;

let root: Root | null = null;
async function load(): Promise<void> {
  alive = true;
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const atts = createElement(m.Atts.Attachments, { list: LIST as never });
  await act(async () => root!.render(createElement(m.Host.PreviewHost, null, createElement(m.File.FileModeContext.Provider, { value: { token: 'tok-000001-abcd' } as never }, atts))));
}
/** The page is gone from one moment to the next: nothing in it runs any more. */
async function unload(): Promise<void> {
  page++;
  alive = false;
  listener = null;
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  toPage.length = 0;
  m.store.usePreview.setState({ state: null, click: null, leaving: null });
}
afterAll(unload);

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('.pv-layer:not(.pv-leaving) button:not(:disabled)')];
const named = (name: string) => buttons().find((b) => b.getAttribute('aria-label') === name || b.textContent === name);
const chip = (id: number) => document.querySelector<HTMLButtonElement>(`.pv-under:not([inert]) [data-att="${id}"]`);
const quiet = () => act(async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
});

/** The same chances for the same number. */
function chances(seed: number): (n: number) => number {
  let a = seed * 2654435761;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** Everything that was said is heard. */
async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const step = toMain.shift() ?? toPage.shift() ?? answers.shift();
    if (step) await act(async () => void step());
    await quiet();
    if (!step && toMain.length + toPage.length + answers.length === 0) return;
  }
  throw new Error('it never comes to rest');
}

const SEEDS = 80;
it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('chance %i: the bar and the view belong together', { timeout: 20_000 }, async (seed) => {
  const any = chances(seed);
  const did: string[] = [];
  await unload();
  await load();
  const acts: [string, () => unknown][] = [
    ['main hears', () => toMain.shift()?.()],
    ['main hears', () => toMain.shift()?.()],
    ['page hears', () => toPage.shift()?.()],
    ['page hears', () => toPage.shift()?.()],
    ['answer', () => answers.shift()?.()],
    ['chip', () => chip(1 + any(3))?.click()],
    ['chip', () => chip(1 + any(3))?.click()],
    ['Close', () => named('Close preview')?.click()],
    ['Close', () => named('Close preview')?.click()],
    ['Close and chip', () => (named('Close preview')?.click(), chip(1 + any(3))?.click())],
    ['Next', () => named('Next file')?.click()],
    ['Previous', () => named('Previous file')?.click()],
    ['Try again', () => named('Try again')?.click()],
    ['Esc', () => key('Escape')],
    ['first page', () => views[0]?.signal({ name: 'painted', value: '' })],
    ['view crashes', () => views[0]?.gone('crashed')],
    ['engine fails', () => (engineFails = !engineFails)],
    ['window hidden', () => windowGone()],
  ];
  for (let i = 0; i < 40; i++) {
    if (any(40) === 0) {
      // Loads again: main closes when that starts, but the old page can still ask until it is gone.
      windowGone();
      if (any(2)) await act(async () => chip(1)?.click());
      await unload();
      await load();
      did.push('reload');
      continue;
    }
    const [name, run] = acts[any(acts.length)]!;
    did.push(name);
    await act(async () => void run());
    await quiet();
    expect(views.length, did.join(', ')).toBeLessThanOrEqual(1);
  }
  engineFails = false;
  await settle();
  const story = did.join(', ');
  const { state } = m.store.usePreview.getState();
  expect({ main: isOpen(), page: state !== null, close: !!named('Close preview'), inert: !!document.querySelector('.pv-under[inert]') }, story).toEqual(
    state ? { main: true, page: true, close: true, inert: true } : { main: false, page: false, close: false, inert: false },
  );
  expect(views.length, story).toBe(state && state.phase !== 'problem' ? 1 : 0);
  if (!state) return;
  // And the mouse can close it.
  await act(async () => named('Close preview')!.click());
  await settle();
  expect([isOpen(), views.length], story).toEqual([false, 0]);
});
