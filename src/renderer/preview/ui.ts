// What the page draws around the file: tool row, search field, spinner, password form, address of a link.
// This is a PLAIN version that works; the design (DESIGN-SPEC 3.17.3, 3.17.6) is the frontend part. It uses only
// `Preview` (main.ts) and `Shown` (shown.ts), and it never talks to main itself.
import type { PreviewUi, Preview } from './main';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Node[]): HTMLElementTagNameMap[K] => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};

export function makeUi(preview: Preview): PreviewUi {
  const tools = document.getElementById('tools')!;
  const cover = document.getElementById('cover')!;
  const address = document.getElementById('address')!;
  const field = el('input', { type: 'text', placeholder: 'Search in this file' });
  const found = el('span');
  const search = el('span', { hidden: true }, field, found);
  field.addEventListener('input', () => preview.shown?.find(field.value));
  field.addEventListener('keydown', (e) => e.key === 'Enter' && preview.shown?.findNext(e.shiftKey));
  const page = el('input', { type: 'text', size: 4 });
  page.addEventListener('change', () => preview.shown?.goToPage(Number(page.value)));
  const count = el('span');
  const zoom = el('span');
  const button = (text: string, onclick: () => void) => el('button', { type: 'button', textContent: text, onclick });

  return {
    opening() {
      cover.replaceChildren(el('p', { textContent: 'Opening...' }));
    },
    password(again) {
      const input = el('input', { type: 'password', autocomplete: 'off' });
      input.setAttribute('aria-label', 'Password');
      const form = el('form', {}, el('p', { textContent: 'This PDF needs a password' }), input, el('button', { textContent: 'Open' }));
      if (again) form.append(el('p', { textContent: 'Wrong password. Try again.' }));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (input.value) preview.tryPassword(input.value);
      });
      cover.replaceChildren(form);
      input.focus();
    },
    shown(s) {
      cover.replaceChildren();
      tools.append(button('-', () => s.zoomStep(false)), zoom, button('+', () => s.zoomStep(true)), button('Rotate right', () => s.rotate(true)));
      if (s.kind === 'pdf') tools.prepend(page, count);
      if (s.kind === 'pdf') tools.append(button('Fit width', () => s.fit('width')), button('Fit page', () => s.fit('page')), button('Search', () => preview.openSearch(true)), search);
      if (s.moves) tools.append(button('Play or pause', () => s.play(!playing)));
    },
    search(open) {
      search.hidden = !open;
      if (open) field.focus();
      else field.value = '';
    },
    goToPage() {
      page.focus();
      page.select();
    },
    changed: {
      zoom: ({ percent }) => (zoom.textContent = `${Math.round(percent)}%`),
      page: (p) => {
        page.value = String(p.page);
        count.textContent = `of ${p.count}`;
      },
      find: (f) => (found.textContent = f.noText ? 'This file has no text to search. It may be a scan.' : f.total || f.searching ? `${f.current} of ${f.total}${f.searching ? '+' : ''}` : 'No matches'),
      playing: (on) => (playing = on),
      link: (url) => {
        address.hidden = url === null;
        address.textContent = url ?? '';
      },
    },
    look() {},
  };
}
let playing = false;
