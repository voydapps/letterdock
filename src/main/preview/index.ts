// Puts the attachment preview (DESIGN-SPEC 3.17) into the app: src/main/index.ts makes one and tells it what happens.
import { join } from 'node:path';
import { app, BrowserWindow, clipboard, dialog, nativeTheme, net, shell, type WebContents } from 'electron';
import type { AppEvent, IpcReq, IpcRes, PrepareComposeReq } from '../../shared/ipc';
import type { PreviewMainChannel } from '../../shared/channels';
import { AppException, DISK_FULL_TEXT, isDiskFull } from '../../shared/errors';
import { attachmentDialog } from '../attachmentOpen';
import type { Logger } from '../logger';
import { copyMailFile, markMailFile, writeMailFile } from '../mailFile';
import { PreviewManager, type HostWindow } from './manager';
import { linkQuestion } from './links';
import type { EngineCalls, HeldFile } from './source';
import { ViewHost, watchWindow } from './viewHost';

export { VIEW_SCHEME } from './viewSession';

type Handlers = { [C in PreviewMainChannel]: (req: IpcReq<C>, from: WebContents) => Promise<IpcRes<C>> | IpcRes<C> };

export interface PreviewOptions {
  engine: EngineCalls;
  /** out/renderer */
  rendererDir: string;
  mainWindow: () => BrowserWindow | null;
  /** The Windows accent colour (`#rrggbb`), when the app uses it. */
  accent: () => string | null;
  openCompose: (req: PrepareComposeReq) => void | Promise<void>;
  log: Logger;
}

export class Previews {
  private readonly host: ViewHost;
  private readonly manager: PreviewManager;

  constructor(private readonly o: PreviewOptions) {
    this.host = new ViewHost(join(o.rendererDir, 'preview'));
    this.manager = new PreviewManager({
      engine: o.engine,
      createView: this.host.createView,
      watchWindow,
      isMain: (w) => w.id === o.mainWindow()?.id,
      online: () => net.isOnline(),
      look: () => ({ dark: nativeTheme.shouldUseDarkColors, accent: o.accent() }),
      saveFile: (w, f) => this.save(w, f),
      openFile: (w, f) => this.openElsewhere(w, f),
      askLink: (w, link, filename) => this.askLink(w, link, filename),
      log: o.log,
    });
    nativeTheme.on('updated', () => this.manager.lookChanged());
  }

  /** The guards of the app windows are not for these. */
  isView(contents: WebContents): boolean {
    return this.host.isView(contents);
  }

  /** A key in a window of the app. True: the window does not get it. */
  takesKey(contents: WebContents, input: Electron.Input): boolean {
    const w = BrowserWindow.fromWebContents(contents);
    return w !== null && this.manager.key(w, input);
  }

  isOpen(w: BrowserWindow): boolean {
    return this.manager.isOpen(w);
  }

  /** Before the app shows something else in this window. */
  close(w: BrowserWindow | null, why: string): void {
    if (w) this.manager.close(w, why);
  }

  closeAll(why: string): void {
    this.manager.closeAll(why);
  }

  engineEvent(e: AppEvent): void {
    this.manager.engineEvent(e);
  }

  /** The accent colour of the app changed. */
  lookChanged(): void {
    this.manager.lookChanged();
  }

  handlers(): Handlers {
    const windowOf = (c: WebContents): BrowserWindow => {
      const w = BrowserWindow.fromWebContents(c);
      if (!w) throw new AppException('INVALID_INPUT', 'Request rejected.');
      return w;
    };
    const of = (c: WebContents, opening: number) => this.manager.of(windowOf(c), opening);
    const use = async (c: WebContents, opening: number, how: 'save' | 'open') => {
      const p = of(c, opening);
      if (!p) throw new AppException('INVALID_INPUT', 'No preview is open.');
      return p.use(how);
    };
    return {
      'preview.open': ({ opening, ...source }, from) => this.manager.open(windowOf(from) as unknown as HostWindow, source, opening),
      'preview.close': (r, from) => this.manager.close(windowOf(from), 'button', r.opening),
      'preview.step': (r, from) => of(from, r.opening)?.step(r.by),
      'preview.retry': (r, from) => of(from, r.opening)?.retry(),
      'preview.layout': ({ strip, opening, ...rect }, from) => of(from, opening)?.layout(rect, strip),
      'preview.focus': (r, from) => of(from, r.opening)?.focus(r.at),
      'preview.saveAs': async (r, from) => ({ saved: await use(from, r.opening, 'save') }),
      'preview.openWith': async (r, from) => void (await use(from, r.opening, 'open')),
    };
  }

  private async save(host: HostWindow, file: HeldFile): Promise<boolean> {
    const res = await dialog.showSaveDialog(host as unknown as BrowserWindow, { defaultPath: join(app.getPath('downloads'), file.filename) });
    if (res.canceled || !res.filePath) return false;
    try {
      if (file.path !== undefined) await copyMailFile(file.path, res.filePath);
      else await writeMailFile(res.filePath, file.data!);
    } catch (e) {
      if (isDiskFull(e)) throw new AppException('DB_ERROR', DISK_FULL_TEXT);
      throw e;
    }
    return true;
  }

  /** The same steps as "Open" on an attachment (handlers.ts). */
  private async openElsewhere(host: HostWindow, file: HeldFile): Promise<void> {
    if (file.path === undefined) throw new AppException('INVALID_INPUT', 'Save the file first.');
    // Only files with a well-known harmless ending come here, so there is normally no question.
    const ask = attachmentDialog(file.filename, file.path);
    if (ask) {
      const { choices, ...opts } = ask;
      const { response } = await dialog.showMessageBox(host as unknown as BrowserWindow, opts);
      if (choices[response] === 'save') await this.save(host, file);
      if (choices[response] !== 'open') return;
    }
    await markMailFile(file.path);
    const err = await shell.openPath(file.path);
    if (err) throw new AppException('INTERNAL', 'Could not open the attachment.', { details: err });
  }

  private async askLink(host: HostWindow, link: string, filename: string): Promise<boolean> {
    const q = linkQuestion(link, filename);
    if (!q) return false;
    const { href, mail, choices, ...opts } = q;
    const { response } = await dialog.showMessageBox(host as unknown as BrowserWindow, { type: 'question', ...opts });
    const choice = choices[response] ?? 'cancel';
    if (choice === 'copy') clipboard.writeText(href);
    else if (choice === 'open' && mail) await this.o.openCompose({ mode: 'new', mailto: href });
    else if (choice === 'open') await shell.openExternal(href);
    return true;
  }
}
