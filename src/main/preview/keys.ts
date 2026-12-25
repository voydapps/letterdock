// The keys while a preview is open (DESIGN-SPEC 5.1 "Attachment preview"). They replace all other keys of the window.
// Decided in main for both pages: the app window (the bar has the focus) and the preview page (the file has it), so
// that closing works although a page is stuck. Pure: guard.ts asks, manager.ts acts.
import type { PageKey } from '../../shared/previewChannel';

export interface KeyInput {
  type: string;
  key: string;
  control: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  isAutoRepeat?: boolean;
}

export interface KeyPlace {
  /** Which page has the focus. */
  at: 'app' | 'view';
  /** The cursor is in a text field of the preview page. */
  typing: boolean;
  /** The main window: it has the search, the command box, Settings ... */
  main: boolean;
}

export type KeyAction =
  /** Esc: closes the search field of the file if it is open, else the preview. */
  | { do: 'escape' }
  | { do: 'close' }
  | { do: 'step'; by: 1 | -1 }
  | { do: 'zoom'; to: 'in' | 'out' | 'reset' }
  | { do: 'part'; back: boolean }
  /** F11: only ever leaves full screen. */
  | { do: 'leaveFullScreen' }
  /** The app window does this. `close`: the preview closes first. */
  | { do: 'app'; combo: string; close: boolean }
  /** For the preview page (the focus is in the bar). */
  | { do: 'page'; key: PageKey }
  /** The page that has the focus gets the key. */
  | { do: 'pass' }
  /** Nobody gets the key. */
  | { do: 'nothing' };

const PASS: KeyAction = { do: 'pass' };
const NOTHING: KeyAction = { do: 'nothing' };

const PAGE: Readonly<Record<string, PageKey>> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  PageUp: 'pageUp',
  PageDown: 'pageDown',
  Home: 'home',
  End: 'end',
  F4: 'search',
  r: 'rotateRight',
};
/** Alone they do nothing; Windows and the pages want to know that they are held. */
const MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock']);

export function previewKey(i: KeyInput, p: KeyPlace): KeyAction {
  if (i.type !== 'keyDown' || MODIFIERS.has(i.key)) return PASS;
  const key = i.key.length === 1 ? i.key.toLowerCase() : i.key;
  /** What is left over: the preview page may use it, the mail may not. */
  const rest = p.at === 'view' ? PASS : NOTHING;
  if (i.key === 'F11') return { do: 'leaveFullScreen' };
  if (key === 'Escape') return { do: 'escape' };
  if (i.meta) return PASS; // keys of Windows
  if (i.alt && !i.control) {
    if (key === 'ArrowLeft' && !i.shift) return { do: 'close' };
    return key === 'F4' || key === ' ' ? PASS : NOTHING; // (Alt+F4 and Alt+Space are for the window)
  }
  if (i.alt) return rest; // AltGr types a character
  if (i.control) {
    const app = (combo: string, close = false): KeyAction => ({ do: 'app', combo, close });
    if (key === '+' || key === '=') return { do: 'zoom', to: 'in' };
    if (key === '-' || (key === '_' && i.shift)) return { do: 'zoom', to: 'out' };
    if (i.shift) return p.main && (key === 'a' || key === 'i') ? app(`Ctrl+Shift+${key.toUpperCase()}`, true) : p.main && key === '/' ? app('Ctrl+/', true) : rest;
    switch (key) {
      case '0':
        return { do: 'zoom', to: 'reset' };
      case 'w':
        return { do: 'close' };
      case 'ArrowLeft':
      case 'ArrowRight':
        return p.typing && p.at === 'view' ? PASS : { do: 'step', by: key === 'ArrowLeft' ? -1 : 1 };
      case 's':
      case 'p':
      case 'n':
        return app(`Ctrl+${key.toUpperCase()}`);
      case 'f':
        return p.at === 'view' ? PASS : { do: 'page', key: 'search' };
      case 'g':
        return p.at === 'view' ? PASS : { do: 'page', key: 'goToPage' };
      case 'a':
        return p.at === 'view' ? PASS : { do: 'page', key: 'selectPage' };
      case 'e':
      case 'k':
      case 'o':
      case ',':
      case '/':
        return p.main ? app(`Ctrl+${key.toUpperCase()}`, true) : rest;
    }
    return p.main && /^[1-9]$/.test(key) ? app(`Ctrl+${key}`, true) : rest;
  }
  if (key === 'F6') return { do: 'part', back: i.shift };
  if (key === 'F9') return { do: 'app', combo: 'F9', close: false };
  if (key === 'F1') return p.main ? { do: 'app', combo: 'F1', close: true } : NOTHING;
  if (p.at === 'view') return PASS;
  if (key === 'F3') return { do: 'page', key: i.shift ? 'findPrevious' : 'findNext' };
  if (i.shift) return key === 'r' ? { do: 'page', key: 'rotateLeft' } : key === 'Tab' || key === 'F10' || key === 'Enter' || key === ' ' ? PASS : NOTHING;
  if (Object.hasOwn(PAGE, key)) return { do: 'page', key: PAGE[key]! };
  return key === 'Tab' || key === 'Enter' || key === ' ' || key === 'ContextMenu' ? PASS : NOTHING;
}
