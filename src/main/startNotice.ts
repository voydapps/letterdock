// One line in the main window after the start, when the user can see it (the app may start in the tray).

export const SETTINGS_RESET_NOTICE =
  'Your settings file was damaged, so Letterdock uses the default settings. The damaged file was kept.';

/** The page needs a moment after it has loaded before it listens. */
const LISTENS_MS = 1500;

export interface NoticeWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  once(event: 'show', run: () => void): unknown;
  webContents: { once(event: 'did-finish-load', run: () => void): unknown; send(channel: string, event: unknown): void };
}

/** `loaded`: the page is there already. */
export function noticeWhenSeen(win: NoticeWindow, message: string, loaded = false): void {
  const tell = () =>
    void setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.send('event', { type: 'ui:emlNotice', tone: 'error', message });
    }, LISTENS_MS);
  const whenShown = () => {
    if (win.isDestroyed()) return;
    if (win.isVisible()) tell();
    else win.once('show', tell);
  };
  if (loaded) whenShown();
  else win.webContents.once('did-finish-load', whenShown);
}
