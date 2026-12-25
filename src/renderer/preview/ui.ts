// What the page draws around the file (DESIGN-SPEC 3.17.3, 3.17.6): tool row, search field, spinner, password form,
// address of a link, the menu with "Copy". It uses only `Preview` (main.ts) and `Shown` (shown.ts), and it never talks
// to main itself. Everything that comes from the file (its name is not used here, a link address is) goes in as text.
import { accentVars, ACCENT_VARS } from '../src/lib/accent';
import { icon, type IconName } from './icons';
import type { Preview, PreviewUi } from './main';
import type { Fit, FindResult, Shown } from './shown';

export const OPENING_AFTER_MS = 300;
/** Still no first page: a second line says why it takes long. */
export const LONG_WAIT_AFTER_MS = 5000;
export const SEARCH_AFTER_MS = 200;
/** A new zoom is said once it stays. */
export const SAY_ZOOM_AFTER_MS = 500;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};

/** `label` is the name and the tooltip. */
function iconButton(name: IconName, label: string, onclick: () => void, className = 'tb square'): HTMLButtonElement {
  const b = el('button', { type: 'button', className, title: label, onclick }, icon(name));
  b.setAttribute('aria-label', label);
  return b;
}
const textButton = (text: string, title: string, onclick: () => void, className = 'tb') => el('button', { type: 'button', className, title, textContent: text, onclick });
/** A button with words that becomes its icon when there is no room. */
function fitButton(name: IconName, text: string, onclick: () => void): HTMLButtonElement {
  const b = el('button', { type: 'button', className: 'tb wide', title: text, onclick }, icon(name), el('span', { textContent: text }));
  b.setAttribute('aria-label', text);
  return b;
}
const sep = () => el('span', { className: 'sep' });
const label = (text: string) => el('span', { className: 'lbl', textContent: text });

/** `copy`: the user chose "Copy" in our own menu. */
export function makeUi(preview: Preview, copySelection: (choice: MouseEvent) => void): PreviewUi {
  const tools = document.getElementById('tools')!;
  const cover = document.getElementById('cover')!;
  const address = document.getElementById('address')!;
  const area = document.getElementById('document')!;
  const sayRegion = document.getElementById('say')!;
  const say = (text: string) => (sayRegion.textContent = text);
  const doc = () => preview.shown;

  // ---------- keyboard use: only then a ring round the document ----------
  addEventListener('keydown', (e) => !['Control', 'Shift', 'Alt', 'Meta'].includes(e.key) && (document.documentElement.dataset['kb'] = '1'), true);
  addEventListener('pointerdown', () => delete document.documentElement.dataset['kb'], true);

  // ---------- page ----------
  const page = el('input', { type: 'text', className: 'field page', inputMode: 'numeric', title: 'Go to page (Ctrl+G)' });
  page.setAttribute('aria-label', 'Page');
  const count = label('');
  let current = 1;
  const go = () => {
    if (page.value && Number(page.value) !== current) doc()?.goToPage(Number(page.value));
  };
  page.addEventListener('input', () => (page.value = page.value.replace(/\D/g, '')));
  page.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    go();
    page.value = String(current); // (out of range went to the nearest page)
    page.select();
  });
  page.addEventListener('blur', () => (page.value = String(current)));

  // ---------- zoom ----------
  const percent = textButton('', 'Actual size (100%)', () => doc()?.zoomTo(100), 'tb pct');
  const fitWidth = fitButton('fit-width', 'Fit width', () => doc()?.fit('width'));
  const fitPage = fitButton('fit-page', 'Fit page', () => doc()?.fit('page'));
  const fitAll = textButton('Fit', 'Fit', () => doc()?.fit('fit'));
  let zoomSaid: number | null = null;
  let zoomTimer: ReturnType<typeof setTimeout> | undefined;
  const zoomed = (value: number, fit: Fit) => {
    const now = Math.round(value);
    percent.textContent = `${now}%`;
    fitWidth.setAttribute('aria-pressed', String(fit === 'width'));
    fitPage.setAttribute('aria-pressed', String(fit === 'page'));
    fitAll.setAttribute('aria-pressed', String(fit === 'fit'));
    // A fitted file is never wider than the view. Without this, Chromium can leave a sideways scroll bar standing
    // under it (seen at 150 %, from the moment before the upright bar was there).
    area.style.overflowX = fit === null ? '' : 'hidden';
    clearTimeout(zoomTimer);
    if (zoomSaid === null) zoomSaid = now; // (how it opened is not news)
    else if (now !== zoomSaid) zoomTimer = setTimeout(() => say(`Zoom ${(zoomSaid = now)}%`), SAY_ZOOM_AFTER_MS);
  };

  // ---------- moving pictures ----------
  let playing = false;
  const play = textButton('Play', 'Play', () => doc()?.play(!playing));

  // ---------- search ----------
  const field = el('input', { type: 'text', className: 'field find-field', placeholder: 'Search in this file', autocomplete: 'off', spellcheck: false });
  field.setAttribute('aria-label', 'Search in this file');
  const found = el('span', { className: 'found' });
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let asked = '';
  const look = () => {
    clearTimeout(waiting);
    if (field.value === asked) return false;
    asked = field.value;
    if (!asked) found.textContent = '';
    doc()?.find(asked);
    return true;
  };
  field.addEventListener('input', () => {
    clearTimeout(waiting);
    waiting = setTimeout(look, field.value ? SEARCH_AFTER_MS : 0);
  });
  field.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (!look()) doc()?.findNext(e.shiftKey);
  });
  const find = el(
    'div',
    { className: 'find', hidden: true },
    field,
    found,
    iconButton('up', 'Previous match (Shift+F3)', () => doc()?.findNext(true)),
    iconButton('down', 'Next match (F3)', () => doc()?.findNext(false)),
    iconButton('x', 'Close search', () => preview.openSearch(false)),
  );
  const searchButton = iconButton('search', 'Search in this file (Ctrl+F)', () => preview.openSearch(true), 'tb square end');
  let matchesSaid = '';
  const matches = (f: FindResult) => {
    const none = !f.total && !f.searching;
    found.classList.toggle('long', f.noText);
    found.textContent = f.noText ? 'This file has no text to search. It may be a scan.' : none ? 'No matches' : `${f.current} of ${f.total}${f.searching ? '+' : ''}`;
    if (f.searching) return;
    const spoken = f.noText ? found.textContent : none ? 'No matches' : `${f.current} of ${f.total} matches`;
    if (spoken !== matchesSaid) say((matchesSaid = spoken));
  };

  // ---------- spinner and password ----------
  let slow: ReturnType<typeof setTimeout> | undefined;
  let long: ReturnType<typeof setTimeout> | undefined;
  let file: 'pdf' | 'picture' = 'pdf';
  let typed = '';
  /** The waiting for the first page is over. */
  const waited = () => {
    clearTimeout(slow);
    clearTimeout(long);
  };

  function passwordForm(again: boolean): void {
    const input = el('input', { type: 'password', id: 'password', autocomplete: 'off', spellcheck: false, value: typed });
    const eye = iconButton('eye', 'Show password', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      const name = show ? 'Hide password' : 'Show password';
      eye.title = name;
      eye.setAttribute('aria-label', name);
      eye.replaceChildren(icon(show ? 'eye-off' : 'eye'));
    }, 'tb square');
    const box = el('div', { className: again ? 'pw bad' : 'pw' }, input, eye);
    const form = el(
      'form',
      { className: 'password' },
      icon('file'),
      el('h1', { textContent: 'This PDF needs a password' }),
      el('p', { textContent: 'Ask the sender if you do not have it.' }),
      el('label', { htmlFor: 'password', textContent: 'Password' }),
      box,
    );
    if (again) {
      const wrong = el('p', { className: 'wrong', id: 'wrong' }, icon('warn'), 'Wrong password. Try again.');
      wrong.setAttribute('role', 'alert');
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', 'wrong');
      form.append(wrong);
    }
    form.append(el('button', { type: 'submit', className: 'primary', textContent: 'Open' }));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!input.value) return;
      typed = input.value;
      preview.tryPassword(input.value);
    });
    cover.replaceChildren(form);
    input.focus();
    input.select();
  }

  // ---------- "Copy" ----------
  const menu = el('div', { className: 'menu', hidden: true });
  menu.setAttribute('role', 'menu');
  const copy = el('button', { type: 'button', textContent: 'Copy' });
  copy.setAttribute('role', 'menuitem');
  menu.append(copy);
  document.body.append(menu);
  const hideMenu = () => (menu.hidden = true);
  copy.addEventListener('mousedown', (e) => e.preventDefault()); // (the selection stays)
  copy.addEventListener('click', (e) => {
    copySelection(e);
    hideMenu();
    area.focus();
  });
  // Main hears of a right click only when it is not prevented: so it knows that the menu is open, and leaves the next Esc
  // to it (src/main/preview/manager.ts). There is no menu of Chromium in this app.
  for (const e of [tools, cover]) e.addEventListener('contextmenu', (ev) => ev.preventDefault());
  area.addEventListener('contextmenu', (e) => {
    hideMenu();
    if (!getSelection()?.toString()) return e.preventDefault();
    menu.hidden = false;
    menu.style.left = `${Math.max(4, Math.min(e.clientX, innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(e.clientY, innerHeight - menu.offsetHeight - 4))}px`;
    copy.focus();
  });
  addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || menu.hidden) return;
      e.preventDefault();
      hideMenu();
      area.focus();
    },
    true,
  );
  addEventListener('pointerdown', (e) => !menu.contains(e.target as Node) && hideMenu());
  addEventListener('blur', hideMenu);
  area.addEventListener('scroll', hideMenu);

  return {
    opening(kind) {
      waited();
      file = kind ?? file;
      // It is there from the start, only not to be seen, so that nothing jumps when it shows.
      const why = el('p', { className: 'long-wait', textContent: file === 'pdf' ? 'This file has big pictures. It can take up to a minute.' : 'This picture is big. It can take a moment.' });
      // What is there stays for a moment (a password form while the password is tried).
      slow = setTimeout(() => cover.replaceChildren(el('div', { className: 'opening' }, el('i', { className: 'spin' }), 'Opening...', why)), OPENING_AFTER_MS);
      long = setTimeout(() => {
        why.classList.add('now');
        say(why.textContent);
      }, LONG_WAIT_AFTER_MS);
    },
    password(again) {
      waited();
      passwordForm(again);
    },
    failed() {
      waited();
      cover.replaceChildren();
    },
    shown(s: Shown) {
      waited();
      typed = '';
      cover.replaceChildren();
      const zoom = [iconButton('minus', 'Zoom out (Ctrl+-)', () => s.zoomStep(false)), percent, iconButton('plus', 'Zoom in (Ctrl++)', () => s.zoomStep(true))];
      const rotate = iconButton('rotate', 'Rotate right (R)', () => s.rotate(true));
      if (s.kind === 'pdf') tools.replaceChildren(label('Page'), page, count, sep(), ...zoom, sep(), fitWidth, fitPage, sep(), rotate, searchButton, find);
      else {
        tools.replaceChildren(...zoom, sep(), fitAll, sep(), rotate);
        if (s.moves) tools.append(sep(), play);
        tools.append(el('span', { className: 'lbl end size', textContent: `${s.width} × ${s.height}` }));
      }
    },
    search(open) {
      find.hidden = !open;
      searchButton.hidden = open;
      if (open) {
        field.focus();
        field.select();
      } else {
        clearTimeout(waiting);
        field.value = asked = found.textContent = matchesSaid = '';
        found.classList.remove('long');
      }
    },
    goToPage() {
      page.focus();
      page.select();
    },
    changed: {
      zoom: ({ percent: value, fit }) => zoomed(value, fit),
      page: (p) => {
        current = p.page;
        if (document.activeElement !== page) page.value = String(p.page);
        count.textContent = `of ${p.count}`;
      },
      find: (f) => {
        if (asked) matches(f);
      },
      playing: (on) => {
        playing = on;
        play.textContent = play.title = on ? 'Pause' : 'Play';
      },
      link: (url) => {
        address.hidden = url === null;
        address.textContent = url ?? '';
      },
    },
    look({ dark, accent }) {
      // The same readable steps of the Windows colour as in the app window.
      const vars = accent ? accentVars(accent, dark) : null;
      for (const v of ACCENT_VARS) {
        if (vars) document.documentElement.style.setProperty(v, vars[v]);
        else document.documentElement.style.removeProperty(v);
      }
    },
  };
}
