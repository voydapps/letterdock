// @vitest-environment jsdom
// What the preview page draws around the file (renderer/preview/ui.ts): tool row, search, spinner, password, "Copy".
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Preview, PreviewUi } from '../../src/renderer/preview/main';
import { LONG_WAIT_AFTER_MS, makeUi, OPENING_AFTER_MS, SAY_ZOOM_AFTER_MS, SEARCH_AFTER_MS } from '../../src/renderer/preview/ui';

const did: unknown[][] = [];
const record = (name: string) => (...a: unknown[]) => void did.push([name, ...a]);
const shown = (over: object = {}) => ({
  kind: 'pdf', pages: 4, width: 1600, height: 1200, moves: false,
  zoomTo: record('zoomTo'), zoomStep: record('zoomStep'), fit: record('fit'), rotate: record('rotate'),
  goToPage: record('goToPage'), find: record('find'), findNext: record('findNext'), play: record('play'), ...over,
});
let ui: PreviewUi;
let preview: Preview;

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const by = (name: string) => $<HTMLButtonElement>(`[aria-label="${name}"], [title="${name}"]`);
const press = (el: Element, key: string, more: KeyboardEventInit = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }));
const type = (el: HTMLInputElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

beforeEach(() => {
  vi.useFakeTimers();
  did.length = 0;
  const html = readFileSync('src/renderer/preview/index.html', 'utf8');
  document.body.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>')).replace(/<script[^>]*><\/script>/g, '');
  const p = { shown: null as unknown, tryPassword: record('password'), openSearch: (open: boolean) => ui.search(open) };
  preview = p as unknown as Preview;
  ui = makeUi(preview);
});
afterEach(() => vi.useRealTimers());

const show = (over: object = {}) => {
  const s = shown(over);
  (preview as { shown: unknown }).shown = s;
  ui.opening();
  ui.shown(s as never);
};

describe('tool row', () => {
  it('is not there before a page is, and has the tools of a PDF', () => {
    ui.opening();
    expect($('#tools').childElementCount).toBe(0);
    show();
    ui.changed.zoom({ percent: 125.2, fit: 'width' } as never);
    ui.changed.page({ page: 2, count: 4 });
    expect(by('Actual size (100%)').textContent).toBe('125%');
    expect(by('Fit width').getAttribute('aria-pressed')).toBe('true');
    expect(by('Fit page').getAttribute('aria-pressed')).toBe('false');
    expect($<HTMLInputElement>('.field.page').value).toBe('2');
    expect($('#tools').textContent).toContain('of 4');
    for (const name of ['Zoom out (Ctrl+-)', 'Zoom in (Ctrl++)', 'Rotate right (R)', 'Actual size (100%)', 'Fit page']) by(name).click();
    expect(did).toEqual([['zoomStep', false], ['zoomStep', true], ['rotate', true], ['zoomTo', 100], ['fit', 'page']]);
  });

  it('never scrolls sideways while the file is fitted', () => {
    show();
    ui.changed.zoom({ percent: 108, fit: 'auto' } as never);
    expect($('#document').style.overflowX).toBe('hidden');
    ui.changed.zoom({ percent: 200, fit: null } as never);
    expect($('#document').style.overflowX).toBe('');
  });

  it('goes to a page with Enter, digits only', () => {
    show();
    ui.changed.page({ page: 1, count: 4 });
    ui.goToPage();
    const field = $<HTMLInputElement>('.field.page');
    expect(document.activeElement).toBe(field);
    type(field, '3a');
    expect(field.value).toBe('3');
    press(field, 'Enter');
    expect(did).toEqual([['goToPage', 3]]);
  });

  it('of a picture has "Fit", its size, and Play only if it moves', () => {
    show({ kind: 'picture' });
    expect($('.size').textContent).toBe('1600 × 1200');
    expect(by('Play')).toBeNull();
    expect(by('Search in this file (Ctrl+F)')).toBeNull();
    show({ kind: 'picture', moves: true });
    ui.changed.playing(true);
    by('Pause').click();
    expect(did).toEqual([['play', false]]);
    ui.changed.playing(false);
    expect(by('Play').textContent).toBe('Play');
  });

  it('says a new zoom once it stays, not the zoom a file opens with', () => {
    show();
    ui.changed.zoom({ percent: 100, fit: 'auto' } as never);
    vi.advanceTimersByTime(SAY_ZOOM_AFTER_MS);
    expect($('#say').textContent).toBe('');
    ui.changed.zoom({ percent: 110, fit: null } as never);
    ui.changed.zoom({ percent: 125, fit: null } as never);
    vi.advanceTimersByTime(SAY_ZOOM_AFTER_MS);
    expect($('#say').textContent).toBe('Zoom 125%');
  });

  it('shows the address of a link as text', () => {
    ui.changed.link('https://example.test/<b>');
    expect($('#address').hidden).toBe(false);
    expect($('#address').textContent).toBe('https://example.test/<b>');
    ui.changed.link(null);
    expect($('#address').hidden).toBe(true);
  });
});

describe('colours', () => {
  const accent = () => document.documentElement.style.getPropertyValue('--accent');

  it('takes the Windows accent colour, and drops it again', () => {
    ui.look({ dark: false, accent: '#8e24aa' });
    expect(accent()).toMatch(/^#/);
    ui.look({ dark: false, accent: null });
    expect(accent()).toBe('');
  });
});

describe('search', () => {
  const field = () => $<HTMLInputElement>('.find-field');
  const found = () => $('.found').textContent;

  it('waits 200 ms, then Enter and Shift+Enter walk', () => {
    show();
    by('Search in this file (Ctrl+F)').click();
    expect(document.activeElement).toBe(field());
    type(field(), 'bud');
    vi.advanceTimersByTime(SEARCH_AFTER_MS - 10);
    expect(did).toEqual([]);
    vi.advanceTimersByTime(20);
    expect(did).toEqual([['find', 'bud']]);
    press(field(), 'Enter');
    press(field(), 'Enter', { shiftKey: true });
    expect(did.slice(1)).toEqual([['findNext', false], ['findNext', true]]);
  });

  it('says how many matches, and when there are none', () => {
    show();
    ui.search(true);
    type(field(), 'bud');
    press(field(), 'Enter'); // (without the wait)
    ui.changed.find({ current: 3, total: 12, searching: true, noText: false });
    expect(found()).toBe('3 of 12+');
    expect($('#say').textContent).toBe('');
    ui.changed.find({ current: 3, total: 12, searching: false, noText: false });
    expect(found()).toBe('3 of 12');
    expect($('#say').textContent).toBe('3 of 12 matches');
    ui.changed.find({ current: 0, total: 0, searching: false, noText: false });
    expect(found()).toBe('No matches');
    expect($('#say').textContent).toBe('No matches');
    ui.changed.find({ current: 0, total: 0, searching: false, noText: true });
    expect(found()).toBe('This file has no text to search. It may be a scan.');
    by('Close search').click();
    expect($('.find').hidden).toBe(true);
    expect(field().value).toBe('');
  });
});

describe('opening and password', () => {
  const cover = () => $('#cover').textContent;

  it('shows the spinner only after 300 ms', () => {
    ui.opening();
    vi.advanceTimersByTime(OPENING_AFTER_MS - 10);
    expect(cover()).toBe('');
    vi.advanceTimersByTime(20);
    expect(cover()).toContain('Opening...');
    show();
    expect(cover()).toBe('');
  });

  describe('a first page that takes long', () => {
    const why = () => document.querySelector('.long-wait');
    const slowly = () => vi.advanceTimersByTime(LONG_WAIT_AFTER_MS);

    it('says why after 5 s, in a line that was there all along', () => {
      ui.opening('pdf');
      vi.advanceTimersByTime(OPENING_AFTER_MS);
      const line = why()!;
      expect(line.textContent).toBe('This file has big pictures. It can take up to a minute.');
      expect(line.classList.contains('now')).toBe(false);
      vi.advanceTimersByTime(LONG_WAIT_AFTER_MS - OPENING_AFTER_MS - 10);
      expect(line.classList.contains('now')).toBe(false);
      expect($('#say').textContent).toBe('');
      vi.advanceTimersByTime(10);
      expect(why()).toBe(line);
      expect(line.classList.contains('now')).toBe(true);
      expect($('#say').textContent).toBe(line.textContent);
    });

    it('has its own words for a picture', () => {
      ui.opening('picture');
      slowly();
      expect(why()!.textContent).toBe('This picture is big. It can take a moment.');
    });

    it.each([
      ['the first page', () => show()],
      ['the question for the password', () => ui.password(false)],
      ['a failure', () => ui.failed()],
    ])('goes away with %s', (_what, then) => {
      ui.opening('pdf');
      vi.advanceTimersByTime(OPENING_AFTER_MS);
      then();
      slowly();
      expect(why()).toBeNull();
      expect($('#say').textContent).toBe('');
    });

    it('counts anew for another file, and after a password', () => {
      ui.opening('picture');
      slowly();
      ui.opening('pdf');
      vi.advanceTimersByTime(OPENING_AFTER_MS);
      expect(why()!.textContent).toContain('This file');
      expect(why()!.classList.contains('now')).toBe(false);
      ui.password(false);
      ui.opening(); // the password is tried
      slowly();
      expect(why()!.textContent).toContain('This file');
      expect(why()!.classList.contains('now')).toBe(true);
    });
  });

  it('asks, shows what was typed, and after a wrong one keeps it selected', () => {
    ui.opening();
    ui.password(false);
    expect($('h1').textContent).toBe('This PDF needs a password');
    expect(cover()).toContain('Ask the sender if you do not have it.');
    const input = $<HTMLInputElement>('#password');
    expect(document.activeElement).toBe(input);
    expect(input.type).toBe('password');
    by('Show password').click();
    expect(input.type).toBe('text');
    by('Hide password').click();
    expect(input.type).toBe('password');
    type(input, 'guess');
    $('form').dispatchEvent(new Event('submit', { cancelable: true }));
    expect(did).toEqual([['password', 'guess']]);
    ui.password(true);
    const again = $<HTMLInputElement>('#password');
    expect($('[role="alert"]').textContent).toBe('Wrong password. Try again.');
    expect(document.activeElement).toBe(again);
    expect(again.value.slice(again.selectionStart!, again.selectionEnd!)).toBe('guess');
  });
});

describe('"Copy"', () => {
  it('is offered only for selected text, and copies it', () => {
    show();
    const copy = vi.fn(() => true);
    document.execCommand = copy;
    const menu = () => $('.menu');
    const rightClick = () => $('#document').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(rightClick()).toBe(false);
    expect(menu().hidden).toBe(true);
    const select = vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'some words' } as Selection);
    rightClick();
    expect(menu().hidden).toBe(false);
    expect(menu().textContent).toBe('Copy');
    expect(rightClick()).toBe(true); // not prevented: main hears that the menu is open
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(menu().hidden).toBe(true);
    expect(document.activeElement).toBe($('#document'));
    rightClick();
    menu().querySelector('button')!.click();
    expect(copy).toHaveBeenCalledWith('copy');
    expect(menu().hidden).toBe(true);
    select.mockRestore();
  });
});
