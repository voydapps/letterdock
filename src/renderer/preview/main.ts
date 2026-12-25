// The page that shows an attachment (DESIGN-SPEC 3.17). It runs alone in its own process, without any way out except
// the channel (channel.ts). It gets one file, shows it, and is thrown away; the next file gets a new page.
//
//   takeAway.ts what the page never needs is gone before anything else runs
//   main.ts     what main says, the keys, the focus, loading (this file)
//   pdf.ts, picture.ts   show the file; both give a `Shown` (shown.ts)
//   ui.ts       everything that can be seen around the file
import { copySelection } from './takeAway'; // (always first)
import type { PageKey, PreviewCommand, PreviewLook } from '../../shared/previewChannel';
import { listen, say } from './channel';
import type { Shown, ShownEvents, Tell } from './shown';
import { makeUi } from './ui';

/** For the controls. */
export interface Preview {
  /** Null until the file is on screen. */
  readonly shown: Shown | null;
  readonly name: string;
  tryPassword(password: string): void;
  /** Opens (and focuses) or closes the search field. Always use this: Esc has to know about it. */
  openSearch(open: boolean): void;
  readonly searchOpen: boolean;
}

/** What the controls must provide. Everything is called at most once per change. */
export interface PreviewUi {
  /** The first page is being made. Without `kind`: the same file again (after a password). */
  opening(kind?: 'pdf' | 'picture'): void;
  /** The file cannot be shown (main takes this page away). */
  failed(): void;
  /** `again`: the last one was wrong. */
  password(again: boolean): void;
  /** The file is on screen: show the tool row. */
  shown(s: Shown): void;
  search(open: boolean): void;
  /** Ctrl+G: the cursor goes into the field for the page number. */
  goToPage(): void;
  changed: { [K in keyof ShownEvents]: (value: ShownEvents[K]) => void };
  look(l: PreviewLook): void;
}

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const area = byId<HTMLDivElement>('document');
const tools = byId('tools');

let shown: Shown | null = null;
let name = '';
let searchOpen = false;
let answer: ((password: string) => void) | null = null;

const preview: Preview = {
  get shown() {
    return shown;
  },
  get name() {
    return name;
  },
  get searchOpen() {
    return searchOpen;
  },
  tryPassword(p) {
    const give = answer;
    answer = null;
    if (!give) return;
    say('password', '0'); // from here main counts the time again
    ui.opening();
    give(p);
  },
  openSearch(open) {
    if (shown?.kind !== 'pdf' || (open === searchOpen && !open)) return;
    if (open !== searchOpen) say('search', open ? '1' : '0');
    searchOpen = open;
    ui.search(open);
    if (!open) {
      shown.find('');
      area.focus();
    }
  },
};
const ui = makeUi(preview, (choice) => choice.isTrusted && copySelection()); // (a real click, not one that a script made)
const tell: Tell = (what, value) => ui.changed[what](value);

// ---------- the file ----------

async function show(c: Extract<PreviewCommand, { do: 'show' }>): Promise<void> {
  name = c.name;
  document.title = c.name;
  look(c.look);
  ui.opening(c.kind);
  const data = new Uint8Array(await (await fetch(c.file)).arrayBuffer());
  if (data.byteLength !== c.size) throw new Error('the file is not complete');
  const got =
    c.kind === 'pdf'
      ? await (await import('./pdf')).showPdf({
          area,
          data,
          name: c.name,
          tell,
          onPassword: (give, again) => {
            answer = give;
            say('password', '1');
            ui.password(again);
          },
          onLink: (url) => say('link', url.slice(0, 8192)),
        })
      : await (await import('./picture')).showPicture({ area, data, type: c.type, name: c.name, tell });
  await got.painted;
  shown = got.shown;
  area.setAttribute('aria-label', c.kind === 'pdf' ? `${c.name}, ${shown.pages} ${shown.pages === 1 ? 'page' : 'pages'}` : c.name);
  ui.shown(shown);
  if (document.activeElement === document.body || document.activeElement === null || !tools.contains(document.activeElement)) area.focus();
  await seen();
  say('painted');
}

/** Two frames later it is on the screen. (A window that is covered draws no frames.) */
function seen(): Promise<void> {
  return new Promise((r) => {
    setTimeout(r, 1000);
    requestAnimationFrame(() => requestAnimationFrame(() => r()));
  });
}

function look(l: PreviewLook): void {
  const root = document.documentElement;
  root.dataset['theme'] = l.dark ? 'dark' : 'light';
  if (l.accent) root.style.setProperty('--windows-accent', l.accent);
  else root.style.removeProperty('--windows-accent');
  ui.look(l);
}

// ---------- keys (the ones that main does not take: see src/main/preview/keys.ts) ----------

function doKey(k: PageKey): void {
  if (!shown) return;
  switch (k) {
    case 'search':
      return preview.openSearch(true);
    case 'findNext':
    case 'findPrevious':
      if (!searchOpen) preview.openSearch(true);
      else shown.findNext(k === 'findPrevious');
      return;
    case 'goToPage':
      if (shown.kind === 'pdf') ui.goToPage();
      return;
    case 'rotateRight':
    case 'rotateLeft':
      return shown.rotate(k === 'rotateRight');
    case 'selectPage':
      return shown.selectPage();
    case 'left':
    case 'right':
      if (!shown.scroll(k) && shown.kind === 'picture') say('step', k === 'left' ? 'prev' : 'next');
      return;
    default:
      shown.scroll(k);
  }
}

const inText = (t: EventTarget | null) => t instanceof HTMLInputElement;
const PLAIN: Readonly<Record<string, PageKey>> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', PageUp: 'pageUp', PageDown: 'pageDown', Home: 'home', End: 'end' };

function keyFor(e: KeyboardEvent): PageKey | null {
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.altKey || e.metaKey) return null;
  if (e.ctrlKey) {
    if (e.shiftKey) return null;
    return k === 'f' ? 'search' : k === 'g' ? 'goToPage' : k === 'a' && !inText(e.target) ? 'selectPage' : null;
  }
  if (k === 'F3') return e.shiftKey ? 'findPrevious' : 'findNext';
  if (k === 'F4' && !e.shiftKey) return 'search';
  if (inText(e.target)) return null;
  if (k === 'r') return e.shiftKey ? 'rotateLeft' : 'rotateRight';
  if (k === ' ' && !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement)) return e.shiftKey ? 'pageUp' : 'pageDown';
  return !e.shiftKey && Object.hasOwn(PLAIN, k) ? PLAIN[k]! : null;
}

addEventListener('keydown', (e) => {
  const k = keyFor(e);
  if (!k) return;
  e.preventDefault();
  doKey(k);
});

// Ctrl and the wheel, or two fingers on a touchpad: around the pointer.
let turned = 0;
addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    if (!shown) return;
    turned += e.deltaY;
    if (Math.abs(turned) < 40) return;
    shown.zoomStep(turned < 0, { x: e.clientX, y: e.clientY });
    turned = 0;
  },
  { passive: false },
);
for (const t of ['dragover', 'drop']) addEventListener(t, (e) => e.preventDefault());
// Files that are dragged here are for the app (the .eml drop): the preview closes, and the app gets them.
addEventListener('dragenter', (e) => e.dataTransfer?.types.includes('Files') && say('drag'));

// ---------- focus ----------

addEventListener('focusin', (e) => say('typing', inText(e.target) ? '1' : '0'));
const start = byId('edge-start');
const end = byId('edge-end');
/** Tab went past the last or before the first thing: the focus belongs to the bar of the app now. */
for (const [edge, at] of [[start, 'start'], [end, 'end']] as const) {
  edge.addEventListener('focus', () => {
    edge.blur(); // (it would get the focus again when the page gets it back, and send it away at once)
    say('leave', at);
  });
}

const reachable = () => [...document.querySelectorAll<HTMLElement>('button, input, a[href], [tabindex="0"]')].filter((e) => !e.classList.contains('edge') && !e.matches(':disabled') && e.checkVisibility());

function focusAt(at: 'document' | 'tools' | 'start' | 'end'): void {
  const all = reachable();
  const target = at === 'start' ? all[0] : at === 'end' ? all.at(-1) : at === 'tools' ? all.find((e) => tools.contains(e)) : answer ? all.find(inText) : area;
  // Main or the bar of the app sends the focus only for a key (Tab, F6) that this page never saw: the ring shows.
  document.documentElement.dataset['kb'] = '1';
  (target ?? area).focus({ focusVisible: true } as FocusOptions);
}

// ---------- what main says ----------

function on(c: PreviewCommand): void {
  switch (c.do) {
    case 'show':
      show(c).catch((e: unknown) => {
        console.warn(String(e));
        ui.failed();
        say('failed');
      });
      break;
    case 'zoom':
      if (c.to === 'reset') shown?.zoomReset();
      else shown?.zoomStep(c.to === 'in');
      break;
    case 'key':
      doKey(c.key);
      break;
    case 'closeSearch':
      searchOpen = true; // (main says it was: close it whatever this page thinks)
      preview.openSearch(false);
      break;
    case 'nextPart': {
      const inTools = tools.contains(document.activeElement);
      if (inTools === c.back || !shown) say('leave', c.back ? 'start' : 'end');
      else focusAt(c.back ? 'tools' : 'document');
      break;
    }
    case 'focus':
      focusAt(c.at);
      break;
    case 'look':
      look(c.look);
      break;
    case 'strip':
      shown?.strip(c.height);
      break;
    case 'ping':
      say('pong', String(c.n));
      break;
  }
}
void listen(on);
