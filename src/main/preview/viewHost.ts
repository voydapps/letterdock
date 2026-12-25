// The Electron side of the preview: makes the view, guards it, and takes it away. The page in it shows files from
// strangers, so it may do nothing but draw: no preload, no Node, no way to another page, no windows, no downloads, no
// permissions, no full screen. `guardContents` (navigation.ts) is not for these contents: it opens web links without a
// question and switches the window to full screen on F11. index.ts asks `isView` before it puts guards on anything.
import { app, WebContentsView, type BrowserWindow, type WebContents } from 'electron';
import { ServedView, ViewSession } from './viewSession';
import type { HostWindow, PreviewDeps, ViewPort } from './manager';

/**
 * Parts of Chromium that this page never needs. An unknown name is ignored without a word, so an update of Electron can
 * drop one: docs/test-desktop has a job that looks at each of them in the packaged app (`escape`).
 */
export const SWITCHED_OFF = {
  // A small window with any page in it, above all others (the one for videos has no such switch: PERMISSIONS_POLICY in
  // viewSession.ts), and the dialogs of Windows for files and folders.
  disableBlinkFeatures: 'DocumentPictureInPictureAPI,FileSystemAccess,FileSystemAccessLocal',
  // <link rel="dns-prefetch"> asks Windows for any host name (viewSession.ts).
  additionalArguments: ['--blink-settings=dnsPrefetchingEnabled=false'],
};

const megabytes = (m: Electron.ProcessMetric) => (m.memory.privateBytes ?? m.memory.workingSetSize) / 1024;
const sum = (all: Electron.ProcessMetric[], which: (m: Electron.ProcessMetric) => boolean) => all.filter(which).reduce((n, m) => n + megabytes(m), 0);
const graphics = (all: Electron.ProcessMetric[]) => sum(all, (m) => m.type === 'GPU');
/** Main and its helpers (network, storage): what a page stores (Blob, IndexedDB) is there. Not the engine. */
const helpers = (all: Electron.ProcessMetric[]) => sum(all, (m) => m.type === 'Browser' || (m.type === 'Utility' && m.serviceName !== 'node.mojom.NodeService'));

export class ViewHost {
  private readonly session: ViewSession;
  /** The contents that are being made right now belong to a preview. */
  private making = false;
  /** Windows with a view, by number. */
  private readonly shown = new Set<number>();

  constructor(pageDir: string) {
    this.session = new ViewSession(pageDir);
  }

  /** For `web-contents-created`: true for every view of a preview, also before anybody has its number. */
  isView(contents: WebContents): boolean {
    return this.making || this.session.owns(contents);
  }

  readonly createView: PreviewDeps['createView'] = (host, o, on) => {
    const win = host as unknown as BrowserWindow;
    const { session, ready } = this.session.get();
    let over = false;
    const gone = (why: string) => {
      if (!over) on.gone(why);
    };
    const served = new ServedView({ signal: (s) => !over && on.signal(s), tooMuch: () => gone('too many requests') });
    let view: WebContentsView;
    this.making = true;
    try {
      view = new WebContentsView({
        webPreferences: {
          session,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          devTools: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          spellcheck: false,
          webgl: false,
          disableDialogs: true,
          navigateOnDragDrop: false,
          // The first page must come although the window is behind others.
          backgroundThrottling: false,
          ...SWITCHED_OFF,
        },
      });
    } finally {
      this.making = false;
    }
    const wc = view.webContents;
    served.contentsId = wc.id;
    this.session.add(served);

    wc.setAudioMuted(true);
    // ---- nothing leaves this page ----
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', (ev) => ev.preventDefault());
    wc.on('will-navigate', (ev) => ev.preventDefault());
    wc.on('will-frame-navigate', (ev) => ev.preventDefault());
    wc.on('will-redirect', (ev) => ev.preventDefault());
    // Two ways out that neither the content policy nor the session sees: WebRTC (the page removes it, see main.ts there),
    // and a new empty frame, where it would be back.
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.on('frame-created', (_e, d) => d.frame?.parent && gone('it made a frame'));
    wc.on('enter-html-full-screen', () => gone('full screen')); // (refused by the session; this can only be a bug)
    wc.on('render-process-gone', (_e, d) => gone(d.reason));
    wc.on('destroyed', () => gone('it closed itself'));
    wc.on('did-fail-load', (_e, code, _text, _url, isMain) => isMain && gone(`load ${code}`));
    wc.on('before-input-event', (ev, input) => {
      if (over || on.key(input)) ev.preventDefault();
    });
    wc.on('before-mouse-event', (_ev, mouse) => {
      if (!over && (mouse.type === 'mouseDown' || mouse.type === 'mouseUp')) on.click();
    });

    // A field for a file (<input type=file>) opens the dialog "Open" of Windows. It stays when the preview is closed, and
    // the window stands still until the user cancels it. Only this interface can stop it from outside the page. Nobody
    // waits for the answers: they come when the page is there.
    try {
      wc.debugger.attach('1.3');
      for (const [command, o] of [['Page.enable'], ['Page.setInterceptFileChooserDialog', { enabled: true }]] as const) void wc.debugger.sendCommand(command, o).catch(() => undefined);
    } catch {
      /* the preview works without it; the job `escape` in docs/test-desktop looks at it */
    }
    const there = () => !over && !wc.isDestroyed();
    const port: ViewPort = {
      send: (c) => served.commands.send(c),
      setBounds: (r) => there() && view.setBounds(r),
      setBackground: (color) => there() && view.setBackgroundColor(color),
      focus: () => there() && wc.focus(),
      memory: () => {
        if (!there()) return null;
        const all = app.getAppMetrics();
        const pid = wc.getOSProcessId();
        const mine = pid ? all.find((x) => x.pid === pid) : undefined;
        return mine ? { viewMb: megabytes(mine), graphicsMb: graphics(all) - before.graphics, helpersMb: helpers(all) - before.helpers } : null;
      },
      destroy: () => {
        if (over) return;
        over = true;
        this.shown.delete(win.id);
        this.session.remove(served);
        // The manager gives the focus back to a window that is in front. Another one gets it when the user comes back to
        // it: Windows would give it to the view that is gone, and no key would arrive.
        if (!win.isDestroyed() && !win.isFocused()) win.once('focus', () => this.shown.has(win.id) || win.webContents.focus());
        try {
          if (!win.isDestroyed()) win.contentView.removeChildView(view);
        } finally {
          // Without "beforeunload": a stuck page is not asked either.
          if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });
        }
      },
    };

    const metrics = app.getAppMetrics();
    const before = { graphics: graphics(metrics), helpers: helpers(metrics) };
    view.setBackgroundColor(o.background);
    view.setBounds(o.bounds);
    win.contentView.addChildView(view);
    this.shown.add(win.id);
    served.commands.send(o.first(served.offer(o.file)));
    void ready.then(async () => {
      if (!there()) return;
      wc.once('dom-ready', () => {
        if (!there()) return;
        wc.setZoomFactor(o.zoom);
        void wc.setVisualZoomLevelLimits(1, 1).catch(() => undefined);
      });
      await wc.loadURL(`${served.origin}/index.html`).catch(() => undefined); // (did-fail-load tells)
    });
    return port;
  };
}

export const watchWindow: PreviewDeps['watchWindow'] = (host: HostWindow, on) => {
  const win = host as unknown as BrowserWindow;
  const wc = win.webContents;
  const { resized, leftFullScreen, gone } = on;
  const navigated = (d: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (d.isMainFrame && !d.isSameDocument) gone();
  };
  win.on('resize', resized);
  win.on('leave-full-screen', leftFullScreen);
  win.on('closed', gone);
  win.on('hide', gone);
  wc.on('render-process-gone', gone);
  wc.on('did-start-navigation', navigated);
  return () => {
    if (win.isDestroyed()) return;
    win.off('resize', resized);
    win.off('leave-full-screen', leftFullScreen);
    win.off('closed', gone);
    win.off('hide', gone);
    wc.off('render-process-gone', gone);
    wc.off('did-start-navigation', navigated);
  };
};

