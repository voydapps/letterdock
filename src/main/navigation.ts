// Where windows and frames may go, and the few keys that Electron's own menu used to provide. Pure checks plus one
// function that puts them on a window; index.ts calls it for every window that is created.
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Input, WebContents } from 'electron';
import { isSafeExternalUrl } from '../shared/safety';

export interface OwnPages {
  /** Development only: the address of the Vite server. */
  rendererUrl: string | undefined;
  /** Folder of the built pages. */
  rendererDir: string;
}

const PAGES = ['index.html', 'compose.html', 'viewer.html'];

/** One of the three pages of the app, and nothing else on the disk or the network. */
export function isOwnPage(url: string, own: OwnPages): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (own.rendererUrl) {
    try {
      if (u.origin === new URL(own.rendererUrl).origin) return true;
    } catch {
      return false;
    }
  }
  // file://server/share has a host name: Windows would sign in to that server.
  if (u.protocol !== 'file:' || u.hostname !== '') return false;
  try {
    const path = win32.normalize(fileURLToPath(`file://${u.pathname}`, { windows: true })).toLowerCase();
    return PAGES.some((p) => win32.join(own.rendererDir, p).toLowerCase() === path);
  } catch {
    return false;
  }
}

/** The frame of a message gets its document from the page itself; it never goes to an address. */
export function mayFrameNavigate(url: string): boolean {
  return url === 'about:srcdoc' || url === 'about:blank';
}

export type AppKey = 'zoomIn' | 'zoomOut' | 'zoomReset' | 'fullScreen' | 'devTools';

/** Keys that worked through Electron's default menu and must stay: zoom and full screen (and the tools in development). */
export function appKey(
  i: { type: string; key: string; control: boolean; shift: boolean; alt: boolean; meta: boolean },
  isPackaged: boolean,
): AppKey | null {
  if (i.type !== 'keyDown' || i.alt || i.meta) return null;
  if (!i.control) {
    if (i.shift) return null;
    return i.key === 'F11' ? 'fullScreen' : i.key === 'F12' && !isPackaged ? 'devTools' : null;
  }
  if (i.key === '+' || i.key === '=') return 'zoomIn';
  if (i.key === '-' || (i.key === '_' && i.shift)) return 'zoomOut';
  if (i.key === '0' && !i.shift) return 'zoomReset';
  if (i.shift && i.key.toLowerCase() === 'i' && !isPackaged) return 'devTools';
  return null;
}

/** One step is about 10 % (half a Chromium zoom level), like in the menu before. Stays between 50 % and 200 %. */
export function nextZoomLevel(level: number, key: 'zoomIn' | 'zoomOut' | 'zoomReset'): number {
  if (key === 'zoomReset') return 0;
  const next = level + (key === 'zoomIn' ? 0.5 : -0.5);
  return Math.min(3.5, Math.max(-3.5, next));
}

export interface GuardDeps {
  own: OwnPages;
  isPackaged: boolean;
  openExternal: (url: string) => Promise<void>;
  /** Switches full screen for the window of these contents. */
  toggleFullScreen: (contents: WebContents) => void;
  /** An open attachment preview has its own keys (3.17). True: it took this one, and nobody else gets it. */
  previewTakesKey: (contents: WebContents, input: Input) => boolean;
}

export function guardContents(contents: WebContents, d: GuardDeps): void {
  const openWeb = (url: string) => {
    if (/^https?:/i.test(url) && isSafeExternalUrl(url)) void d.openExternal(url);
  };
  contents.on('will-attach-webview', (ev) => ev.preventDefault());
  contents.on('will-navigate', (ev, url) => {
    if (isOwnPage(url, d.own)) return;
    ev.preventDefault();
    openWeb(url);
  });
  // Links in a message are opened by the window (see ReadingPane), so a frame that wants to go somewhere is wrong.
  contents.on('will-frame-navigate', (ev) => {
    if (!ev.isMainFrame && !mayFrameNavigate(ev.url)) ev.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    openWeb(url);
    return { action: 'deny' };
  });
  contents.on('before-input-event', (ev, input) => {
    if (d.previewTakesKey(contents, input)) return ev.preventDefault();
    const key = appKey(input, d.isPackaged);
    if (!key) return;
    ev.preventDefault();
    if (key === 'devTools') contents.toggleDevTools();
    else if (key === 'fullScreen') d.toggleFullScreen(contents);
    else contents.setZoomLevel(nextZoomLevel(contents.getZoomLevel(), key));
  });
}
