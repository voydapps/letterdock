// @vitest-environment jsdom
// The attachment preview in the app window (DESIGN-SPEC 3.17): the chip and its menu, the bar and the states with their
// texts and delays, "close first", the strip for a toast, where the focus goes and what is said.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Host from '../../src/renderer/src/features/preview/PreviewHost';
import type * as Atts from '../../src/renderer/src/features/reading/Attachments';
import type * as Store from '../../src/renderer/src/store/preview';
import type * as Ui from '../../src/renderer/src/components/ui';
import type * as App from '../../src/renderer/src/store/ui';
import type * as Toasts from '../../src/renderer/src/store/toasts';
import type * as File from '../../src/renderer/src/features/reading/fileMode';
import { matchShortcut } from '../../src/renderer/src/lib/shortcuts';
import type { PreviewState } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: [string, unknown][] = [];
let listener: ((e: unknown) => void) | null = null;
let answers: Record<string, () => unknown> = {};
let resized: (() => void)[] = [];

(window as unknown as { api: unknown }).api = {
  invoke: async (channel: string, req: unknown) => {
    calls.push([channel, req]);
    return answers[channel]?.();
  },
  on: (f: (e: unknown) => void) => {
    listener = f;
    return () => (listener = null);
  },
};
vi.stubGlobal(
  'ResizeObserver',
  class {
    constructor(private f: () => void) {
      resized.push(f);
    }
    observe() {}
    disconnect() {
      resized = resized.filter((f) => f !== this.f);
    }
  },
);

type Mod = {
  host: typeof Host;
  atts: typeof Atts;
  store: typeof Store;
  ui: typeof Ui;
  app: typeof App;
  toasts: typeof Toasts;
  file: typeof File;
};
let m: Mod;
beforeAll(async () => {
  m = {
    host: await import('../../src/renderer/src/features/preview/PreviewHost'),
    atts: await import('../../src/renderer/src/features/reading/Attachments'),
    store: await import('../../src/renderer/src/store/preview'),
    ui: await import('../../src/renderer/src/components/ui'),
    app: await import('../../src/renderer/src/store/ui'),
    toasts: await import('../../src/renderer/src/store/toasts'),
    file: await import('../../src/renderer/src/features/reading/fileMode'),
  };
  await import('../../src/renderer/src/features/preview/PreviewLayer'); // (the lazy part, so that a test need not wait)
});

const LIST = [
  { id: 1, filename: 'budget.pdf', contentType: 'application/pdf', size: 245760, contentId: null, inline: false },
  { id: 2, filename: 'path.jpg', contentType: 'image/jpeg', size: 1024, contentId: null, inline: false },
  { id: 3, filename: 'list.xlsx', contentType: 'application/octet-stream', size: 1024, contentId: null, inline: false },
  { id: 4, filename: 'logo.svg', contentType: 'image/svg+xml', size: 1024, contentId: null, inline: false },
  { id: 5, filename: 'page.html', contentType: 'text/html', size: 1024, contentId: null, inline: false },
];

let root: Root;
let host: HTMLElement;
const el = <T extends HTMLElement = HTMLElement>(sel: string) => host.querySelector<T>(sel)!;
const chip = (id: number) => el<HTMLButtonElement>(`[data-att="${id}"]`);
const text = () => el('.pv-layer')?.textContent ?? '';
const spoken = () => el('.pv-layer [role="status"]').textContent;
const button = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('.pv-layer button')].find((b) => b.getAttribute('aria-label') === name || b.textContent === name);
const sent = (channel: string) => calls.filter(([c]) => c === channel);
const flush = () => act(async () => {});

async function mount(eml = false): Promise<void> {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const atts = createElement(m.atts.Attachments, { list: LIST as never, sender: eml ? null : 'Jane Cooper' });
  const body = eml ? createElement(m.file.FileModeContext.Provider, { value: { token: 't1' } as never }, atts) : atts;
  await act(async () => root.render(createElement(m.host.PreviewHost, null, body)));
}

const state = (over: Partial<PreviewState> = {}): PreviewState => ({
  id: 7, attachmentId: 1, filename: 'budget.pdf', kind: 'pdf', size: 245760, position: 1, count: 3, phase: 'shown',
  progress: null, problem: null, mailGone: false, canPrevious: false, canNext: true, canUse: true, ...over,
});
const say = (e: unknown) => act(async () => listener!(e));
/** The number the app gave to its last `preview.open`: main says it with every state. */
const opening = () => (sent('preview.open').at(-1)?.[1] as { opening: number } | undefined)?.opening;
const main = (over: Partial<PreviewState> = {}, of = opening()) => say({ type: 'preview:state', opening: of, state: state(over) });
const closed = (of = opening()) => say({ type: 'preview:state', opening: of, state: null });
const open = async (id = 1) => {
  await act(async () => chip(id).click());
  await flush();
};

beforeEach(async () => {
  answers = {};
  await mount();
  calls.length = 0; // (a page that starts says that it shows nothing)
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => m.store.closePreview());
  await act(async () => root.unmount());
  await new Promise((r) => setTimeout(r, m.store.FADE_OUT_MS + 20));
  m.store.usePreview.setState({ state: null, click: null, leaving: null });
  m.toasts.useToasts.setState({ items: [] });
  m.ui.useMenu.setState({ menu: null });
  m.app.useUi.setState({ commandBoxOpen: false, syncPopover: null as never });
  document.body.innerHTML = '';
});

describe('the chip', () => {
  it('says what a click does, for pictures and PDF files only', () => {
    expect(chip(1).getAttribute('aria-label')).toBe('Show budget.pdf, PDF, 240 KB');
    expect(chip(1).title).toBe('Show budget.pdf here');
    expect(chip(2).getAttribute('aria-label')).toBe('Show path.jpg, picture, 1 KB');
    expect(chip(1).querySelector('.peek')).not.toBeNull();
    for (const id of [3, 4, 5]) {
      expect(chip(id).getAttribute('aria-label')).toMatch(/^Open /);
      expect(chip(id).querySelector('.peek')).toBeNull();
    }
  });

  const labels = () => m.ui.useMenu.getState().menu!.items.map((i) => (i as { label: string }).label);
  const more = async (name: string) => act(async () => el<HTMLButtonElement>(`[aria-label="More for ${name}"]`).click());

  it('cuts a right-to-left name only before the extension', async () => {
    await open();
    await main({ filename: 'דוח תקציב 2027.pdf' });
    expect([...el('.pv-file .mid').children].map((c) => c.textContent)).toEqual(['דוח תקציב 2027', '.pdf']);
  });

  it('has a menu with "Show" first', async () => {
    await more('budget.pdf');
    expect(labels()).toEqual(['Show', 'Open in another program', 'Save as...', 'Copy file name']);
    await more('list.xlsx');
    expect(labels()).toEqual(['Open', 'Save as...', 'Copy file name']);
  });

  it('never offers another program for a .eml file', async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    await mount(true);
    await more('budget.pdf');
    expect(labels()).toEqual(['Show', 'Save as...', 'Copy file name']);
    await act(async () => m.ui.useMenu.setState({ menu: null }));
    await open();
    expect(sent('preview.open')).toEqual([['preview.open', { attachmentId: 1, token: 't1', opening: opening() }]]);
    await main();
    expect(button('Open in another program')).toBeUndefined();
    expect(el('.pv-meta').textContent).toBe('PDF · 240 KB');
    await say({ type: 'preview:key', combo: 'Ctrl+P' });
    expect(m.toasts.useToasts.getState().items.at(-1)!.message).toBe('To print, save the file first.');
    await main({ phase: 'problem', problem: { code: 'tooLarge', bytes: 81 * 1048576 }, canUse: true });
    expect(text()).toContain('81 MB. The limit is 50 MB. Save it to your PC.');
    await main({ phase: 'problem', problem: { code: 'gone' }, canUse: false });
    expect(text()).toContain('The mail file was closed or changed.');
  });
});

describe('the layer', () => {
  it('opens once, says where the view goes, makes the rest inert and takes the focus', async () => {
    await open();
    await open();
    expect(sent('preview.open')).toEqual([['preview.open', { attachmentId: 1, opening: opening() }]]);
    expect(sent('preview.layout')[0]![1]).toMatchObject({ y: 48, strip: 0 });
    expect(el('.pv-under').hasAttribute('inert')).toBe(true);
    expect('preview' in document.documentElement.dataset).toBe(true);
    expect(el('.pv-layer').getAttribute('aria-label')).toBe('File preview');
    expect(document.activeElement).toBe(button('Close preview'));
    await main();
    expect(el('.pv-file').textContent).toBe('budget.pdf');
    expect(el('.pv-meta').textContent).toBe('PDF · 240 KB · Jane Cooper');
    expect(el('.pv-count').textContent).toBe('1 of 3');
    expect(button('Previous file')!.disabled).toBe(true);
    expect(button('Next file')!.disabled).toBe(false);
    expect(spoken()).toBe('budget.pdf, 1 of 3');
    await main({ count: 1, canNext: false, mailGone: true });
    expect(el('.pv-nav')).toBeNull();
    expect(el('.pv-meta').textContent).toContain('Mail moved or deleted.');
  });

  it('shows "Downloading..." only after 300 ms, and says each quarter once', async () => {
    vi.useFakeTimers();
    await open();
    await main({ phase: 'downloading', canUse: false, progress: { received: 0, total: 4 * 1048576, slow: false } });
    await act(async () => vi.advanceTimersByTime(290));
    expect(text()).not.toContain('Downloading...');
    await act(async () => vi.advanceTimersByTime(20));
    expect(text()).toContain('Downloading...');
    await main({ phase: 'downloading', canUse: false, progress: { received: 2 * 1048576, total: 4 * 1048576, slow: true } });
    expect(text()).toContain('2 MB of 4 MB (50%)');
    expect(text()).toContain('The connection is slow.');
    expect(spoken()).toBe('Downloading, 50%');
    await main({ phase: 'downloading', canUse: false, progress: { received: 1048576, total: null, slow: false } });
    expect(el('[role="progressbar"]').getAttribute('aria-valuenow')).toBeNull();
    expect(button('Cancel')).toBeDefined();
    expect(button('Save as')!.disabled).toBe(true);
    await act(async () => button('Cancel')!.click());
    expect(sent('preview.close')).toHaveLength(1);
  });

  const problems: [PreviewState['problem'], string[], string[]][] = [
    [{ code: 'offline' }, ['You are offline', 'This file is not on your PC yet. Connect to the internet to see it.'], ['Try again']],
    [{ code: 'failed' }, ['Download failed', 'Letterdock could not download this file.'], ['Try again']],
    [{ code: 'diskFull' }, ['Your disk is full', 'Letterdock needs space to show this file. Free some space, then try again.'], ['Try again']],
    [{ code: 'gone' }, ['This file is no longer there', 'The message was moved or deleted before the file arrived.'], ['Close']],
    [{ code: 'cannotShow' }, ['This file cannot be shown', 'It may be damaged, or it is not really a PDF.'], ['Open in another program', 'Save as...']],
    [{ code: 'tooLarge', bytes: 81 * 1048576 }, ['This file is too large to show here', '81 MB. The limit is 50 MB. Open it in another program, or save it.'], ['Open in another program', 'Save as...']],
    [{ code: 'tooManyPixels', width: 12000, height: 9000 }, ['This file is too large to show here', '12000 × 9000 pixels. Open it in another program, or save it.'], ['Open in another program', 'Save as...']],
    [{ code: 'stopped' }, ['This file took too long', 'Letterdock stopped showing it. Your mail is fine.'], ['Try again', 'Open in another program', 'Save as...']],
  ];
  it.each(problems)('says the problem %o', async (problem, words, buttons) => {
    await open();
    await main({ phase: 'problem', problem });
    expect(el('.pv-state h2').textContent).toBe(words[0]);
    expect(el('.pv-state h2').getAttribute('role')).toBe('alert');
    expect(el('.pv-state p').textContent).toBe(words[1]);
    expect([...host.querySelectorAll('.pv-state button')].map((b) => b.textContent)).toEqual(buttons);
  });

  it('closes, tells main, ignores late states and puts the focus back on the chip', async () => {
    await open();
    await main();
    await act(async () => {
      button('Close preview')!.click();
    });
    expect(sent('preview.close')).toHaveLength(1);
    expect(el('.pv-under').hasAttribute('inert')).toBe(false);
    expect('preview' in document.documentElement.dataset).toBe(false);
    expect(document.activeElement).toBe(chip(1));
    expect(m.store.isPreviewOpen()).toBe(false);
  });

  it('follows main when main closes it, with the focus on the chip of the file shown last', async () => {
    await open();
    await main({ attachmentId: 2, filename: 'path.jpg', kind: 'picture' });
    await closed();
    expect(document.activeElement).toBe(chip(2));
    expect(sent('preview.close')).toHaveLength(0);
  });

  it.each([
    ['the command box', () => m.app.useUi.setState({ commandBoxOpen: true })],
    ['the sync popover', () => m.app.useUi.setState({ syncPopover: true as never })],
    ['the search box of the title bar', () => {
      const bar = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'titlebar' }));
      bar.innerHTML = '<div class="search"><input></div>';
      bar.querySelector('input')!.focus();
    }],
    ['a press on the search box, while its page has no focus yet', () => {
      const bar = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'titlebar' }));
      bar.innerHTML = '<div class="search"><input></div>';
      bar.querySelector('input')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    }],
    ['a menu', () => m.ui.useMenu.getState().open(1, 1, [])],
    ['a dialog, wherever it keeps its state', () => document.body.appendChild(Object.assign(document.createElement('div'), { className: 'modal' }))],
    ['files dragged over the window', () => window.dispatchEvent(Object.assign(new Event('dragenter'), { dataTransfer: { types: ['Files'] } }))],
  ])('closes first for %s', async (_what, show) => {
    await open();
    await main();
    await act(async () => {
      show();
      await new Promise((r) => setTimeout(r, 0)); // (the observer of the page tells a moment later)
    });
    expect(m.store.isPreviewOpen()).toBe(false);
    expect(sent('preview.close')).toHaveLength(1);
    expect(el('.pv-under').hasAttribute('inert')).toBe(false);
  });

  it('puts the focus on the mail when the chip is gone, and on the list when the mail is gone too', async () => {
    const page = document.body.appendChild(document.createElement('div'));
    page.innerHTML = '<div id="pane-list"><div role="listbox" tabindex="0"></div></div><div id="pane-reading"><div class="mbody">mail</div></div>';
    const gone = async () => {
      await open();
      await main();
      chip(1).removeAttribute('data-att');
      await closed();
    };
    await gone();
    expect(document.activeElement).toBe(page.querySelector('.mbody'));
    page.querySelector('#pane-reading')!.remove();
    host.querySelector('.achip-main')!.setAttribute('data-att', '1');
    await new Promise((r) => setTimeout(r, m.store.FADE_OUT_MS + 20));
    await act(async () => {});
    await gone();
    expect(document.activeElement).toBe(page.querySelector('[role="listbox"]'));
  });

  it('asks main to make room for a toast', async () => {
    const toasts = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'toasts' }));
    let height = 0;
    Object.defineProperty(toasts, 'offsetHeight', { get: () => height });
    await open();
    await main();
    expect(el('.pv-strip')).toBeNull();
    height = 44;
    await act(async () => resized.forEach((f) => f()));
    expect(sent('preview.layout').at(-1)![1]).toMatchObject({ strip: 60 });
    expect(el('.pv-strip').style.height).toBe('60px');
  });

  it('saves with Ctrl+S and says so; a cancelled dialog says nothing', async () => {
    await open();
    await main();
    answers['preview.saveAs'] = () => ({ saved: true });
    await say({ type: 'preview:key', combo: 'Ctrl+S' });
    await flush();
    expect(m.toasts.useToasts.getState().items.at(-1)!.message).toBe('Saved budget.pdf.');
    answers['preview.saveAs'] = () => ({ saved: false });
    m.toasts.useToasts.setState({ items: [] });
    await say({ type: 'preview:key', combo: 'Ctrl+S' });
    await flush();
    expect(m.toasts.useToasts.getState().items).toEqual([]);
    await say({ type: 'preview:key', combo: 'Ctrl+P' });
    expect(m.toasts.useToasts.getState().items.at(-1)!.message).toBe('To print, open it in another program.');
    await say({ type: 'preview:linkRefused' });
    expect(m.toasts.useToasts.getState().items.at(-1)!.message).toBe('Letterdock does not open this kind of link.');
  });

  it('gives F1 and Ctrl+/ back to the app when main has closed for them', async () => {
    const got: string[] = [];
    const onKey = (e: KeyboardEvent) => got.push(`${m.store.isPreviewOpen()} ${matchShortcut(e)?.id}`);
    window.addEventListener('keydown', onKey);
    for (const combo of ['F1', 'Ctrl+/']) {
      await open();
      await main();
      await closed();
      await say({ type: 'preview:key', combo });
    }
    window.removeEventListener('keydown', onKey);
    expect(got).toEqual(['false cheatsheet', 'false cheatsheet']);
  });

  it('keeps Tab inside: into the view at the ends of the bar, and back to the asked end', async () => {
    await open();
    await main();
    const tab = (shiftKey = false) => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })));
    await tab(true);
    expect(sent('preview.focus').at(-1)![1]).toEqual({ at: 'end', opening: opening() });
    button('Open in another program')!.focus();
    await tab();
    expect(sent('preview.focus').at(-1)![1]).toEqual({ at: 'start', opening: opening() });
    await say({ type: 'preview:focusBar', at: 'start' });
    expect(document.activeElement).toBe(button('Close preview'));
    await say({ type: 'preview:focusBar', at: 'end' });
    expect(document.activeElement).toBe(button('Open in another program'));
  });
});

/** Real clicks come one by one: React has drawn between them. */
const click = (e: HTMLElement) => act(async () => e.click());
const bar = () => (el('.pv-layer') && !el('.pv-layer').classList.contains('pv-leaving') ? el('.pv-file').textContent : null);

describe('every state belongs to one opening', () => {
  it('Close and at once another file: the late "closed" of the first does not take the bar of the second', async () => {
    await open();
    await main();
    const first = opening();
    await click(button('Close preview')!);
    await click(chip(2));
    await main({}, first); // on its way when the user closed it
    expect(bar()).toBe('path.jpg');
    await closed(first);
    expect(bar()).toBe('path.jpg');
    expect(m.store.isPreviewOpen()).toBe(true);
    await main({ attachmentId: 2, filename: 'path.jpg', kind: 'picture' });
    expect(el('.pv-meta').textContent).toContain('Picture');
    expect(el('.pv-under').hasAttribute('inert')).toBe(true);
    await click(button('Close preview')!);
    expect(sent('preview.close').at(-1)![1]).toEqual({ opening: opening() });
    expect(opening()).not.toBe(first);
  });

  it('both clicks before anything is drawn: the page under it is inert again and the focus is on Close', async () => {
    await open();
    await main();
    await act(async () => {
      button('Close preview')!.click();
      chip(1).click();
    });
    expect(bar()).toBe('budget.pdf');
    expect(el('.pv-under').hasAttribute('inert')).toBe(true);
    expect('preview' in document.documentElement.dataset).toBe(true);
    expect(document.activeElement).toBe(button('Close preview'));
  });

  it('another file without Close: the "closed" of the first is not for the second', async () => {
    await open();
    await main();
    const first = opening();
    await act(async () => m.store.openPreview(LIST[1]!, { sender: null, token: null }));
    await closed(first);
    expect(bar()).toBe('path.jpg');
    expect(sent('preview.close')).toEqual([]); // (main does that itself)
  });

  it('a state after our own Close: no layer comes back, and one close is enough', async () => {
    await open();
    await main();
    await click(button('Close preview')!);
    for (let i = 0; i < 5; i++) await main({ phase: 'downloading' });
    expect(bar()).toBeNull();
    expect(sent('preview.close')).toHaveLength(1);
  });

  it('an opening this page does not know (it loaded again): it tells main to close exactly that one', async () => {
    await main({}, 77);
    await main({}, 77);
    expect(bar()).toBeNull();
    expect(sent('preview.close')).toEqual([['preview.close', { opening: 77 }]]);
    await closed(77);
    // Also while another one is open: that stays.
    await open();
    await main();
    await main({}, 78);
    expect(sent('preview.close').at(-1)).toEqual(['preview.close', { opening: 78 }]);
    expect(bar()).toBe('budget.pdf');
  });

  it('a close that did not arrive is said again', async () => {
    answers['preview.close'] = () => Promise.reject({ code: 'INTERNAL', message: 'x' });
    await main({}, 77);
    await main({}, 77);
    expect(sent('preview.close')).toHaveLength(2);
  });

  it('a page that starts, or goes away, leaves no view behind', async () => {
    await act(async () => root.unmount());
    calls.length = 0;
    document.body.innerHTML = '';
    await mount();
    expect(sent('preview.close')).toEqual([['preview.close', { opening: null }]]);
    await open();
    await main();
    await act(async () => root.unmount());
    expect(sent('preview.close').at(-1)).toEqual(['preview.close', { opening: opening() }]);
    root = createRoot(host);
  });

  it('a late refusal of the first does not take the second', async () => {
    let refuse!: (e: unknown) => void;
    answers['preview.open'] = () => new Promise((_r, no) => (refuse = no));
    await open();
    await click(button('Close preview')!);
    delete answers['preview.open'];
    await click(chip(2));
    await act(async () => refuse({ code: 'INVALID_INPUT', message: 'Letterdock cannot show this type of file.' }));
    expect(bar()).toBe('path.jpg');
  });

  it('a refusal of the open one takes the layer away and says why', async () => {
    answers['preview.open'] = () => Promise.reject({ code: 'INVALID_INPUT', message: 'Letterdock cannot show this type of file.' });
    await open();
    expect(bar()).toBeNull();
    expect(m.toasts.useToasts.getState().items.at(-1)!.message).toBe('Letterdock cannot show this type of file.');
    expect(sent('preview.close')).toEqual([['preview.close', { opening: null }]]);
  });

  it('Next, Try again, Save as and the place of the view say which opening they mean', async () => {
    await open();
    await main();
    await click(button('Next file')!);
    await main({ phase: 'problem', problem: { code: 'stopped' } });
    await click(button('Try again')!);
    await click(button('Save as')!);
    await click(button('Open in another program')!);
    const of = opening();
    expect(sent('preview.step')).toEqual([['preview.step', { by: 1, opening: of }]]);
    expect(sent('preview.retry')).toEqual([['preview.retry', { opening: of }]]);
    expect(sent('preview.saveAs')).toEqual([['preview.saveAs', { opening: of }]]);
    expect(sent('preview.openWith')).toEqual([['preview.openWith', { opening: of }]]);
    for (const [, req] of sent('preview.layout')) expect(req).toMatchObject({ opening: of });
  });
});

describe('a held key', () => {
  const press = (key: string, repeat: boolean, at: Element = document.activeElement!) => {
    const e = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
    at.dispatchEvent(e);
    return e.defaultPrevented;
  };
  it.each(['Enter', ' '])('%j opens or closes once: its repeats do nothing on the chip and in the bar', async (key) => {
    chip(1).focus();
    expect(press(key, false)).toBe(false);
    await open(); // (what the key does on a button; jsdom makes no click of it)
    expect(document.activeElement).toBe(button('Close preview'));
    expect(press(key, true)).toBe(true);
    await main({ phase: 'problem', problem: { code: 'failed' } });
    expect(press(key, true, button('Try again')!)).toBe(true);
    expect(press(key, false)).toBe(false); // pressed again: it counts
    await click(button('Close preview')!);
    expect(document.activeElement).toBe(chip(1));
    expect(press(key, true)).toBe(true);
    // Wherever the focus goes while it is held.
    const list = document.body.appendChild(Object.assign(document.createElement('div'), { tabIndex: 0 }));
    expect(press(key, true, list)).toBe(true);
    expect(press(key, false, list)).toBe(false);
    expect(press(key, true, list)).toBe(false); // its own hold
  });
  it('leaves the other keys alone', () => {
    expect(press('ArrowDown', true, chip(1))).toBe(false);
    expect(press('Tab', true, chip(1))).toBe(false);
  });
});
