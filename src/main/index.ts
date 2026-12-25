import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeTheme,
  nativeImage,
  net,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  type WebContents,
} from 'electron';
import type { Account, AppEvent, AppSettings, PrepareComposeReq } from '../shared/ipc';
import type { EngineInit } from '../shared/internal';
import { appIconPath } from './appIcon';
import {
  isHiddenOnlyLaunch,
  loginItemOptions,
  mainCloseAction,
  HIDDEN_ARG,
  shouldStartHidden,
} from './background';
import { AppTray } from './tray';
import { UnreadBadge, debugUnreadOverride, type BadgeWindowLike } from './unreadBadge';
import { HiconOverlay, loadNativeOverlay } from './taskbarOverlay';
import { badgeStripPath, badgeStripsDir, stripCropRect } from './badgeStrips';
import { QUIT_BUTTONS } from './quitGuard';
import { exitSoon, QuitFlow } from './quitFlow';
import { relayUndoToMain } from './undoRelay';
import { APP_NAME, readEnv, resolveAppUserModelId } from './buildConfig';
import { createComposeWindow } from './composeWindow';
import { EngineHost } from './engineHost';
import { DbDialogs } from './dbDialogs';
import { DiskFullNotice } from './diskNotice';
import { statfs } from 'node:fs/promises';
import { createEngineBridge } from './engineBridge';
import { createMainHandlers } from './handlers';
import { broadcast, registerIpc, waitForPendingSaves } from './ipcRouter';
import { IMAGE_SCHEME } from '../shared/imageProxy';
import { ImageDiskCache } from './imageCache/store';
import { ImageService } from './imageCache/service';
import { AppException, toAppError } from '../shared/errors';
import { createLogger, type Logger } from './logger';
import { Notifier } from './notifications';
import { buildToastXml } from './toast';
import { resolveToastIcons, toastIconsDir } from './toastIcons';
import { WindowsMode, accentHex, toastIsDark } from './windowsTheme';
import { onToastActivation, openFromToast } from './toastActions';
import { MicrosoftOAuth } from './oauth/microsoft';
import { OAuthService } from './oauth/service';
import { APP_CSP } from '../shared/appCsp';
import { TokenManager } from './oauth/tokenManager';
import { SecretStore } from './secrets/secretStore';
import { noticeWhenSeen, SETTINGS_RESET_NOTICE } from './startNotice';
import { SettingsStore } from './settings';
import { settingsArrived } from './settingsArrived';
import { guardContents } from './navigation';
import { OpenDrafts } from './openDrafts';
import { useSafeWorkingDirectory } from './systemPaths';
import { createMainWindow } from './window';
import { AppUpdater, type UpdaterLike } from './updater';
import { findMailtoArg, mayRegisterWithWindows } from './mailto';
import { findEmlArgs } from './emlArg';
import { EmlOpener } from './emlOpener';
import { Previews, VIEW_SCHEME } from './preview';
import { cleanPrintTemp } from './print/printWindow';
import { focusWindow, ViewerWindows } from './viewerWindow';
import { BoundsStore, COMPOSE_RULES } from './windowBounds';

useSafeWorkingDirectory();
app.setName(APP_NAME);
// Development runs use their own data folder (Letterdock-dev), like they use their own
// AppUserModelID, so they never touch the installed app's data.
const dataDirOverride = readEnv('DATA_DIR');
app.setPath(
  'userData',
  dataDirOverride ?? join(app.getPath('appData'), app.isPackaged ? APP_NAME : `${APP_NAME}-dev`),
);
const registersWithWindows = mayRegisterWithWindows({ isPackaged: app.isPackaged, dataDirOverride });
// The first notification makes Electron register its exe with Windows (a CLSID key and a Start menu shortcut).
const notificationsAllowed = !app.isPackaged || registersWithWindows;
app.setAppUserModelId(resolveAppUserModelId(app.isPackaged));

// Must run before the app is ready. Remote email images load through this scheme (local cache).
protocol.registerSchemesAsPrivileged([
  { scheme: IMAGE_SCHEME, privileges: { standard: true, secure: true } },
  // The page that shows an attachment. It works only in the session of that page (preview/viewSession.ts).
  { scheme: VIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// The address of the development server. An installed app never reads it: it always shows its own files.
const rendererUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'] || undefined;
const isDev = !!rendererUrl;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void boot();
}

async function boot(): Promise<void> {
  const dataDir = app.getPath('userData');
  const settings = new SettingsStore(join(dataDir, 'settings.json'));
  const logsDir = join(dataDir, 'logs');
  const log = createLogger(logsDir, 'main', settings.get().verboseLogging);
  log.info({ version: app.getVersion() }, 'starting');
  if (settings.loadError) log.warn({ err: settings.loadError }, 'could not read the settings; using the defaults');

  await app.whenReady();
  Menu.setApplicationMenu(null); // the app has its own buttons; zoom keys are in navigation.ts
  nativeTheme.themeSource = settings.get().theme;

  const secrets = new SecretStore(join(dataDir, 'secrets.bin'), safeStorage, (m) => log.warn(m));
  await secrets.load();
  if (!secrets.available) {
    log.error('safeStorage encryption is not available; passwords cannot be stored');
  }

  // ---- remote image cache ----
  const imageCache = new ImageDiskCache(
    join(dataDir, 'image-cache'),
    settings.careful().imageCacheMaxMb * 1024 * 1024,
  );
  const images = new ImageService({ cache: imageCache, log });
  protocol.handle(IMAGE_SCHEME, images.handle);
  imageCache.setMaxAgeDays(settings.careful().imageCacheMaxAgeDays);
  // Clean up (size cap and age) at startup, then about once a day. Runs in the background.
  const cleanImages = () =>
    void imageCache.trim().catch((e) => log.warn({ err: String(e) }, 'image cache cleanup failed'));
  void imageCache
    .init()
    .then(cleanImages)
    .catch((e) => log.warn({ err: String(e) }, 'image cache startup failed'));
  setInterval(cleanImages, 24 * 60 * 60 * 1000).unref();

  let mainWindow: BrowserWindow | null = null;
  /** Main window and compose windows: the only windows allowed to call the API. */
  const appWindows = new Set<BrowserWindow>();
  const windows = () => BrowserWindow.getAllWindows();
  const send = (e: AppEvent) => broadcast(windows, e);

  // ---- tray icon (always there; close-to-tray and start-hidden depend on it) ----
  const tray = new AppTray((m) => log.warn(m));
  // The unread number is the taskbar overlay of every window (3.15), set through ITaskbarList3 at the real pixel
  // size of the screen; the main window title carries the count. LETTERDOCK_DEBUG_UNREAD=<n> forces the count in a dev run.
  const stripsDir = badgeStripsDir({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() });
  const strips = new Map<number, Electron.NativeImage>();
  const forcedUnread = debugUnreadOverride(process.env, app.isPackaged);
  if (forcedUnread !== null) log.warn({ forcedUnread }, 'LETTERDOCK_DEBUG_UNREAD is set: the unread count is forced');
  const badge = new UnreadBadge(
    {
      loadOverlay: () => new HiconOverlay(loadNativeOverlay()),
      cellPng: (text, size) => {
        let strip = strips.get(size);
        if (!strip) {
          strip = nativeImage.createFromPath(badgeStripPath(stripsDir, size));
          if (strip.isEmpty()) throw new Error(`badge strip ${size} could not be loaded`);
          strips.set(size, strip);
        }
        const cell = strip.crop(stripCropRect(size, text));
        if (cell.isEmpty()) throw new Error(`badge cell ${text}@${size} is empty`);
        return cell.toPNG();
      },
      imageFromPng: (png) => nativeImage.createFromBuffer(png),
      getScaleFactor: (w) => {
        try {
          return screen.getDisplayMatching((w as unknown as BrowserWindow).getBounds()).scaleFactor;
        } catch {
          return screen.getPrimaryDisplay().scaleFactor;
        }
      },
      setTrayDot: (on) => tray.setDot(on),
      onMode: (mode, detail) =>
        mode === 'native'
          ? log.info({ detail }, 'taskbar overlay: native (ITaskbarList3 at the real size) via ' + detail)
          : log.warn({ detail }, 'taskbar overlay: Electron fallback (16 px): ' + detail),
      onTransientError: (err) => log.debug({ err: String(err) }, 'taskbar overlay call failed, will retry'),
      forcedCount: forcedUnread,
    },
    { badgeTaskbar: settings.get().badgeTaskbar, badgeTray: settings.get().badgeTray },
  );
  screen.on('display-metrics-changed', () => badge.displayChanged());
  // Compose, viewer and print windows too: the grouped taskbar button shows the overlay of the window Windows picks.
  app.on('browser-window-created', (_e, w) => badge.attachWindow(w as unknown as BadgeWindowLike));
  /** Counts are only pushed when they change, so read them once at start and after an engine restart. */
  const readBadgeCounts = () =>
    void engine
      .request<{ unifiedInboxUnread: number }>('folders.counts')
      .then((c) => badge.setCountNow(c.unifiedInboxUnread))
      .catch(() => undefined);
  /** Windows is signing out or shutting down: never ask, never hold it up. */
  let sessionEnding = false;

  /** Quit and "Restart to update" (see quitFlow.ts for the order and the limits). */
  const quitFlow = new QuitFlow({
    composeWindows: () =>
      [...composeWindows].map((w) => ({
        close: () => w.close(),
        destroy: () => w.destroy(),
        crashed: () => w.isDestroyed() || w.webContents.isCrashed(),
        focus: () => {
          if (w.isDestroyed()) return;
          if (w.isMinimized()) w.restore();
          w.show();
          w.focus();
        },
      })),
    waitForSaves: () => waitForPendingSaves(3000),
    quitInfo: () => engine.request('quit.info'),
    sendNow: (limitMs) => engine.request('quit.sendNow', { limitMs }),
    ask: async (q) => {
      const opts = {
        type: 'warning' as const,
        title: 'Letterdock',
        message: q.message,
        detail: q.detail,
        buttons: [...QUIT_BUTTONS],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      };
      const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
      const res = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
      return res.response === 1;
    },
    // The last window may be gone already (no tray): the app that stays open needs one.
    stay: () => {
      if (!tray.available || (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible())) focusMain();
    },
    showSending: (n) => {
      if (n > 0) previews.closeAll('quit'); // (it would lie on top of what the window says now)
      tray.setClosing(n > 0);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('event', { type: 'app:closing', sending: n } satisfies AppEvent);
      }
    },
    hideWindows: () => {
      previews.closeAll('quit');
      tray.setClosing(true);
      for (const w of windows()) if (!w.isDestroyed()) w.hide();
    },
    shutdownEngine: (limitMs) => engine.shutdown(limitMs),
    dispose: () => {
      badge.dispose();
      tray.destroy();
    },
    log,
  });

  /** Windows asks whether it may sign out (and later does it): save the open drafts, without closing them. */
  const saveOpenDrafts = () => {
    for (const w of composeWindows) {
      if (!w.isDestroyed()) w.webContents.send('event', { type: 'app:saveDrafts' } satisfies AppEvent);
    }
  };
  /** Windows ends the session now. What is not finished in the next moments goes on at the next start. */
  const onSessionEnd = () => {
    if (sessionEnding) return;
    sessionEnding = true;
    log.info('Windows is signing out or shutting down');
    saveOpenDrafts();
    setTimeout(() => void waitForPendingSaves(1500).then(() => engine.shutdown(3000)), 300);
  };
  app.on('browser-window-created', (_e, w) => {
    w.on('query-session-end', saveOpenDrafts);
    w.on('session-end', onSessionEnd);
  });

  // ---- notifications ----
  const accountNames = new Map<string, string>();
  let engineRef: EngineHost | null = null;
  let emlRef: EmlOpener | null = null;
  const accountName = async (accountId: string): Promise<string> => {
    let n = accountNames.get(accountId);
    if (n === undefined && engineRef) {
      const list = await engineRef.request<Account[]>('accounts.list');
      accountNames.clear();
      for (const a of list) accountNames.set(a.id, a.displayName || a.email);
      n = accountNames.get(accountId);
    }
    return n ?? 'your account';
  };
  const focusMain = (messageId?: number) => {
    if (quitFlow.leaving) {
      // The engine is closing and may need some seconds: say so instead of doing nothing.
      if (quitFlow.done || !mainWindow || mainWindow.isDestroyed()) return;
      previews.close(mainWindow, 'quit');
      mainWindow.webContents.send('event', { type: 'app:closing', sending: 0, finishing: true } satisfies AppEvent);
      mainWindow.show();
      return;
    }
    const w = ensureMainWindow(false);
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    if (messageId === undefined) return;
    previews.close(w, 'another mail');
    send({ type: 'ui:openMessage', messageId });
  };
  // "Use Windows accent colour": every window hears about a new colour with the settings.
  settings.accent = () => {
    try {
      return accentHex(systemPreferences.getAccentColor());
    } catch {
      return undefined;
    }
  };
  if (process.platform === 'win32') {
    systemPreferences.on('accent-color-changed', () => {
      if (settings.get().useWindowsAccent) applySettingsChange({ useWindowsAccent: true });
    });
  }
  // Toast icons follow the Windows mode, not Letterdock's Theme setting.
  const windowsMode = new WindowsMode();
  if (process.platform === 'win32') {
    void windowsMode.refresh();
    nativeTheme.on('updated', () => void windowsMode.refresh());
  }
  const notifier = new Notifier({
    settings: () => settings.get(),
    isMainFocused: () =>
      !!mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      !mainWindow.isMinimized() &&
      mainWindow.isFocused(),
    accountName,
    focusMain: (message) =>
      message
        ? void openFromToast({ engine: (channel, payload) => engineRef!.request(channel, payload), openMessage: focusMain }, message)
        : focusMain(),
    show: (t) => {
      if (!notificationsAllowed || !Notification.isSupported()) return;
      const plain = () => {
        const n = new Notification({ title: t.title, body: t.lines.join('\n'), silent: t.silent, icon: appIconPath() });
        n.on('click', t.onClick);
        n.show();
      };
      // One-message notifications get Mark as read / Archive buttons (toast XML, Windows). Pressing
      // anything on such a toast arrives in Notification.handleActivation below. If Windows cannot
      // show the custom toast, a plain one is shown instead.
      if (process.platform === 'win32' && t.buttons && t.buttons.length > 0 && t.context) {
        try {
          const n = new Notification({
            toastXml: buildToastXml({
              title: t.title,
              lines: t.lines,
              silent: t.silent,
              context: t.context,
              buttons: t.buttons,
              buttonIcons: resolveToastIcons({
                dir: toastIconsDir({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() }),
                dark: toastIsDark(windowsMode.isDark, nativeTheme.shouldUseDarkColors),
                exists: existsSync,
              }),
            }),
          });
          n.on('failed', plain);
          n.show();
          return;
        } catch (e) {
          log.warn({ err: String(e) }, 'toast with buttons failed; showing a plain notification');
        }
      }
      plain();
    },
  });
  // Clicks and button presses on toasts with custom XML (also after a cold start).
  if (process.platform === 'win32' && notificationsAllowed) {
    Notification.handleActivation((details) => {
      void onToastActivation(
        {
          engine: (channel, payload) => engineRef!.request(channel, payload),
          mainVisible: () =>
            !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized(),
          sendToMain: (e) => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('event', e);
          },
          openMessage: (id) => focusMain(id),
          showPlain: (title, body) => {
            if (notificationsAllowed && Notification.isSupported()) new Notification({ title, body, icon: appIconPath() }).show();
          },
        },
        details,
      );
    });
  }
  const diskNotice = new DiskFullNotice();
  const onEngineEvent = (e: AppEvent) => {
    send(e);
    previews.engineEvent(e);
    if (e.type === 'notify:newMail') notifier.newMail(e.accountId, e.messages, e.archiveAvailable === true);
    else if (e.type === 'snooze:returned') notifier.snoozeReturned(e.accountId, e.messages);
    else if (e.type === 'account:authRequired') void notifier.authRequired(e.accountId);
    else if (e.type === 'account:status' && e.status.state === 'online') notifier.authResolved(e.status.accountId);
    else if (e.type === 'accounts:changed') accountNames.clear();
    else if (e.type === 'counts:changed') {
      tray.setUnread(e.unifiedInboxUnread);
      badge.onCounts(e.unifiedInboxUnread);
    } else if (e.type === 'disk:full') {
      const w = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() ? mainWindow : null;
      const message = diskNotice.next(w !== null);
      if (message) {
        w?.webContents.send('event', { type: 'ui:notice', id: 'diskFull', message } satisfies AppEvent);
        diskNotice.watch(
          () => statfs(dataDir).then((s) => s.bavail * s.bsize),
          () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('event', { type: 'ui:noticeGone', id: 'diskFull' } satisfies AppEvent);
          },
        );
      }
    } else if (e.type === 'disk:room') diskNotice.saved();
    else if (e.type === 'engine:restarted') {
      emlRef?.forgetAll();
      readBadgeCounts();
    }
  };

  // ---- Sign in with Microsoft ----
  const microsoft = new MicrosoftOAuth({
    clientId: () => settings.getOAuth().microsoft.effectiveClientId,
    tenant: () => settings.getOAuth().microsoft.tenant,
    openExternal: (url) => shell.openExternal(url),
  });
  const tokens = new TokenManager(secrets, microsoft);
  const oauth = new OAuthService({
    microsoft,
    tokens,
    getAccount: async (id) => {
      const list = await engineRef!.request<Account[]>('accounts.list');
      return list.find((a) => a.id === id) ?? null;
    },
    reconnect: (accountId) => engineRef!.request('accounts.reconnect', { accountId }),
  });

  const dbDialogs = new DbDialogs({
    show: (o) => dialog.showMessageBox(o),
    openUrl: (url) => shell.openExternal(url),
    showFile: (path) => shell.showItemInFolder(path),
    quit: () => app.quit(),
    dataDir,
  });
  /** What the engine was told about the network (at its start, or by the check below). */
  let engineOnline = true;
  const engine = new EngineHost({
    entry: join(__dirname, 'engine.js'),
    log,
    buildInit: (): EngineInit => ({
      dataDir,
      settings: settings.careful(),
      appVersion: app.getVersion(),
      online: (engineOnline = net.isOnline()),
    }),
    onEvent: onEngineEvent,
    onFatal: () => {
      log.fatal('engine crashed repeatedly');
      void import('electron').then(({ dialog }) =>
        dialog.showErrorBox(
          'Letterdock cannot continue',
          'The mail engine keeps stopping. Open the log folder from Settings and report the problem.',
        ),
      );
    },
    handleEngineRequest: createEngineBridge({ secrets, tokens, oauth }),
    onDbProblem: (problem, running) => dbDialogs.problem(problem, running),
    onSlowStart: (done) => void dbDialogs.slowStart(done),
    onRepaired: (summary) => {
      // Messages have other numbers now. Message windows are opened by number; the main window starts again
      // from nothing. Not the compose windows: they hold unsaved text and know their draft by its own id.
      viewers.closeMessages();
      previews.closeAll('repaired');
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
      void dbDialogs.repaired(summary);
    },
    watchdog: !isDev,
  });
  powerMonitor.on('resume', () => engine.resumed());
  engineRef = engine;
  /** Tell the engine something. A failure is logged: nobody waits for the answer. */
  const tellEngine = (channel: string, payload?: unknown): void =>
    void engine
      .request(channel, payload)
      .catch((e) => log.warn({ channel, err: toAppError(e) }, 'the engine did not take a message'));

  const preload = join(__dirname, '../preload/index.js');
  const composeBounds = new BoundsStore(join(dataDir, 'compose-window-state.json'), COMPOSE_RULES);
  const composeWindows = new Set<BrowserWindow>();
  const openDrafts = new OpenDrafts<BrowserWindow>();
  const createCompose = (req: PrepareComposeReq) => {
    const w = createComposeWindow({
      store: composeBounds,
      remember: () => settings.get().rememberComposeBounds,
      others: [...composeWindows],
      main: mainWindow,
      preload,
      rendererUrl,
      rendererDir: join(__dirname, '../renderer'),
      request: req,
    });
    appWindows.add(w);
    composeWindows.add(w);
    openDrafts.opened(w, req);
    w.on('closed', () => {
      openDrafts.closed(w);
      appWindows.delete(w);
      composeWindows.delete(w);
    });
  };
  const openCompose = (req: PrepareComposeReq) =>
    openDrafts.open(req, {
      create: createCompose,
      focus: focusWindow,
      draftOfRow: (messageId) => engine.request<string | null>('drafts.idOfRow', { messageId }),
      leaving: () => quitFlow.leaving, // the engine is closing: it could not be saved any more
    });
  const composeWindowOf = (sender: WebContents) => [...composeWindows].find((c) => !c.isDestroyed() && c.webContents === sender);

  const viewers = new ViewerWindows({
    preload,
    rendererUrl,
    rendererDir: join(__dirname, '../renderer'),
    stateFile: join(dataDir, 'viewer-window-state.json'),
    getMain: () => mainWindow,
    onCreated: (w) => {
      appWindows.add(w);
      w.on('closed', () => appWindows.delete(w));
    },
  });
  // ---- attachments shown inside Letterdock (DESIGN-SPEC 3.17) ----
  const previews = new Previews({
    engine,
    rendererDir: join(__dirname, '../renderer'),
    mainWindow: () => mainWindow,
    accent: () => settings.get().windowsAccent ?? null,
    openCompose,
    log,
  });
  // ---- .eml files (DESIGN-SPEC 3.14) ----
  const eml = new EmlOpener({
    engineOpen: (req) => engine.request('eml.open', req),
    engineClose: (token) => engine.request('eml.close', { token }),
    openWindow: (token, onClosed) => {
      const w = viewers.openEml(token, onClosed);
      return {
        focus: () => {
          if (w.isDestroyed()) return;
          if (w.isMinimized()) w.restore();
          w.show();
          w.focus();
        },
      };
    },
    log,
  });
  emlRef = eml;
  const printTemp = join(app.getPath('temp'), 'letterdock-print');
  void cleanPrintTemp(printTemp);

  // ---- automatic updates (GitHub Releases). Packaged builds only. ----
  const updater = new AppUpdater({
    updater: app.isPackaged ? await loadAutoUpdater(log) : noopUpdater(),
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    log,
    autoCheckEnabled: () => settings.careful().autoUpdateCheck,
    // electron-updater makes its requests in this named session.
    resetNetwork: async () => {
      const ses = session.fromPartition('electron-updater', { cache: false });
      await ses.clearCache();
      await ses.closeAllConnections();
    },
    emit: (status) => send({ type: 'update:status', status }),
    // The same steps as a normal quit, done BEFORE the installer starts. A message window that does not
    // close (its draft could not be saved) stops the update; Letterdock stays open and usable.
    prepareInstall: async () => {
      if (!(await quitFlow.run('install'))) {
        throw new AppException('CANCELLED', 'The update waits: a message window is still open. Save or close it, then restart again.');
      }
      // The engine is closed. If the installer does not end this process, start again instead of
      // staying behind without a mail engine.
      setTimeout(() => {
        log.error('the update did not start; starting Letterdock again');
        app.relaunch();
        app.exit(0);
      }, 30_000);
    },
  });

  const mainHandlers = createMainHandlers({
    updater,
    settings,
    imageCache,
    engine,
    log,
    logsDir,
    dbPath: join(dataDir, 'mail.db'),
    getWindow: () => mainWindow,
    oauth,
    openCompose,
    openViewer: (messageId) => void viewers.open(messageId),
    eml,
    onSettingsChanged: (patch) => applySettingsChange(patch),
    print: { imagesHandle: images.handle, tempDir: printTemp },
    showUndoInMain: (e) => relayUndoToMain(mainWindow, e),
    openSettingsInMain: (section, anchor) => {
      focusMain();
      previews.close(mainWindow, 'Settings');
      send({ type: 'ui:openSettings', section, ...(anchor ? { anchor } : {}) });
      return true;
    },
    showTestNotification: () => notifier.showTest(),
  });

  registerIpc({
    engine,
    mainHandlers: { ...mainHandlers, ...previews.handlers() } as never,
    log,
    isTrustedSender: (event) => {
      for (const w of appWindows) {
        if (
          !w.isDestroyed() &&
          event.sender === w.webContents &&
          event.senderFrame === w.webContents.mainFrame
        ) {
          return true;
        }
      }
      return false;
    },
    onDraft: (sender, draftId) => {
      const w = composeWindowOf(sender);
      const other = w && openDrafts.prepared(w, draftId);
      if (!other) return;
      // Another window shows this draft already. (Nothing was typed in the new one: it never showed the text.)
      setImmediate(() => !w.isDestroyed() && w.destroy()); // (after its answer has left)
      focusWindow(other);
    },
    onNoDraft: (sender) => {
      const w = composeWindowOf(sender);
      if (w) openDrafts.failed(w);
    },
  });

  hardenSessions(isDev, previews);
  engine.start();

  const trayOk = tray.create({
    open: () => focusMain(),
    newMail: () => openCompose({ mode: 'new' }),
    checkMail: () => tellEngine('sync.all'),
    quit: () => app.quit(),
  });
  if (!trayOk) log.warn('could not create the tray icon; close-to-tray is off for this run');

  /** Creates the main window if it does not exist (or was closed) and returns it. */
  function ensureMainWindow(startHidden: boolean): BrowserWindow {
    if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
    const w = createMainWindow({
      preload,
      stateFile: join(dataDir, 'window-state.json'),
      rendererUrl,
      rendererFile: join(__dirname, '../renderer/index.html'),
      startHidden,
    });
    mainWindow = w;
    appWindows.add(w);
    badge.attachWindow(w as unknown as BadgeWindowLike, { main: true });
    w.on('close', (e) => {
      const ending = quitFlow.done || sessionEnding;
      if (mainCloseAction(settings.get(), ending, tray.available) === 'hide') {
        e.preventDefault();
        w.hide();
      } else if (!ending && windows().every((x) => x === w || x.isDestroyed())) {
        // Closing the last window ends the app: go through the quit steps while the window is still there.
        e.preventDefault();
        app.quit();
      }
    });
    w.on('closed', () => {
      appWindows.delete(w);
      if (mainWindow === w) mainWindow = null;
    });
    return w;
  }

  /** Reacts to a changed setting: login item, log level, and tells every window. */
  function applySettingsChange(patch: Partial<AppSettings> | null): void {
    const next = settings.get();
    if (patch === null || patch.verboseLogging !== undefined) {
      log.level = next.verboseLogging ? 'debug' : 'info';
    }
    if (
      patch !== null &&
      (patch.launchAtLogin !== undefined || patch.startMinimizedToTray !== undefined)
    ) {
      applyLoginItem();
    }
    if (patch === null || patch.badgeTaskbar !== undefined || patch.badgeTray !== undefined) {
      badge.settingsChanged(next);
    }
    send({ type: 'settings:changed', settings: next, oauth: settings.getOAuth() });
    previews.lookChanged();
  }

  /** Windows start-at-sign-in. Installed builds only: a dev or test run must never register itself. */
  function applyLoginItem(): void {
    if (!registersWithWindows) return;
    try {
      app.setLoginItemSettings(loginItemOptions(settings.get()));
    } catch (e) {
      log.warn({ err: String(e) }, 'could not set the start-at-sign-in option');
    }
  }
  settings.whenRead(applyLoginItem); // (a default must not turn off what the user chose)

  // (A window that was shown cannot be taken back.)
  if (trayOk && process.argv.includes(HIDDEN_ARG)) settings.waitABit();
  const firstWindow = ensureMainWindow(shouldStartHidden(process.argv.slice(1), settings.get(), trayOk));
  let firstLoaded = false;
  firstWindow.webContents.once('did-finish-load', () => (firstLoaded = true));
  settings.whenRead(() => {
    if (settings.wasReset) noticeWhenSeen(firstWindow, { type: 'ui:notice', id: 'settingsReset', message: SETTINGS_RESET_NOTICE }, firstLoaded);
    if (!settings.wasLate) return;
    log.info('the settings can be read now');
    void settingsArrived({
      settings,
      setTheme: (theme) => (nativeTheme.themeSource = theme),
      imageCache,
      engine,
      log,
      changed: () => applySettingsChange(null),
    });
  });
  readBadgeCounts();

  // mailto: links and .eml files. A second launch (the user clicked a link or opened a file while we
  // run) arrives as an argument.
  const openMailto = (url: string) => openCompose({ mode: 'new', mailto: url });
  const mainVisible = () =>
    !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized();
  /**
   * Opens .eml files from the command line. A problem is shown in a toast in the main window; when
   * the app was just started by the file (or the main window is hidden in the tray) nobody would see
   * that, so a small error window opens instead (3.14.4).
   */
  const openEmlFiles = async (paths: string[], startup: boolean): Promise<void> => {
    const res = await eml.openPaths(paths);
    const toastable = !startup && mainVisible();
    if (res.errors.length > 0 && !toastable) {
      viewers.openEmlError(res.errors.map((e) => ({ code: e.code, fileName: e.fileName })));
      return;
    }
    for (const e of res.errors) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('event', { type: 'ui:emlNotice', tone: 'error', message: e.message } satisfies AppEvent);
      }
    }
    if (res.notice && toastable && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('event', { type: 'ui:emlNotice', tone: 'info', message: res.notice } satisfies AppEvent);
    }
  };
  app.on('second-instance', (_e, argv) => {
    const args = argv.slice(1);
    const mailto = findMailtoArg(args);
    const emlPaths = findEmlArgs(args);
    if (mailto) openMailto(mailto);
    if (emlPaths.length > 0) void openEmlFiles(emlPaths, false);
    if (!mailto && emlPaths.length === 0 && !isHiddenOnlyLaunch(args, false)) focusMain();
  });
  app.on('open-url', (e, url) => {
    // macOS-style delivery; kept so the handler works if the code is ever built there.
    const mailto = findMailtoArg([url]);
    if (!mailto) return;
    e.preventDefault();
    openMailto(mailto);
  });
  registerMailtoHandler(dataDir, log);
  const firstMailto = findMailtoArg(process.argv.slice(1));
  if (firstMailto) openMailto(firstMailto);
  const firstEml = findEmlArgs(process.argv.slice(1));
  if (firstEml.length > 0) void openEmlFiles(firstEml, true);

  // The PC woke up or was unlocked: the engine reconnects at once and, because the clock may have
  // jumped, looks at scheduled mail again.
  powerMonitor.on('resume', () => tellEngine('scheduled.recheck', { reason: 'resume' }));
  powerMonitor.on('unlock-screen', () => tellEngine('scheduled.recheck', { reason: 'unlock' }));

  // On battery the engine skips the background download of old mail (new mail still downloads).
  const sendPower = (onBattery: boolean) => tellEngine('system.powerChanged', { onBattery });
  powerMonitor.on('on-battery', () => sendPower(true));
  powerMonitor.on('on-ac', () => sendPower(false));
  if (powerMonitor.isOnBatteryPower()) sendPower(true);

  // Tell the engine when the network goes up or down. (A new engine is told when it starts.)
  setInterval(() => {
    const online = net.isOnline();
    if (online === engineOnline) return;
    engineOnline = online;
    tellEngine('system.networkChanged', { online });
  }, 5000).unref();

  app.on('window-all-closed', () => {
    app.quit();
  });
  updater.start();
  let exiting = false;
  app.on('before-quit', (e) => {
    if (quitFlow.done && !exiting) {
      exiting = true;
      exitSoon({
        exit: () => setTimeout(() => app.exit(0), 100), // (the log writes its last line meanwhile)
        warn: (m) => log.warn(m),
      });
    }
    if (quitFlow.done || sessionEnding) return;
    e.preventDefault();
    void quitFlow.run('quit').then((ok) => {
      if (ok) app.quit();
    });
  });
}

/** Loads electron-updater (only when packaged) and routes its log lines to our logger. */
async function loadAutoUpdater(log: Logger): Promise<UpdaterLike> {
  const mod = (await import('electron-updater')) as unknown as {
    autoUpdater?: UpdaterLike;
    default?: { autoUpdater: UpdaterLike };
  };
  const u = (mod.autoUpdater ?? mod.default?.autoUpdater) as UpdaterLike;
  u.logger = {
    // "Checking..." and "not available" are said by AppUpdater too.
    info: (m: unknown) =>
      log[/^checking for update|is not available/i.test(String(m)) ? 'debug' : 'info']({ src: 'updater' }, String(m)),
    warn: (m: unknown) => log.warn({ src: 'updater' }, String(m)),
    // AppUpdater logs every error itself, in one line.
    error: (m: unknown) => log.debug({ src: 'updater' }, String(m)),
    debug: (m: unknown) => log.debug({ src: 'updater' }, String(m)),
  };
  return u;
}

/** Stand-in for development runs: AppUpdater never touches it because it is not packaged. */
function noopUpdater(): UpdaterLike {
  return {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    allowDowngrade: false,
    on: () => undefined,
    checkForUpdates: () => Promise.resolve(null),
    quitAndInstall: () => undefined,
  };
}

/**
 * Registers Letterdock as a mailto: handler. Installed builds only (a dev or test run must never take
 * over mailto: links). The uninstaller removes the entry again (build/installer.nsh). Windows still asks the user to choose the default app (Settings > Default apps);
 * this just makes us a candidate. Done once per installed version and path.
 */
function registerMailtoHandler(dataDir: string, log: Logger): void {
  if (!registersWithWindows) return;
  const marker = join(dataDir, 'mailto-registered.txt');
  const stamp = `${app.getVersion()}|${process.execPath}`;
  try {
    if (existsSync(marker) && readFileSync(marker, 'utf8') === stamp) return;
    const ok = app.setAsDefaultProtocolClient('mailto');
    log.info({ ok }, 'registered as mailto: handler');
    if (ok) writeFileSync(marker, stamp);
  } catch (e) {
    log.warn({ err: String(e) }, 'could not register as mailto: handler');
  }
}

/** CSP header (production), permission lockdown, navigation guards. */
function hardenSessions(dev: boolean, previews: Previews): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);

  if (!dev) {
    const csp = APP_CSP;
    ses.webRequest.onHeadersReceived((details, cb) => {
      cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
    });
  }

  app.on('web-contents-created', (_e, contents) => {
    if (previews.isView(contents)) return; // It has much stricter guards of its own (preview/viewHost.ts).
    guardContents(contents, {
      own: { rendererUrl, rendererDir: join(__dirname, '../renderer') },
      isPackaged: app.isPackaged,
      openExternal: (url) => shell.openExternal(url),
      toggleFullScreen: (c) => {
        const w = BrowserWindow.fromWebContents(c);
        if (!w || w.isDestroyed()) return;
        // Never into full screen with a file of a stranger on top of the window. (Its keys are caught before already.)
        if (!w.isFullScreen() && previews.isOpen(w)) return;
        w.setFullScreen(!w.isFullScreen());
      },
      previewTakesKey: (c, input) => previews.takesKey(c, input),
    });
  });
}
