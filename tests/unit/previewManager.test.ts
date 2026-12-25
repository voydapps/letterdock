// Everything the preview decides, without Electron: a fake window, a fake view, a fake engine (DESIGN-SPEC 3.17).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PreviewManager, SLOW_AFTER_MS, type HostWindow, type PreviewDeps, type ViewEvents } from '../../src/main/preview/manager';
import { FIRST_PAGE_MS, HELPERS_LIMIT_MB, SILENT_MS, VIEW_LIMIT_MB } from '../../src/main/preview/watchdog';
import { AppException, DISK_FULL_TEXT } from '../../src/shared/errors';
import type { AppEvent, PreviewState } from '../../src/shared/ipc';
import type { PreviewCommand, PreviewSignal } from '../../src/shared/previewChannel';
import { PREVIEW_MAX_BYTES } from '../../src/shared/previewTypes';

const PDF = new TextEncoder().encode('%PDF-1.7 one page');
const FILES = [
  { id: 1, filename: 'budget.pdf', size: PDF.length },
  { id: 2, filename: 'notes.txt', size: 5 },
  { id: 3, filename: 'photo.png', size: 100 },
  { id: 4, filename: 'big.pdf', size: PREVIEW_MAX_BYTES + 1 },
];
const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

interface FakeView {
  on: ViewEvents;
  sent: PreviewCommand[];
  bounds: unknown[];
  destroyed: number;
  focused: number;
  offered: PreviewCommand;
}

let content: Record<number, Uint8Array>;
/** What the engine does for an attachment: undefined = gives it at once. */
let engineDoes: ((id: number) => Promise<never>) | undefined;
let folderId: number;
/** The mail was stored again: its files have numbers that are this much higher. */
let moved: number;
let progress: { received: number; total: number | null } | null;
let listFails: unknown;
let answersPing: boolean;
let views: FakeView[];
let events: AppEvent[];
let order: string[];
let released: string[];
let given: string[];
let gone: () => void;
let unwatched: number;
let viewMb: number;
let helpersMb: number;
let online: boolean;
let known: boolean;
let deps: PreviewDeps;
let m: PreviewManager;
let win: HostWindow & { full: boolean; able: boolean; focused: number };

beforeEach(() => {
  vi.useFakeTimers();
  content = { 1: PDF, 3: png(100, 80) };
  engineDoes = undefined;
  progress = null;
  folderId = 70;
  moved = 0;
  listFails = undefined;
  answersPing = true;
  [views, events, order, released, given] = [[], [], [], [], []];
  unwatched = 0;
  viewMb = 100;
  helpersMb = 0;
  online = known = true;
  win = {
    id: 9,
    full: false,
    able: true,
    focused: 0,
    isDestroyed: () => false,
    isFocused: () => true,
    isMinimized: () => false,
    getContentSize: () => [1000, 800],
    isFullScreen: () => win.full,
    setFullScreen: (on) => void (win.full = on),
    isFullScreenable: () => win.able,
    setFullScreenable: (on) => void (win.able = on),
    webContents: {
      send: (_c, e) => {
        events.push(e);
        if (e.type === 'preview:state') order.push(e.state ? e.state.phase : 'closed');
      },
      getZoomFactor: () => 1,
      focus: () => void win.focused++,
    },
  };
  deps = {
    engine: {
      request: ((channel: string, p: { attachmentId: number; messageId?: number; hold: string; token?: string }) => {
        if (channel === 'preview.list' && !p.token && p.messageId === undefined && !FILES.some((f) => f.id + moved === p.attachmentId)) return Promise.reject(new AppException('NOT_FOUND', 'x'));
        if (channel === 'preview.list') return listFails ? Promise.reject(listFails as Error) : Promise.resolve({ messageId: p.token ? null : 50, accountId: p.token ? null : 'acc', folderId: p.token ? null : folderId, files: FILES.map((f) => ({ ...f, id: f.id + moved })) });
        if (channel === 'preview.progress') return Promise.resolve(progress);
        if (channel === 'preview.cancel') return released.push(p.hold), order.push('released'), Promise.resolve();
        const id = p.attachmentId - moved;
        const data = content[id];
        if (!data) return Promise.reject(new AppException('NOT_FOUND', 'x'));
        if (channel === 'eml.attachment') return Promise.resolve({ filename: 'budget.pdf', data });
        given.push(p.hold);
        return engineDoes?.(id) ?? Promise.resolve({ path: `C:\\cache\\${id}`, filename: FILES.find((f) => f.id === id)!.filename, size: data.length, contentType: '' });
      }) as PreviewDeps['engine']['request'],
    },
    createView: (_w, o, on) => {
      const v: FakeView = { on, sent: [], bounds: [o.bounds], destroyed: 0, focused: 0, offered: o.first('/file/x') };
      views.push(v);
      order.push('view');
      return {
        send: (c) => {
          v.sent.push(c);
          if (c.do === 'ping' && answersPing) v.on.signal({ name: 'pong', value: String(c.n) });
        },
        setBounds: (b) => v.bounds.push(b),
        setBackground: () => undefined,
        focus: () => v.focused++,
        memory: () => ({ viewMb, graphicsMb: 10, helpersMb }),
        destroy: () => (v.destroyed++, order.push('view gone')),
      };
    },
    watchWindow: (_w, on) => ((gone = on.gone), () => unwatched++),
    isMain: () => true,
    online: () => online,
    look: () => ({ dark: false, accent: null }),
    saveFile: vi.fn(async () => true),
    openFile: vi.fn(async () => undefined),
    askLink: vi.fn(async () => known),
    log: { info: vi.fn(), warn: vi.fn() } as never,
  };
  m = new PreviewManager(deps);
});
afterEach(() => {
  m.closeAll('test');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<object>()),
  open: async (path: string) => ({
    read: async (b: Uint8Array, _o: number, n: number, at: number) => {
      const part = content[Number(path.split('\\').pop())]!.subarray(at, at + n);
      b.set(part);
      return { bytesRead: part.length };
    },
    close: async () => undefined,
  }),
}));

const state = (): PreviewState | null => events.filter((e) => e.type === 'preview:state').at(-1)!.state;
const settle = () => vi.advanceTimersByTimeAsync(0);
const say = (name: PreviewSignal['name'], value = '') => views.at(-1)!.on.signal({ name, value });
const k = (key: string, o: object = {}) => ({ type: 'keyDown', key, control: false, shift: false, alt: false, meta: false, ...o });
const show = async (id = 1, token?: string) => {
  await m.open(win, { attachmentId: id, ...(token ? { token } : {}) });
  await settle();
  if (views.length) say('painted');
  return views.at(-1)!;
};
const last = () => views.at(-1)!;

describe('opening', () => {
  it('gets the file, then makes the view, then says when it is there', async () => {
    const v = await show();
    expect(order).toEqual(['downloading', 'downloading', 'view', 'opening', 'shown']);
    expect(state()).toMatchObject({ attachmentId: 1, filename: 'budget.pdf', kind: 'pdf', position: 1, count: 3, canPrevious: false, canNext: true, canUse: true, mailGone: false });
    expect(v.offered).toMatchObject({ do: 'show', kind: 'pdf', type: 'application/pdf', name: 'budget.pdf', size: PDF.length, file: '/file/x' });
    expect(v.focused).toBe(1);
    expect(released).toEqual([]);
  });
  it('the content decides, not the name; and nothing that is none of the five kinds gets a view', async () => {
    content[1] = png(10, 10);
    expect((await show()).offered).toMatchObject({ kind: 'picture', type: 'image/png' });
    expect(state()!.kind).toBe('picture');
    views.length = 0;
    content[1] = new TextEncoder().encode('<svg onload=alert(1)>');
    await show();
    expect(views).toEqual([]);
    expect(state()).toMatchObject({ phase: 'problem', problem: { code: 'cannotShow' }, canUse: true });
    expect(released.length).toBe(2);
  });
  it('a file without a preview is refused', async () => {
    await expect(m.open(win, { attachmentId: 2 })).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
    expect(m.isOpen(win)).toBe(false);
    expect(state()).toBeNull();
  });
  it('too large: said before anything is downloaded; too many pixels: before anything is decoded', async () => {
    await show(4);
    expect(state()).toMatchObject({ phase: 'problem', problem: { code: 'tooLarge', bytes: PREVIEW_MAX_BYTES + 1 }, canUse: true });
    expect(given).toEqual([]);
    content[3] = png(12_000, 9000);
    await show(3);
    expect(state()).toMatchObject({ problem: { code: 'tooManyPixels', width: 12_000, height: 9000 } });
    expect(views).toEqual([]);
  });
  it('a second one replaces the first', async () => {
    const one = await show();
    const two = await show(3);
    expect([one.destroyed, two.destroyed]).toEqual([1, 0]);
    expect(released).toEqual([given[0]]);
    one.on.signal({ name: 'failed', value: '' }); // a late word of the old page
    one.on.gone('crashed');
    expect(state()!.phase).toBe('shown');
  });
});

describe('downloading', () => {
  const never = () => (engineDoes = () => new Promise<never>(() => undefined));
  it('progress; slow after 30 s without a byte, and not slow when it moves again', async () => {
    never();
    await show();
    progress = { received: 10, total: 100 };
    await vi.advanceTimersByTimeAsync(600);
    expect(state()!.progress).toEqual({ received: 10, total: 100, slow: false });
    await vi.advanceTimersByTimeAsync(SLOW_AFTER_MS);
    expect(state()!.progress).toMatchObject({ received: 10, slow: true });
    progress = { received: 20, total: 100 };
    await vi.advanceTimersByTimeAsync(600);
    expect(state()!.progress).toMatchObject({ received: 20, slow: false });
    m.close(win);
    expect(state()).toBeNull();
    await settle();
    expect(released).toEqual(given);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state()).toBeNull();
  });
  it('closed before the file came: it is let go when it comes, and no view is made', async () => {
    let come!: (v: never) => void;
    engineDoes = () => new Promise<never>((r) => (come = r));
    await show();
    m.close(win);
    expect(state()).toBeNull();
    come({ path: 'C:\\cache\\1', filename: 'budget.pdf', size: 1 } as never);
    await settle();
    expect(views).toEqual([]);
    expect(released).toEqual(given);
  });
  it.each([
    [new AppException('HOST_UNREACHABLE', 'x'), false, 'offline'],
    [new AppException('HOST_UNREACHABLE', 'x'), true, 'failed'],
    [new AppException('TIMEOUT', 'x'), true, 'failed'],
    [new AppException('NOT_FOUND', 'x'), true, 'gone'],
    [new AppException('NOT_FOUND', 'being moved', { retryable: true }), true, 'failed'],
    [new AppException('DB_ERROR', DISK_FULL_TEXT), true, 'diskFull'],
    [new Error('?'), true, 'failed'],
  ])('error %#: %s', async (e, isOnline, code) => {
    online = isOnline;
    engineDoes = () => Promise.reject(e);
    await show();
    expect(state()).toMatchObject({ phase: 'problem', problem: { code }, canUse: false });
    expect(released).toEqual(given);
    engineDoes = undefined;
    m.of(win)!.retry();
    await settle();
    expect(state()!.phase).toBe('opening');
  });
  it('offline: tries again by itself when the account is back', async () => {
    online = false;
    engineDoes = () => Promise.reject(new AppException('HOST_UNREACHABLE', 'x'));
    await show();
    engineDoes = undefined;
    m.engineEvent({ type: 'account:status', status: { accountId: 'other', state: 'online' } } as never);
    await settle();
    expect(views).toEqual([]);
    m.engineEvent({ type: 'account:status', status: { accountId: 'acc', state: 'online' } } as never);
    await settle();
    expect(views.length).toBe(1);
  });
  it('the list cannot be read (the mail is gone)', async () => {
    listFails = new AppException('NOT_FOUND', 'x');
    await show();
    expect(state()).toMatchObject({ phase: 'problem', problem: { code: 'gone' } });
  });
});

describe('files dragged over the page', () => {
  it('closes the preview of the main window, so that its .eml drop shows', async () => {
    const v = await show();
    say('drag');
    expect(v.destroyed).toBe(1);
    expect(state()).toBeNull();
  });
});

describe('every way out: the view first and at once, then the file, one time each', () => {
  const ways: Record<string, (v: FakeView) => unknown> = {
    'Close button': () => m.close(win),
    'Esc in the app window': () => m.key(win, k('Escape')),
    'Esc in the page': (v) => v.on.key(k('Escape')),
    'Ctrl+W in the page': (v) => v.on.key(k('w', { control: true })),
    'the page crashed': (v) => v.on.gone('crashed'),
    'the page says it failed': () => say('failed'),
    'the engine started again': () => m.engineEvent({ type: 'engine:restarted' }),
    'window closed, hidden, reloaded or crashed': () => gone(),
    'quit': () => m.closeAll('quit'),
    'another file of the mail': () => m.of(win)!.step(1),
    'the page hangs': () => ((answersPing = false), vi.advanceTimersByTime(SILENT_MS + 2500)),
  };
  it.each(Object.keys(ways))('%s', async (name) => {
    const v = await show();
    const hold = given[0]!;
    order.length = 0;
    win.focused = 0;
    ways[name]!(v);
    // Synchronously: nobody was waited for.
    expect(v.destroyed).toBe(1);
    expect(order.slice(0, 2)).toEqual(['view gone', 'released']);
    expect(released).toEqual([hold]);
    expect(win.focused).toBe(1); // the page that had the keys is gone: the window gets them
    m.close(win);
    m.close(win);
    gone();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(v.destroyed).toBe(1);
    expect(released.filter((h) => h === hold)).toEqual([hold]);
    expect(new Set(released)).toEqual(new Set(given));
    expect(unwatched).toBe(1);
    expect(state()).toBeNull();
  });
  it('the account was removed', async () => {
    const v = await show();
    m.engineEvent({ type: 'accounts:changed' } as never); // (another account changed)
    await settle();
    expect(v.destroyed).toBe(0);
    listFails = new AppException('NOT_FOUND', 'x');
    m.engineEvent({ type: 'accounts:changed' } as never);
    await settle();
    expect([v.destroyed, released, state()]).toEqual([1, given, null]);
  });
  it('no first page after 45 s: stopped, and "Try again" works', async () => {
    await m.open(win, { attachmentId: 1 });
    await settle();
    await vi.advanceTimersByTimeAsync(FIRST_PAGE_MS + 500);
    expect(state()).toMatchObject({ phase: 'problem', problem: { code: 'stopped' }, canUse: true });
    expect(released).toEqual(given);
    m.of(win)!.retry();
    await settle();
    expect(views.length).toBe(2);
  });
  it.each(['in the page', 'in main'])('too much memory %s: stopped at once, "cannot be shown"', async (where) => {
    const v = await show();
    if (where === 'in main') helpersMb = HELPERS_LIMIT_MB + 1;
    else viewMb = VIEW_LIMIT_MB + 1;
    await vi.advanceTimersByTimeAsync(500);
    expect(v.destroyed).toBe(1);
    expect(state()).toMatchObject({ phase: 'problem', problem: { code: 'cannotShow' }, canUse: true });
    expect(released).toEqual(given);
  });
  it('making the view fails: said, and nothing is kept', async () => {
    deps.createView = () => {
      throw new Error('no view');
    };
    m = new PreviewManager(deps);
    await show().catch(() => undefined);
    expect(state()).toMatchObject({ problem: { code: 'cannotShow' } });
    expect(released).toEqual(given);
  });
});

describe('Esc', () => {
  it('closes the search first, the preview second', async () => {
    const v = await show();
    say('search', '1');
    v.on.key(k('Escape'));
    expect(v.sent.at(-1)).toEqual({ do: 'closeSearch' });
    expect(m.isOpen(win)).toBe(true);
    v.on.key(k('Escape'));
    expect(m.isOpen(win)).toBe(false);
  });
  it('a page that keeps saying "the search is open" cannot stop the second one', async () => {
    const v = await show();
    for (let i = 0; i < 100; i++) say('search', '1');
    v.on.key(k('Escape'));
    for (let i = 0; i < 100; i++) {
      say('search', '0');
      say('search', '1');
    }
    v.on.key(k('Escape'));
    expect(m.isOpen(win)).toBe(false);
  });
  it('after the user did something in the page, a new search counts again', async () => {
    const v = await show();
    say('search', '1');
    v.on.key(k('Escape'));
    v.on.key(k('f', { control: true }));
    say('search', '1');
    v.on.key(k('Escape'));
    expect(m.isOpen(win)).toBe(true);
  });
  /** A real right click, and the page did not prevent the menu. */
  const rightClick = (v: FakeView) => (v.on.click(true), v.on.menu());
  it('with the menu "Copy" open: the page gets the first one, the second closes the preview', async () => {
    const v = await show();
    rightClick(v);
    expect(v.on.key(k('Escape'))).toBe(false); // (the menu closes itself with it)
    expect(m.isOpen(win)).toBe(true);
    expect(v.on.key(k('Escape', { isAutoRepeat: true }))).toBe(true); // still held
    expect(m.isOpen(win)).toBe(true);
    expect(v.on.key(k('Escape'))).toBe(true);
    expect(m.isOpen(win)).toBe(false);
  });
  it('the same with the menu key and Shift+F10', async () => {
    for (const key of [k('ContextMenu'), k('F10', { shift: true })]) {
      const v = await show();
      v.on.key(key);
      v.on.menu();
      expect(v.on.key(k('Escape'))).toBe(false);
      v.on.key(k('Escape'));
      expect(m.isOpen(win)).toBe(false);
    }
  });
  it('the page alone cannot get an Esc, and one right click gives it one Esc, whatever it says', async () => {
    let v = await show();
    for (let i = 0; i < 100; i++) v.on.menu();
    v.on.key(k('Escape'));
    expect(m.isOpen(win)).toBe(false);
    v = await show();
    rightClick(v);
    v.on.key(k('Escape'));
    for (let i = 0; i < 100; i++) {
      v.on.menu();
      say('search', '0');
      say('search', '1');
    }
    v.on.key(k('Escape'));
    expect(m.isOpen(win)).toBe(false);
  });
  it('closes the preview when the menu is not open (any more), and from the app window', async () => {
    const after: Record<string, (v: FakeView) => void> = {
      'no menu came': (v) => v.on.click(true),
      'another click': (v) => (rightClick(v), v.on.click(false)),
      'a key': (v) => (rightClick(v), v.on.key(k('ArrowDown'))),
      'the wheel, or another window': (v) => (rightClick(v), v.on.menuGone()),
    };
    for (const [what, act] of Object.entries(after)) {
      const v = await show();
      act(v);
      v.on.key(k('Escape'));
      expect(m.isOpen(win), what).toBe(false);
    }
    rightClick(await show());
    expect(m.key(win, k('Escape'))).toBe(true);
    expect(m.isOpen(win)).toBe(false);
  });
  it('a held Esc does not go on to the window behind', async () => {
    await show();
    expect(m.key(win, k('Escape'))).toBe(true);
    expect(m.key(win, k('Escape', { isAutoRepeat: true }))).toBe(true); // still held: swallowed
    expect(m.key(win, k('Escape'))).toBe(false); // pressed again: for the window
    const v = await show();
    v.on.key(k('Escape')); // the same when the page had the focus
    expect(m.key(win, k('Escape', { isAutoRepeat: true }))).toBe(true);
    expect(m.key(win, { ...k('Escape'), type: 'keyUp' })).toBe(false);
    expect(m.key(win, k('Escape', { isAutoRepeat: true }))).toBe(false);
  });
});

describe('full screen', () => {
  it('cannot be entered while a preview is open, and is as before afterwards', async () => {
    const v = await show();
    expect(win.able).toBe(false);
    expect([m.key(win, k('F11')), v.on.key(k('F11'))]).toEqual([true, true]);
    expect(win.full).toBe(false);
    m.close(win);
    expect(win.able).toBe(true);
    expect(m.key(win, k('F11'))).toBe(false);
  });
  it('a window that is in it may leave', async () => {
    win.full = true;
    const v = await show();
    expect(win.able).toBe(true); // (else Windows could not leave it)
    v.on.key(k('F11'));
    expect(win.full).toBe(false);
  });
});

describe('a page that lies', () => {
  it('links and steps only shortly after the user did something, one at a time', async () => {
    const v = await show();
    vi.setSystemTime(Date.now() + 60_000);
    say('link', 'https://a.example/');
    expect(deps.askLink).not.toHaveBeenCalled();
    v.on.click(false);
    say('link', 'https://a.example/');
    say('link', 'https://b.example/');
    expect(deps.askLink).toHaveBeenCalledTimes(1);
    expect(deps.askLink).toHaveBeenCalledWith(win, 'https://a.example/', 'budget.pdf');
    await settle();
    say('link', 'https://c.example/'); // the click is used up
    expect(deps.askLink).toHaveBeenCalledTimes(1);
    v.on.click(false);
    say('step', 'next'); // not for a PDF
    expect(state()!.attachmentId).toBe(1);
  });
  it('a link of another kind: a toast', async () => {
    known = false;
    const v = await show();
    v.on.click(false);
    say('link', 'file:///C:/x');
    await settle();
    expect(events.at(-1)).toEqual({ type: 'preview:linkRefused' });
  });
  it('cannot stop the clock for ever with "password"', async () => {
    await m.open(win, { attachmentId: 1 });
    await settle();
    for (let i = 0; i < 300; i++) {
      say('password', '1');
      say('password', '0');
    }
    expect(state()).toMatchObject({ phase: 'problem' });
  });
  it('"password" after the first page is not believed', async () => {
    await show();
    say('password', '1');
    expect(state()!.phase).toBe('shown');
  });
  it('the focus only comes back when the user moved it', async () => {
    const v = await show();
    vi.setSystemTime(Date.now() + 60_000);
    say('leave', 'end');
    expect(win.focused).toBe(0);
    v.on.key(k('Tab'));
    say('leave', 'end');
    expect(win.focused).toBe(1);
    expect(events.at(-1)).toEqual({ type: 'preview:focusBar', at: 'start' });
  });
});

describe('the other files, and what happens to the mail', () => {
  it('goes through the files that can be shown, and stops at the ends', async () => {
    const v = await show();
    v.on.key(k('ArrowRight', { control: true }));
    await settle();
    say('painted');
    expect(state()).toMatchObject({ attachmentId: 3, position: 2, count: 3, kind: 'picture' });
    last().on.key(k('ArrowRight'));
    say('step', 'next');
    await settle();
    expect(state()).toMatchObject({ attachmentId: 4, position: 3, canNext: false, phase: 'problem' });
    m.key(win, k('ArrowRight', { control: true }));
    expect(state()!.attachmentId).toBe(4);
    m.key(win, k('ArrowLeft', { control: true, isAutoRepeat: true }));
    expect(state()!.attachmentId).toBe(4);
  });
  it('the mail is stored again while its file is open: it is not gone, and the other files are found', async () => {
    const v = await show();
    moved = 100;
    m.engineEvent({ type: 'messages:changed', folderIds: [70], added: [], updated: [50], removed: [] } as never);
    await settle();
    expect(state()).toMatchObject({ phase: 'shown', mailGone: false, attachmentId: 101, canNext: true });
    m.engineEvent({ type: 'accounts:changed' } as never);
    await settle();
    expect(state()).toMatchObject({ phase: 'shown' });
    moved = 200; // (and nobody said so)
    v.on.key(k('ArrowRight', { control: true }));
    await settle();
    expect(state()).toMatchObject({ phase: 'opening', attachmentId: 203, position: 2 });
  });
  it('the mail is moved while its file is open: the file stays, Save as works, no other files', async () => {
    const v = await show();
    m.engineEvent({ type: 'messages:changed', updated: [], added: [], removed: [49] } as never);
    expect(state()!.mailGone).toBe(false);
    m.engineEvent({ type: 'messages:changed', updated: [], added: [], removed: [50] } as never);
    expect(state()).toMatchObject({ phase: 'shown', mailGone: true, canNext: false, canPrevious: false, canUse: true });
    expect(v.destroyed).toBe(0);
    await m.of(win)!.use('save');
    expect(deps.saveFile).toHaveBeenCalled();
    v.on.key(k('ArrowRight', { control: true }));
    expect(state()!.attachmentId).toBe(1);
  });
  it('moved on this PC (the mail keeps its number): the same; an undo brings it back; read or flagged is nothing', async () => {
    await show();
    const changed = async (o: object) => (m.engineEvent({ type: 'messages:changed', folderIds: [], added: [], updated: [], removed: [], ...o }), settle());
    await changed({ updated: [50] });
    expect(state()!.mailGone).toBe(false);
    folderId = 71;
    await changed({ updated: [50] });
    expect(state()).toMatchObject({ mailGone: true, canNext: false });
    folderId = 70;
    await changed({ added: [50] });
    expect(state()).toMatchObject({ mailGone: false, canNext: true });
  });
  it('the mail is moved before the file came: gone', async () => {
    engineDoes = () => new Promise<never>(() => undefined);
    await show();
    m.engineEvent({ type: 'messages:changed', updated: [], added: [], removed: [50] } as never);
    expect(state()).toMatchObject({ phase: 'problem', problem: { code: 'gone' } });
    await settle();
    expect(released).toEqual(given);
  });
});

describe('Save as and Open in another program', () => {
  it('keeps the file while the dialog is open, also when the preview is closed meanwhile', async () => {
    let answer!: (v: boolean) => void;
    deps.saveFile = () => new Promise((r) => (answer = r));
    m = new PreviewManager(deps);
    await show();
    const saving = m.of(win)!.use('save');
    m.close(win);
    expect(released).toEqual([]);
    answer(true);
    await expect(saving).resolves.toBe(true);
    expect(released).toEqual(given);
  });
  it('a file that is too large to show is downloaded only now', async () => {
    content[4] = PDF;
    await show(4);
    expect(given).toEqual([]);
    order.length = 0;
    await m.of(win)!.use('open');
    expect(deps.openFile).toHaveBeenCalled();
    expect(order.filter((x) => x !== 'released')).toEqual(['downloading', 'problem']);
    expect(state()).toMatchObject({ problem: { code: 'tooLarge', bytes: PREVIEW_MAX_BYTES + 1 }, canUse: true });
    expect(released).toEqual(given);
  });
  it('not while there is no file', async () => {
    engineDoes = () => Promise.reject(new AppException('TIMEOUT', 'x'));
    await show();
    await expect(m.of(win)!.use('save')).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
  });
});

describe('a message from an .eml file', () => {
  it('the bytes stay in memory and are gone after closing; no other program, no "moved"', async () => {
    const v = await show(1, 'token-1234');
    expect(v.offered).toMatchObject({ size: PDF.length });
    expect(given).toEqual([]);
    await expect(m.of(win)!.use('open')).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
    await m.of(win)!.use('save');
    const file = vi.mocked(deps.saveFile).mock.calls[0]![1];
    expect(file.path).toBeUndefined();
    expect(file.data).toEqual(PDF);
    m.engineEvent({ type: 'messages:changed', updated: [], added: [], removed: [50] } as never);
    expect(state()!.mailGone).toBe(false);
    m.close(win);
    expect(() => file.data).toThrow();
  });
});

describe('place and look', () => {
  it('follows the window at once; a toast makes the view shorter and the page is told first', async () => {
    const v = await show();
    m.of(win)!.layout({ x: 0, y: 84, width: 1000, height: 690 }, 0);
    expect(v.bounds.at(-1)).toEqual({ x: 0, y: 84, width: 1000, height: 690 });
    m.of(win)!.layout({ x: 0, y: 84, width: 1000, height: 690 }, 60);
    expect(v.bounds.at(-1)).toEqual({ x: 0, y: 84, width: 1000, height: 630 });
    expect(v.sent.at(-1)).toEqual({ do: 'strip', height: 60 });
  });
  it('the next file gets the same place, and the colours follow', async () => {
    await show();
    m.of(win)!.layout({ x: 0, y: 120, width: 1000, height: 600 }, 0);
    m.of(win)!.step(1);
    await settle();
    expect(last().bounds[0]).toEqual({ x: 0, y: 120, width: 1000, height: 600 });
    m.lookChanged();
    expect(last().sent.at(-1)).toMatchObject({ do: 'look' });
  });
});

describe('every state says which opening it is about, and a call for another one does nothing', () => {
  const openings = () => events.flatMap((e) => (e.type === 'preview:state' ? [e.opening] : []));
  const openAs = async (opening: number, id = 1) => {
    await m.open(win, { attachmentId: id }, opening);
    await settle();
    say('painted');
  };
  it('from the first state to the last, through problems, a crash, "Try again" and the next file', async () => {
    engineDoes = () => Promise.reject(new AppException('TIMEOUT', 'x'));
    await m.open(win, { attachmentId: 1 }, 41);
    await settle();
    expect(state()!.problem!.code).toBe('failed');
    engineDoes = undefined;
    m.of(win, 41)!.retry();
    await settle();
    last().on.gone('crashed');
    m.of(win, 41)!.step(1);
    await settle();
    m.engineEvent({ type: 'engine:restarted' });
    expect(state()).toBeNull();
    expect(new Set(openings())).toEqual(new Set([41]));
  });
  it('the next one: the "closed" of the old one says the old number', async () => {
    await openAs(41);
    events.length = 0;
    await openAs(42, 3);
    expect(events[0]).toEqual({ type: 'preview:state', opening: 41, state: null });
    expect(new Set(openings().slice(1))).toEqual(new Set([42]));
  });
  it('Close, Next, "Try again" and the rest for a file that is not on screen any more', async () => {
    await openAs(41);
    await openAs(42);
    m.close(win, 'button', 41);
    expect([m.of(win, 41), last().destroyed]).toEqual([null, 0]);
    m.close(win, 'button', 42);
    expect(last().destroyed).toBe(1);
    await openAs(43);
    m.close(win, 'button', null); // a page that has just started: whatever is there
    expect([m.isOpen(win), last().destroyed]).toEqual([false, 1]);
  });
  it('two windows with the same number do not touch each other', async () => {
    const other = { ...win, id: 10 };
    await openAs(41);
    await m.open(other, { attachmentId: 3 }, 41);
    await settle();
    m.close(win, 'button', 41);
    expect([m.isOpen(win), m.isOpen(other)]).toEqual([false, true]);
    m.close(other);
  });
});
