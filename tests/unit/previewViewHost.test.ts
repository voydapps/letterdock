// The view of a preview is made with everything switched off that its page does not need (viewHost.ts), and one that
// goes away by itself hurts nobody. A fake Electron: docs/test-desktop looks at the same in the packaged app (`escape`).
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import type * as ViewHostModule from '../../src/main/preview/viewHost';

const fake = vi.hoisted(() => ({ prefs: [] as Record<string, unknown>[], contents: [] as unknown[], metrics: [] as object[], cleared: [] as unknown[], debugger: {} as { attach?: () => void; sendCommand?: (command: string) => Promise<unknown> } }));
class Contents extends EventEmitter {
  id = 5;
  gone = false;
  muted: boolean[] = [];
  mainFrame = {};
  debugger = { attach: vi.fn(fake.debugger.attach), sendCommand: vi.fn(fake.debugger.sendCommand ?? (async (_command: string, _o?: object) => ({}))) };
  forcefullyCrashRenderer = vi.fn();
  setAudioMuted = (on: boolean) => void this.muted.push(on);
  isDestroyed = () => this.gone;
  close = vi.fn(() => ((this.gone = true), this.emit('destroyed')));
  getOSProcessId = () => 77;
  focus = () => this.use();
  setWindowOpenHandler = vi.fn();
  setWebRTCIPHandlingPolicy = vi.fn();
  setZoomFactor = vi.fn();
  setVisualZoomLevelLimits = async () => undefined;
  insertCSS = vi.fn(async (_css: string, _o?: object) => 'key');
  loadURL = async () => undefined;
  use = () => {
    if (this.gone) throw new Error('Object has been destroyed');
  };
}
vi.mock('electron', () => ({
  app: { getAppMetrics: () => fake.metrics },
  session: {
    fromPartition: () =>
      new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : k === 'setProxy' ? async () => undefined : k === 'clearStorageData' ? async (o: unknown) => void fake.cleared.push(o) : k === 'webRequest' ? { onBeforeRequest: vi.fn() } : k === 'protocol' ? { handle: vi.fn() } : vi.fn()) }),
  },
  WebContentsView: class {
    webContents = new Contents();
    constructor(o: { webPreferences: Record<string, unknown> }) {
      fake.prefs.push(o.webPreferences);
      fake.contents.push(this.webContents);
    }
    setBounds = () => this.webContents.use();
    setBackgroundColor = () => this.webContents.use();
  },
}));

const mb = (n: number) => ({ privateBytes: n * 1024, workingSetSize: 1 });
const metrics = (o: { view?: number; gpu?: number; main?: number; network?: number; engine?: number } = {}) => [
  { pid: 1, type: 'Browser', memory: mb(o.main ?? 100) },
  { pid: 2, type: 'GPU', memory: mb(o.gpu ?? 100) },
  { pid: 3, type: 'Utility', serviceName: 'network.mojom.NetworkService', memory: mb(o.network ?? 10) },
  { pid: 4, type: 'Utility', serviceName: 'node.mojom.NodeService', memory: mb(o.engine ?? 200) },
  { pid: 77, type: 'Tab', memory: mb(o.view ?? 60) },
];

let ViewHost: typeof ViewHostModule.ViewHost;
let NO_POPUPS: string;
beforeEach(async () => {
  Object.assign(fake, { prefs: [], contents: [], metrics: metrics(), cleared: [], debugger: {} });
  ({ ViewHost, NO_POPUPS } = await import('../../src/main/preview/viewHost'));
});

function make() {
  const win = { id: 1, isDestroyed: () => false, isFocused: () => true, once: vi.fn(), webContents: { focus: vi.fn() }, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
  const on = { signal: vi.fn(), gone: vi.fn(), key: vi.fn(() => false), click: vi.fn(), menu: vi.fn(), menuGone: vi.fn() };
  const file = { mime: 'application/pdf', size: 1, open: () => new Uint8Array(1) };
  const port = new ViewHost('C:\\page').createView(win as never, { file, first: () => ({ do: 'closeSearch' }), bounds: { x: 0, y: 0, width: 1, height: 1 }, background: '#fff', zoom: 1 }, on);
  return { win, on, port, wc: fake.contents.at(-1) as Contents };
}

it('everything the page does not need is off, by the exact names', () => {
  const { wc } = make();
  expect(fake.prefs[0]).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false, webSecurity: true, webgl: false, disableDialogs: true });
  expect((fake.prefs[0]!.disableBlinkFeatures as string).split(',')).toEqual(expect.arrayContaining(['DocumentPictureInPictureAPI', 'FileSystemAccess', 'FileSystemAccessLocal', 'SharedWorker', 'StorageBuckets', 'FileSystem', 'Notifications', 'WebUSB', 'ScriptedSpeechSynthesis']));
  expect(fake.prefs[0]!.additionalArguments).toEqual(['--blink-settings=dnsPrefetchingEnabled=false']);
  expect(fake.prefs[0]).not.toHaveProperty('preload');
  expect(wc.muted).toEqual([true]);
});
it('the first refused window ends the page', () => {
  const { wc, on } = make();
  wc.emit('console-message', { message: 'Warning: a font is damaged' });
  expect(on.gone).not.toHaveBeenCalled();
  wc.emit('console-message', { message: "Blocked opening 'about:blank' in a new window because the request was made in a sandboxed frame" });
  expect(wc.forcefullyCrashRenderer).toHaveBeenCalled();
  expect(on.gone).toHaveBeenCalledWith('it opened a window');
});
it('a right click, the menu of the page, the wheel and the focus are passed on', () => {
  const { wc, on } = make();
  wc.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'right' });
  wc.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  expect(on.click.mock.calls).toEqual([[true], [false]]);
  wc.emit('context-menu');
  expect(on.menu).toHaveBeenCalledTimes(1);
  wc.emit('input-event', {}, { type: 'mouseMove' });
  expect(on.menuGone).not.toHaveBeenCalled();
  wc.emit('input-event', {}, { type: 'mouseWheel' });
  wc.emit('blur');
  expect(on.menuGone).toHaveBeenCalledTimes(2);
});
it('a page that floods main with events is ended, a chatty one is not', () => {
  vi.useFakeTimers();
  try {
    const { wc, on } = make();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 2500; i++) wc.emit('console-message', { message: 'x' });
      vi.advanceTimersByTime(11_000);
    }
    expect(on.gone).not.toHaveBeenCalled();
    expect(wc.forcefullyCrashRenderer).not.toHaveBeenCalled();
    for (let i = 0; i < 6000; i++) wc.emit(i % 2 ? 'page-title-updated' : 'console-message', { message: 'x' });
    expect(on.gone).toHaveBeenCalledWith('too many events');
    expect(wc.forcefullyCrashRenderer).toHaveBeenCalled(); // (closing alone waits behind all that is sent already)
  } finally {
    vi.useRealTimers();
  }
});
it('a field for a file in the page opens no dialog of Windows', () => {
  const { wc } = make();
  expect(wc.debugger.attach).toHaveBeenCalledTimes(1);
  expect(wc.debugger.sendCommand.mock.calls).toEqual([
    ['Page.enable'],
    ['Page.setInterceptFileChooserDialog', { enabled: true }],
  ]);
});
it('no preview when that dialog cannot be stopped: said one time, with the reason', async () => {
  fake.debugger = { attach: () => { throw new Error('Another debugger is already attached'); } };
  const first = make();
  expect(first.on.gone).not.toHaveBeenCalled(); // (not before the caller has the view)
  await vi.waitFor(() => expect(first.on.gone).toHaveBeenCalledWith(expect.stringMatching(/dialog for files.*already attached/)));
  fake.debugger = { sendCommand: async (c) => { if (c !== 'Page.enable') throw new Error('unknown command'); } };
  const second = make();
  await vi.waitFor(() => expect(second.on.gone).toHaveBeenCalledWith(expect.stringMatching(/unknown command/)));
  expect(second.on.gone).toHaveBeenCalledTimes(1);
  // The answer that never comes because the user closed the preview is no reason to say anything.
  const third = make();
  third.port.destroy();
  await new Promise((r) => setTimeout(r, 10));
  expect(third.on.gone).not.toHaveBeenCalled();
});
it('a field that opens a window of its own (a list, a calendar) is never there, and the page cannot change that', async () => {
  const { wc } = make();
  await new Promise((r) => setTimeout(r, 10));
  wc.emit('dom-ready');
  expect(wc.insertCSS).toHaveBeenCalledWith(NO_POPUPS, { cssOrigin: 'user' });
  expect(NO_POPUPS).toMatch(/^select, .*display: none !important/);
});
it('a page that closes itself ends the preview, and nothing throws after that', () => {
  const { on, port, wc, win } = make();
  wc.gone = true;
  wc.emit('destroyed');
  expect(on.gone).toHaveBeenCalledTimes(1);
  expect(() => (port.focus(), port.setBounds({ x: 0, y: 0, width: 2, height: 2 }), port.setBackground('#000'), port.send({ do: 'closeSearch' }))).not.toThrow();
  expect(port.memory()).toBeNull();
  expect(() => port.destroy()).not.toThrow();
  expect(win.contentView.removeChildView).toHaveBeenCalled();
});
it('our own end of it is not reported, and what the page stored is forgotten: only that page', () => {
  const { on, port, wc } = make();
  port.destroy();
  port.destroy();
  expect(wc.close).toHaveBeenCalledTimes(1);
  expect(on.gone).not.toHaveBeenCalled();
  expect(fake.cleared).toEqual([{ origin: expect.stringMatching(/^letterdock-view:\/\/[0-9a-f]{48}$/) as string }]);
});
it('counts the memory where a page can put it: its process, graphics, main and the helpers of main, not the engine', () => {
  const { port } = make();
  expect(port.memory()).toEqual({ viewMb: 60, graphicsMb: 0, helpersMb: 0 });
  fake.metrics = metrics({ view: 70, gpu: 130, main: 400, network: 60, engine: 900 });
  expect(port.memory()).toEqual({ viewMb: 70, graphicsMb: 30, helpersMb: 350 });
});
