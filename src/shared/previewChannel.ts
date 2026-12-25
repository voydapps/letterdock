// What the app and the preview page (src/renderer/preview) can say to each other. That page works with files from
// strangers, so main treats everything it says as hostile.
//
// How it travels: the page has no preload script and no Electron API at all. It can only load addresses of its own
// scheme, and two of them are this channel:
//   page -> main   GET /signal/<number>/<name>/<value>   one word from SIGNALS, answered with "204 no content"
//   main -> page   GET /commands                         one answer that never ends: one PreviewCommand per line
//
// Why this is safe:
//  - Every view has its own random address (letterdock-view://<48 hex digits>/), and main checks for each request that
//    the web contents that ask are the ones that got this address. Nothing else in the app can load the scheme.
//  - A signal is a name of a fixed list with a short value of a fixed form. Everything else is dropped, too many of
//    them end the preview, and after closing nobody listens.
//  - A signal never holds anything up: main never waits for one, and Esc, Ctrl+W and Close do not look at the page.
//    The only signal that Esc looks at ("the search field is open") counts once, until the user does something in the
//    page again. So the second Esc always closes.
//  - "link" and "step" only count shortly after a key or click that main itself saw; a link always asks the user.
//  - Commands are data for a fixed switch in the page, never code.

/** What the page says. The value is the last part of the address. */
export const SIGNALS = {
  /** The first page or the picture is on screen. */
  painted: /^$/,
  /** The page asks for a password (1) or got the right one (0). Only stops the clock for the first page. */
  password: /^[01]$/,
  /** The search field is open (for Esc). */
  search: /^[01]$/,
  /** The cursor is in a text field (Ctrl+Left and Ctrl+Right belong to it then). */
  typing: /^[01]$/,
  /** Tab or F6 went past the last ("end") or before the first ("start") thing in the page. */
  leave: /^(start|end)$/,
  /** Left or Right on a picture that has nothing to scroll. */
  step: /^(next|prev)$/,
  /** The user chose a link that leaves the file. Main checks the address. */
  link: /^[\s\S]{1,8192}$/,
  /** Files are being dragged over the page. */
  drag: /^$/,
  /** The file cannot be shown. */
  failed: /^$/,
  /** The answer to the command `ping`. */
  pong: /^\d{1,9}$/,
} as const;

export type SignalName = keyof typeof SIGNALS;
export interface PreviewSignal {
  name: SignalName;
  value: string;
}

/** Longest address of a signal: a link of 8192 characters, each written as up to 9 (%XX for up to three bytes). */
export const MAX_SIGNAL_URL = 80_000;

export interface PreviewLook {
  dark: boolean;
  /** The Windows accent colour (`#rrggbb`). Null: the colours of the app. */
  accent: string | null;
}

/** Things to do in the page for keys that were pressed while the cursor was in the bar of the app. */
export const PAGE_KEYS = [
  'search',
  'findNext',
  'findPrevious',
  'goToPage',
  'rotateRight',
  'rotateLeft',
  'selectPage',
  'up',
  'down',
  'left',
  'right',
  'pageUp',
  'pageDown',
  'home',
  'end',
] as const;
export type PageKey = (typeof PAGE_KEYS)[number];

/** What main tells the page. */
export type PreviewCommand =
  /** The first line. The file is at `file` and can be loaded one time. */
  | { do: 'show'; kind: 'pdf' | 'picture'; type: string; name: string; size: number; file: string; look: PreviewLook }
  | { do: 'zoom'; to: 'in' | 'out' | 'reset' }
  | { do: 'key'; key: PageKey }
  /** Esc with the search field open. */
  | { do: 'closeSearch' }
  /** F6 inside the page: go to the next part, or answer with the signal `leave`. */
  | { do: 'nextPart'; back: boolean }
  /** The page gets the focus: on the document, or on its first or last control (Tab from the bar). */
  | { do: 'focus'; at: 'document' | 'tools' | 'start' | 'end' }
  | { do: 'look'; look: PreviewLook }
  /** The view is this many pixels shorter for a while (a message of the app): do not fit again. */
  | { do: 'strip'; height: number }
  | { do: 'ping'; n: number };
