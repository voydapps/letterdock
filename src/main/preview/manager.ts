// The preview of an attachment (DESIGN-SPEC 3.17), one per window. This file decides everything: when a view exists,
// what the keys do, what happens when something goes wrong. Electron itself is behind `HostWindow` and `ViewPort`
// (viewHost.ts), so all of it is tested without a window.
//
// Two rules hold everywhere:
//  - `endFile` takes the view away first and waits for nobody: not for the page, not for the engine. Everything that
//    ends a preview goes through it, so the file is let go of exactly once.
//  - After every `await` the file may be another one, or the preview may be closed: `now()` tells.
import { AppException, toAppError } from '../../shared/errors';
import { displayFileName } from '../../shared/fileName';
import type { PreviewList } from '../../shared/internal';
import type { AppEvent, PreviewProblem, PreviewProblemCode, PreviewState } from '../../shared/ipc';
import type { PreviewCommand, PreviewLook, PreviewSignal } from '../../shared/previewChannel';
import { PREVIEW_MAX_BYTES, PREVIEW_MAX_PIXELS, previewKind, type PreviewKind } from '../../shared/previewTypes';
import type { Logger } from '../logger';
import { KEEP_FREE_TOP, toBounds, toInsets, type Insets, type Rect } from './bounds';
import { checkFile } from './fileCheck';
import { previewKey, type KeyInput } from './keys';
import { getFile, listFiles, problemOf, type EngineCalls, type HeldFile, type PreviewSource } from './source';
import { PreviewWatchdog, type Memory } from './watchdog';
import type { FileToSend } from './viewSession';

/** The parts of a BrowserWindow that are used. */
export interface HostWindow {
  readonly id: number;
  isDestroyed(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  getContentSize(): number[];
  isFullScreen(): boolean;
  setFullScreen(on: boolean): void;
  isFullScreenable(): boolean;
  setFullScreenable(on: boolean): void;
  readonly webContents: { send(channel: string, event: AppEvent): void; getZoomFactor(): number; focus(): void };
}

/** A view on the screen. No call waits, and none throws when the page is gone. */
export interface ViewPort {
  send(c: PreviewCommand): void;
  setBounds(r: Rect): void;
  setBackground(color: string): void;
  focus(): void;
  memory(): Memory | null;
  /** Takes it off the window and ends its process. */
  destroy(): void;
}

export interface ViewEvents {
  signal(s: PreviewSignal): void;
  /** The process of the page is gone, or the page did something that a page of ours never does. */
  gone(why: string): void;
  /** True: the page does not get the key. */
  key(i: KeyInput): boolean;
  /** The user pressed a mouse button on the page. */
  /** A real button of the mouse in the page. `right`: the page may open its menu now. */
  click(right: boolean): void;
  /** The page left the right click (or the menu key) to Chromium: its own menu is open. */
  menu(): void;
  /** The wheel was turned in the page, or the focus went away: its menu is closed. */
  menuGone(): void;
}

export interface PreviewDeps {
  engine: EngineCalls;
  createView(win: HostWindow, o: { file: FileToSend; first: (path: string) => PreviewCommand; bounds: Rect; background: string; zoom: number }, on: ViewEvents): ViewPort;
  /** Calls `on` when the window is resized, or goes away (closed, hidden to the tray, its page crashed or loads again). Returns the way to stop it. */
  watchWindow(win: HostWindow, on: { resized: () => void; leftFullScreen: () => void; gone: () => void }): () => void;
  isMain(win: HostWindow): boolean;
  online(): boolean;
  look(): PreviewLook;
  saveFile(win: HostWindow, file: HeldFile): Promise<boolean>;
  openFile(win: HostWindow, file: HeldFile): Promise<void>;
  /** Asks the user. False: this kind of link is never opened. */
  askLink(win: HostWindow, link: string, filename: string): Promise<boolean>;
  log: Pick<Logger, 'info' | 'warn'>;
  now?: () => number;
}

/** A signal that starts something counts only this long after the user pressed a key or a button. */
const USE_COUNTS_MS = 2000;
export const SLOW_AFTER_MS = 30_000;
/** Going to and fro between "password" and "loading" more often than this is no page of ours. */
const MAX_PASSWORD_SIGNALS = 200;
/** The colour behind the pages (`bg.app`). */
const BACKGROUND = { light: '#F3F3F3', dark: '#202020' };
/** States in which the file can still be saved or opened elsewhere (3.17.6). */
const USABLE = new Set<PreviewProblemCode>(['cannotShow', 'tooLarge', 'tooManyPixels', 'stopped']);

interface Listed {
  id: number;
  filename: string;
  size: number;
  kind: PreviewKind;
}

/** What belongs to one file on the screen. */
interface Current {
  abort: AbortController;
  held: HeldFile | null;
  view: ViewPort | null;
  dog: PreviewWatchdog | null;
  slow: ReturnType<typeof setTimeout> | null;
  passwords: number;
}

const withPreview = (list: PreviewList): Listed[] =>
  list.files.flatMap((f) => {
    const kind = previewKind(f.filename);
    return kind ? [{ id: f.id, filename: f.filename!, size: f.size, kind }] : [];
  });

let ids = 0;

class WindowPreview {
  private cur: Current | null = null;
  private state: PreviewState;
  private files: Listed[] = [];
  private index = 0;
  private messageId: number | null = null;
  private accountId: string | null = null;
  private folderId: number | null = null;
  private closed = false;
  private insets: Insets | null = null;
  private strip = 0;
  private typing = false;
  private searchOpen = false;
  /** The menu of the page. `asked`: a real right click or menu key, not used yet. Only the user can open it again. */
  private menu: 'closed' | 'asked' | 'open' = 'closed';
  /** Esc has closed the search once, and the user has done nothing in the page since. */
  private escUsed = false;
  private lastUse = -Infinity;
  private asking = false;
  private readonly unwatch: () => void;
  private readonly couldFullScreen: boolean;

  constructor(
    private readonly d: PreviewDeps,
    readonly win: HostWindow,
    private readonly source: PreviewSource,
    private readonly onClosed: () => void,
    /** The number the window gave to this opening: it comes back with every state. */
    readonly opening = 0,
  ) {
    this.state = this.freshState({ id: source.attachmentId, filename: '', size: 0, kind: 'pdf' });
    this.unwatch = d.watchWindow(win, {
      resized: () => this.place(),
      leftFullScreen: () => this.lockFullScreen(),
      gone: () => this.close('window'),
    });
    this.couldFullScreen = win.isFullScreenable();
    this.lockFullScreen();
  }

  /** Nothing can put the window into full screen now. (One that is in it stays, and F11 may leave it.) */
  private lockFullScreen(): void {
    if (!this.closed && !this.win.isDestroyed() && !this.win.isFullScreen()) this.win.setFullScreenable(false);
  }

  // ---------- state ----------

  private freshState(f: Listed): PreviewState {
    return {
      id: ++ids,
      attachmentId: f.id,
      filename: displayFileName(f.filename),
      kind: f.kind,
      size: f.size,
      position: this.index + 1,
      count: Math.max(1, this.files.length),
      phase: 'downloading',
      progress: null,
      problem: null,
      mailGone: false,
      canPrevious: false, // (`set` knows)
      canNext: false,
      canUse: false,
    };
  }

  private set(change: Partial<PreviewState>): void {
    if (this.closed) return;
    const s = { ...this.state, ...change };
    s.canPrevious = !s.mailGone && this.index > 0;
    s.canNext = !s.mailGone && this.index < this.files.length - 1;
    s.canUse = !!this.cur?.held || (s.phase === 'problem' && USABLE.has(s.problem!.code));
    this.state = s;
    this.tell({ type: 'preview:state', opening: this.opening, state: s });
  }

  private tell(e: AppEvent): void {
    if (!this.win.isDestroyed()) this.win.webContents.send('event', e);
  }

  // ---------- files ----------

  async open(): Promise<PreviewState> {
    this.set({});
    let list;
    try {
      list = await listFiles(this.d.engine, this.source);
    } catch (e) {
      if (!this.closed) this.problem(problemOf(e, this.d.online()));
      return this.state;
    }
    if (this.closed) return this.state;
    this.messageId = list.messageId;
    this.accountId = list.accountId;
    this.folderId = list.folderId;
    this.files = withPreview(list);
    this.index = this.files.findIndex((f) => f.id === this.source.attachmentId);
    if (this.index < 0) {
      this.close('no preview');
      throw new AppException('INVALID_INPUT', 'Letterdock cannot show this type of file.');
    }
    this.load();
    return this.state;
  }

  /** A mail that is stored again keeps its files, but they have new numbers. The old ones may belong to another mail. */
  private async listAgain(): Promise<PreviewList> {
    const list = await listFiles(this.d.engine, this.source, this.messageId);
    const now = withPreview(list);
    if (!this.closed && now.length === this.files.length && now.every((f, i) => f.filename === this.files[i]!.filename)) {
      this.files.forEach((f, i) => (f.id = now[i]!.id));
      const { id } = this.files[this.index]!;
      if (id !== this.state.attachmentId) this.set({ attachmentId: id });
    }
    return list;
  }

  private load(): void {
    this.endFile();
    const f = this.files[this.index]!;
    this.state = { ...this.freshState(f), mailGone: this.state.mailGone };
    const cur = this.begin();
    this.set({});
    if (f.size > PREVIEW_MAX_BYTES) return this.problem('tooLarge', { bytes: f.size }); // nothing was downloaded
    void this.fetch(cur, f).then(
      (held) =>
        held &&
        this.show(cur, held).catch((e) => {
          this.d.log.warn({ err: String(e) }, 'the preview page could not be made');
          if (this.now(cur)) this.problem('cannotShow');
        }),
      (e) => this.now(cur) && this.failed(e),
    );
  }

  private begin(): Current {
    return (this.cur = { abort: new AbortController(), held: null, view: null, dog: null, slow: null, passwords: 0 });
  }

  private now(c: Current): boolean {
    return !this.closed && this.cur === c;
  }

  /** The file, on this PC. Null: nobody wants it any more. */
  private async fetch(cur: Current, f: Listed): Promise<HeldFile | null> {
    const wait = () => {
      if (cur.slow) clearTimeout(cur.slow);
      cur.slow = setTimeout(() => {
        if (this.now(cur)) this.set({ progress: { received: 0, total: null, ...this.state.progress, slow: true } });
      }, SLOW_AFTER_MS);
    };
    wait();
    let last = 0;
    try {
      if (this.messageId !== null) {
        await this.listAgain();
        if (!this.now(cur)) return null;
      }
      const held = await getFile(this.d.engine, { ...this.source, attachmentId: f.id }, {
        signal: cur.abort.signal,
        onProgress: (p) => {
          if (!this.now(cur) || this.state.phase !== 'downloading' || p.received === last) return;
          last = p.received;
          wait();
          this.set({ progress: { ...p, slow: false } });
        },
      });
      if (this.now(cur)) return (cur.held = held);
      held.release();
      return null;
    } finally {
      if (cur.slow) clearTimeout(cur.slow);
      cur.slow = null;
    }
  }

  private async show(cur: Current, held: HeldFile): Promise<void> {
    if (held.size > PREVIEW_MAX_BYTES) return this.problem('tooLarge', { bytes: held.size });
    const file = await checkFile(held.read).catch(() => null);
    if (!this.now(cur)) return;
    if (!file) {
      this.d.log.info('the file is none of the kinds that have a preview');
      return this.problem('cannotShow');
    }
    if (file.pixels && file.pixels.width * file.pixels.height > PREVIEW_MAX_PIXELS) return this.problem('tooManyPixels', file.pixels);
    const filename = this.state.filename;
    const look = this.d.look();
    cur.view = this.d.createView(
      this.win,
      {
        file: { mime: file.mime, size: held.size, open: held.send },
        first: (path) => ({ do: 'show', kind: file.kind, type: file.mime, name: filename, size: held.size, file: path, look }),
        bounds: this.bounds(),
        background: look.dark ? BACKGROUND.dark : BACKGROUND.light,
        zoom: this.win.webContents.getZoomFactor(),
      },
      {
        signal: (s) => this.now(cur) && this.signal(cur, s),
        gone: (why) => {
          if (!this.now(cur)) return;
          this.d.log.warn({ why }, 'the preview page is gone');
          this.problem('cannotShow');
        },
        key: (i) => (this.now(cur) ? this.key('view', i) : true),
        click: (right) => {
          if (!this.now(cur)) return;
          this.used();
          if (right) this.menu = 'asked';
        },
        menu: () => this.now(cur) && this.menu === 'asked' && (this.menu = 'open'),
        menuGone: () => this.now(cur) && (this.menu = 'closed'),
      },
    );
    cur.dog = new PreviewWatchdog({
      ping: (n) => cur.view?.send({ do: 'ping', n }),
      memory: () => cur.view?.memory() ?? null,
      asleep: () => this.win.isMinimized(),
      onStop: (reason, detail) => {
        if (!this.now(cur)) return;
        this.d.log.warn({ reason, ...detail }, 'the preview was stopped');
        // (DESIGN-SPEC 3.17.6: too much memory is "cannot be shown"; trying again would not help.)
        this.problem(reason === 'memory' ? 'cannotShow' : 'stopped');
      },
    });
    cur.dog.start();
    if (this.win.isFocused()) cur.view.focus();
    this.set({ phase: 'opening', kind: file.kind, progress: null });
  }

  /** The view goes first, at once. Then the file. */
  private endFile(): void {
    const c = this.cur;
    if (!c) return;
    this.cur = null;
    this.searchOpen = this.typing = this.escUsed = false;
    this.menu = 'closed';
    c.dog?.stop();
    const { view } = c;
    try {
      view?.destroy();
    } finally {
      if (c.slow) clearTimeout(c.slow);
      c.abort.abort();
      c.held?.release();
      // (Without this the keys would go nowhere: the page that had them is gone.)
      if (view && !this.win.isDestroyed() && this.win.isFocused()) this.win.webContents.focus();
    }
  }

  private failed(e: unknown): void {
    const code = problemOf(e, this.d.online());
    if (code === 'failed') this.d.log.warn({ err: toAppError(e).code }, 'an attachment could not be fetched for the preview');
    this.problem(code);
  }

  private problem(code: PreviewProblemCode, more: Omit<PreviewProblem, 'code'> = {}): void {
    this.endFile();
    this.set({ phase: 'problem', progress: null, problem: { code, ...more } });
  }

  /** Everything that ends a preview comes here. Safe to call again. */
  close(why: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    try {
      this.endFile();
    } finally {
      this.unwatch();
      this.d.log.info({ why }, 'preview closed');
      if (!this.win.isDestroyed()) {
        this.win.setFullScreenable(this.couldFullScreen);
        this.tell({ type: 'preview:state', opening: this.opening, state: null });
      }
    }
  }

  // ---------- what the user does ----------

  step(by: 1 | -1): void {
    if (!(by === 1 ? this.state.canNext : this.state.canPrevious)) return;
    this.index += by;
    this.load();
  }

  retry(): void {
    if (this.state.phase !== 'problem') return;
    if (this.files.length > 0) this.load();
    else void this.open().catch(() => undefined);
  }

  layout(css: Rect, strip: number): void {
    const [width, height] = this.win.getContentSize() as [number, number];
    this.insets = toInsets(css, this.win.webContents.getZoomFactor(), { width, height });
    // Said before the size changes: a page that knows does not fit again.
    if (strip !== this.strip) this.cur?.view?.send({ do: 'strip', height: strip });
    this.strip = strip;
    this.place();
  }

  private bounds(): Rect {
    const [width, height] = this.win.getContentSize() as [number, number];
    const zoom = this.win.webContents.getZoomFactor();
    const insets = this.insets ?? { left: 0, top: Math.round(KEEP_FREE_TOP * zoom), right: 0, bottom: 0 };
    return toBounds(insets, this.strip, zoom, { width, height });
  }

  private place(): void {
    if (!this.closed && !this.win.isDestroyed()) this.cur?.view?.setBounds(this.bounds());
  }

  focus(at: 'start' | 'end' | 'document'): void {
    const view = this.cur?.view;
    if (!view) return;
    view.focus();
    view.send({ do: 'focus', at });
  }

  /** Save as and Open in another program. A file that is not here (too large to show, stopped) is downloaded now. */
  async use(how: 'save' | 'open'): Promise<boolean> {
    if (how === 'open' && this.source.token !== undefined) throw new AppException('INVALID_INPUT', 'Save the file first.');
    if (!this.state.canUse) throw new AppException('INVALID_INPUT', 'The file is not here yet.');
    const act = async (file: HeldFile): Promise<boolean> => {
      const letGo = file.keep(); // (the preview may be closed while the dialog is open)
      try {
        if (how === 'save') return await this.d.saveFile(this.win, file);
        await this.d.openFile(this.win, file);
        return true;
      } finally {
        letGo();
      }
    };
    if (this.cur?.held) return act(this.cur.held);
    const { problem } = this.state;
    const cur = this.begin();
    this.set({ phase: 'downloading', problem: null });
    let held: HeldFile | null;
    try {
      held = await this.fetch(cur, this.files[this.index]!);
    } catch (e) {
      if (this.now(cur)) this.failed(e);
      throw e;
    }
    if (!held) throw new AppException('CANCELLED', 'Cancelled.');
    const done = act(held); // (it keeps the file)
    this.problem(problem!.code, problem!);
    return done;
  }

  private used(): void {
    this.lastUse = (this.d.now ?? Date.now)();
    this.escUsed = false;
    this.menu = 'closed';
  }

  private justUsed(): boolean {
    return (this.d.now ?? Date.now)() - this.lastUse < USE_COUNTS_MS;
  }

  /** True: the page that has the focus does not get this key. */
  key(at: 'app' | 'view', i: KeyInput): boolean {
    const a = previewKey(i, { at, typing: this.typing, main: this.d.isMain(this.win) });
    const view = this.cur?.view;
    if (i.type === 'keyDown' && a.do !== 'escape') {
      this.used();
      if (at === 'view' && (i.key === 'ContextMenu' || (i.key === 'F10' && i.shift))) this.menu = 'asked';
    }
    switch (a.do) {
      case 'pass':
        return false;
      case 'escape':
        if (i.isAutoRepeat) break;
        // This one Esc is for the menu of the page. The next one closes the preview, whatever the page did with it.
        if (at === 'view' && this.menu === 'open') {
          this.menu = 'closed';
          this.escUsed = true;
          return false;
        }
        this.escape();
        break;
      case 'close':
        if (!i.isAutoRepeat) this.close('key');
        break;
      case 'step':
        if (!i.isAutoRepeat) this.step(a.by);
        break;
      case 'zoom':
        view?.send({ do: 'zoom', to: a.to });
        break;
      case 'part':
        if (at === 'view') view?.send({ do: 'nextPart', back: a.back });
        else if (view) {
          view.focus();
          view.send({ do: 'focus', at: a.back ? 'document' : 'tools' });
        }
        break;
      case 'leaveFullScreen':
        if (this.win.isFullScreen()) this.win.setFullScreen(false);
        break;
      case 'page':
        if (a.key === 'search' || a.key === 'goToPage' || a.key === 'findNext' || a.key === 'findPrevious') view?.focus();
        view?.send({ do: 'key', key: a.key });
        break;
      case 'app':
        if (i.isAutoRepeat) break;
        if (a.close) this.close('key');
        this.tell({ type: 'preview:key', combo: a.combo });
        break;
      case 'nothing':
        break;
    }
    return true;
  }

  /** Never asks the page. It closes the search at most once, until the user does something in the page again. */
  private escape(): void {
    if (this.searchOpen && !this.escUsed && this.cur?.view) {
      this.searchOpen = false;
      this.escUsed = true;
      this.cur.view.send({ do: 'closeSearch' });
    } else this.close('key');
  }

  // ---------- what the page says (checked in channel.ts; still not to be believed) ----------

  private signal(cur: Current, s: PreviewSignal): void {
    switch (s.name) {
      case 'painted':
        cur.dog?.firstPage();
        if (this.state.phase !== 'shown') this.set({ phase: 'shown' });
        break;
      case 'password': {
        const waits = s.value === '1';
        if (++cur.passwords > MAX_PASSWORD_SIGNALS) return this.problem('cannotShow');
        if (this.state.phase === 'shown' || waits === (this.state.phase === 'password')) return;
        cur.dog?.waitsForPassword(waits);
        this.set({ phase: waits ? 'password' : 'opening' });
        break;
      }
      case 'search':
        this.searchOpen = s.value === '1';
        break;
      case 'typing':
        this.typing = s.value === '1';
        break;
      case 'leave':
        if (!this.justUsed() || !this.win.isFocused()) return;
        this.win.webContents.focus();
        this.tell({ type: 'preview:focusBar', at: s.value === 'end' ? 'start' : 'end' });
        break;
      case 'step':
        if (!this.justUsed() || this.state.kind !== 'picture') return;
        this.lastUse = -Infinity; // one step for one key
        this.step(s.value === 'next' ? 1 : -1);
        break;
      case 'link':
        if (!this.justUsed() || this.asking) return;
        this.lastUse = -Infinity; // one question for one click
        this.asking = true;
        void this.d
          .askLink(this.win, s.value, this.state.filename)
          .then((known) => known || this.closed || this.tell({ type: 'preview:linkRefused' }))
          .catch((e) => this.d.log.warn({ err: String(e) }, 'a link of a preview could not be opened'))
          .finally(() => (this.asking = false));
        break;
      case 'drag':
        // The .eml drop of the main window is under this view: close first (3.17.4).
        if (this.d.isMain(this.win)) this.close('files dragged over it');
        break;
      case 'failed':
        this.d.log.info('the preview page could not show the file');
        this.problem('cannotShow');
        break;
      case 'pong':
        cur.dog?.pong(Number(s.value));
        break;
    }
  }

  // ---------- what happens around it ----------

  lookChanged(): void {
    const look = this.d.look();
    this.cur?.view?.setBackground(look.dark ? BACKGROUND.dark : BACKGROUND.light);
    this.cur?.view?.send({ do: 'look', look });
  }

  private mailGone(gone: boolean): void {
    if (this.closed || this.state.mailGone === gone) return;
    // The file is not here yet: it will not come any more.
    if (gone && !this.cur?.held && this.state.phase === 'downloading') this.problem('gone');
    this.set({ mailGone: gone });
  }

  engineEvent(e: AppEvent): void {
    if (e.type === 'engine:restarted') return this.close('engine'); // it holds nothing any more, and may have other numbers
    if (e.type === 'messages:changed') {
      const id = this.messageId;
      if (id === null) return;
      if (e.removed.includes(id)) this.mailGone(true);
      // Moved on this PC: the mail keeps its number and is in another folder. (An undo brings it back.)
      else if (e.updated.includes(id) || e.added.includes(id))
        void this.listAgain().then(
          (l) => this.messageId === id && this.mailGone(l.folderId !== this.folderId),
          (err) => this.messageId === id && toAppError(err).code === 'NOT_FOUND' && this.mailGone(true),
        );
    } else if (e.type === 'accounts:changed') {
      if (this.accountId === null) return;
      void listFiles(this.d.engine, this.source, this.messageId).catch((err) => {
        if (toAppError(err).code === 'NOT_FOUND' && !this.state.mailGone) this.close('account');
      });
    } else if (e.type === 'account:status') {
      if (e.status.accountId === this.accountId && e.status.state === 'online' && this.state.problem?.code === 'offline') this.retry();
    }
  }
}

export class PreviewManager {
  private readonly open_ = new Map<number, WindowPreview>();
  /** The key that closed a preview is still held down: its repeats are not for the window (they would close it too). */
  private held: { win: number; key: string } | null = null;

  private readonly d: PreviewDeps;

  constructor(d: PreviewDeps) {
    const createView: PreviewDeps['createView'] = (win, o, on) =>
      d.createView(win, o, {
        ...on,
        key: (i) => {
          const taken = on.key(i);
          this.noteHeld(win, i);
          return taken;
        },
      });
    this.d = { ...d, createView };
  }

  isOpen(win: { id: number }): boolean {
    return this.open_.has(win.id);
  }

  async open(win: HostWindow, source: PreviewSource, opening?: number): Promise<PreviewState> {
    this.close(win, 'another file');
    const closed = () => {
      if (this.open_.get(win.id) === p) this.open_.delete(win.id);
    };
    const p: WindowPreview = new WindowPreview(this.d, win, source, closed, opening);
    this.open_.set(win.id, p);
    return p.open();
  }

  /** `opening`: only if it is this one (null: any). The window may have opened another file since. */
  close(win: { id: number }, why = 'button', opening: number | null = null): void {
    this.of(win, opening)?.close(why);
  }

  closeAll(why: string): void {
    for (const p of [...this.open_.values()]) p.close(why);
  }

  of(win: { id: number }, opening: number | null = null): Pick<WindowPreview, 'step' | 'retry' | 'layout' | 'focus' | 'use' | 'close'> | null {
    const p = this.open_.get(win.id);
    return p && (opening === null || p.opening === opening) ? p : null;
  }

  /** A key in a window of the app. True: the window does not get it. (Its view asks by itself, see viewHost.ts.) */
  key(win: { id: number }, i: KeyInput): boolean {
    if (this.held) {
      if (this.held.win === win.id && i.type === 'keyDown' && i.isAutoRepeat && i.key === this.held.key) return true;
      if (i.type === 'keyUp' || !i.isAutoRepeat) this.held = null;
    }
    const p = this.open_.get(win.id);
    if (!p) return false;
    const taken = p.key('app', i);
    this.noteHeld(win, i);
    return taken;
  }

  /** If this key closed the preview just now, remember it. */
  private noteHeld(win: { id: number }, i: KeyInput): void {
    if (i.type === 'keyDown' && !this.isOpen(win)) this.held = { win: win.id, key: i.key };
  }

  lookChanged(): void {
    for (const p of this.open_.values()) p.lookChanged();
  }

  engineEvent(e: AppEvent): void {
    for (const p of [...this.open_.values()]) p.engineEvent(e);
  }
}
