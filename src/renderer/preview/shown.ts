// What the page can do with a file, the same for a PDF (pdf.ts) and a picture (picture.ts), and what it tells the
// controls (ui.ts). The controls only use this file and `Preview` in main.ts.
import type { PageKey } from '../../shared/previewChannel';

/** `auto`: how a PDF opens (width, at most 125 %). `fit`: a whole picture, at most 100 %. Null: a fixed percentage. */
export type Fit = 'auto' | 'width' | 'page' | 'fit' | null;

export const ZOOM_STEPS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400] as const;

/** The next step from here. (A fitted value is mostly between two steps.) */
export function nextStep(percent: number, up: boolean): number {
  const now = Math.round(percent);
  return up ? (ZOOM_STEPS.find((s) => s > now) ?? 400) : (ZOOM_STEPS.findLast((s) => s < now) ?? 25);
}

export interface FindResult {
  /** 0 while nothing is chosen yet. */
  current: number;
  total: number;
  /** Not all pages were read yet: "3 of 12+". */
  searching: boolean;
  /** There is no text in the whole file: it may be a scan. */
  noText: boolean;
}

export interface ShownEvents {
  zoom: { percent: number; fit: Fit };
  /** PDF only. */
  page: { page: number; count: number };
  /** PDF only. */
  find: FindResult;
  /** Pictures that move. */
  playing: boolean;
  /** The address of the link under the mouse or with the focus. Null: none. */
  link: string | null;
}

export interface Shown {
  kind: 'pdf' | 'picture';
  /** Pages of a PDF. */
  pages: number;
  /** Size of a picture in pixels, as it is shown (after the rotation a camera asked for). */
  width: number;
  height: number;
  /** A GIF or WebP that moves. */
  moves: boolean;
  /** Zoom around a point of the window (default: the middle of what is visible). */
  zoomTo(percent: number, at?: { x: number; y: number }): void;
  zoomStep(up: boolean, at?: { x: number; y: number }): void;
  fit(how: Exclude<Fit, null>): void;
  /** Back to the zoom it opened with. */
  zoomReset(): void;
  rotate(clockwise: boolean): void;
  goToPage(n: number): void;
  /** Looks for a text. Empty: ends the search. */
  find(text: string): void;
  findNext(back: boolean): void;
  play(on: boolean): void;
  /** Scrolls. False: there is nothing to scroll in that direction. */
  scroll(key: Extract<PageKey, 'up' | 'down' | 'left' | 'right' | 'pageUp' | 'pageDown' | 'home' | 'end'>): boolean;
  selectPage(): void;
  /** The place for a message of the app was taken from (or given back to) the bottom: keep zoom and position. */
  strip(height: number): void;
}

export type Tell = <K extends keyof ShownEvents>(name: K, value: ShownEvents[K]) => void;

const LINE = 48;
export function scrollArea(area: HTMLElement, key: Parameters<Shown['scroll']>[0]): boolean {
  const page = Math.max(LINE, area.clientHeight - LINE);
  const [x, y] = [area.scrollLeft, area.scrollTop];
  const sideways = area.scrollWidth > area.clientWidth + 1;
  const updown = area.scrollHeight > area.clientHeight + 1;
  switch (key) {
    case 'left':
    case 'right':
      if (sideways) area.scrollLeft = x + (key === 'left' ? -LINE : LINE);
      return sideways;
    case 'up':
      area.scrollTop = y - LINE;
      break;
    case 'down':
      area.scrollTop = y + LINE;
      break;
    case 'pageUp':
      area.scrollTop = y - page;
      break;
    case 'pageDown':
      area.scrollTop = y + page;
      break;
    case 'home':
      area.scrollTop = 0;
      break;
    case 'end':
      area.scrollTop = area.scrollHeight;
      break;
  }
  return updown;
}
