// The only place where the preview pages get anything from: an in-memory session of their own, without a way to the
// network, and the scheme letterdock-view: that works in this session only. Each view has its own random address; it
// serves the built preview page (out/renderer/preview, nothing else), its file one time, and the channel
// (shared/previewChannel.ts). Made on the first preview, so an app without a preview pays nothing.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { session, type OnBeforeRequestListenerDetails, type Session, type WebContents } from 'electron';
import { CommandLine, readSignal, RequestMeter } from './channel';
import type { PreviewSignal } from '../../shared/previewChannel';

export const VIEW_SCHEME = 'letterdock-view';
const DEAD_PROXY = 'http://127.0.0.1:1';
const PARTITION = 'letterdock-view'; // no "persist:" = in memory only

/**
 * Tested with every kind of file in docs: no violation. No inline script or style, nothing from outside.
 *  - WebAssembly may run ('wasm-unsafe-eval'), in this page only: scans in JPEG 2000 take ten times as long without it.
 *    It allows no `eval`.
 *  - `sandbox` without `allow-modals`: `window.print()` does nothing. (It opened the print dialog of Windows, and main
 *    stood still until then.) `allow-forms` is for the password.
 */
export const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  'sandbox allow-scripts allow-same-origin allow-forms',
].join('; ');

/** What the page never needs. Without the first one a small window with anything in it could stay above all others. */
export const PERMISSIONS_POLICY = ['picture-in-picture', 'fullscreen', 'clipboard-read', 'clipboard-write', 'display-capture', 'camera', 'microphone', 'geolocation', 'publickey-credentials-get', 'publickey-credentials-create']
  .map((name) => `${name}=()`)
  .join(', ');

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
};

/** The file of a view: sent one time, and only for its token. */
export interface FileToSend {
  mime: string;
  size: number;
  open: () => ReadableStream<Uint8Array> | Uint8Array;
}

/** What one view may load, by its address. */
export class ServedView {
  /** The part of the address that nobody can guess. */
  readonly host = randomBytes(24).toString('hex');
  readonly commands = new CommandLine();
  contentsId: number | null = null;
  private token: string | null = null;
  private file: FileToSend | null = null;
  private lastSignal = 0;
  private readonly meter: RequestMeter;

  constructor(
    private readonly on: { signal: (s: PreviewSignal) => void; tooMuch: () => void },
    now?: () => number,
  ) {
    this.meter = new RequestMeter(now);
  }

  get origin(): string {
    return `${VIEW_SCHEME}://${this.host}`;
  }

  /** The path for the page. An earlier one is worth nothing from now on. */
  offer(file: FileToSend): string {
    this.token = randomBytes(24).toString('hex');
    this.file = file;
    return `/file/${this.token}`;
  }

  /** May these web contents load this address? (Asked before anything is sent.) */
  allows(d: { url: string; method: string; contentsId: number | undefined; type: string }): boolean {
    if (this.meter.tooMany()) {
      this.on.tooMuch();
      return false;
    }
    if (d.method !== 'GET' || d.type === 'subFrame') return false;
    const path = d.url.slice(this.origin.length);
    if (d.type === 'mainFrame') return d.contentsId === this.contentsId && path === '/index.html';
    // The worker threads of PDF.js may come without a number: they get the parts of the page, never the file or the channel.
    return d.contentsId === this.contentsId || (d.contentsId === undefined && !/^\/(file|signal|commands)\b/.test(path));
  }

  answer(url: string): Response | null {
    const path = url.slice(this.origin.length);
    if (path === '/commands') {
      const lines = this.commands.open();
      return lines ? new Response(lines, { headers: { 'Content-Type': 'application/x-ndjson', ...SAFE } }) : gone();
    }
    if (path.startsWith('/signal/')) {
      const got = readSignal(url, this.lastSignal);
      if (got) {
        this.lastSignal = got.seq;
        this.on.signal(got.signal);
      }
      return new Response(null, { status: 204 });
    }
    if (path.startsWith('/file/')) {
      const file = this.token !== null && path === `/file/${this.token}` ? this.file : null;
      if (!file) return gone();
      this.token = null;
      this.file = null;
      return new Response(file.open() as BodyInit, { headers: { 'Content-Type': file.mime, 'Content-Length': String(file.size), ...SAFE } });
    }
    return null;
  }

  close(): void {
    this.token = null;
    this.file = null;
    this.commands.close();
  }
}

type BodyInit = ConstructorParameters<typeof Response>[0];
const SAFE = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'X-DNS-Prefetch-Control': 'off' };
const gone = () => new Response(null, { status: 404 });

/** The built page: plain names in plain folders, no way out of the folder. */
export function pageFile(path: string): string | null {
  return /^(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*){1,4}$/.test(path) && !path.includes('..') ? path.slice(1) : null;
}

export class ViewSession {
  private views = new Map<string, ServedView>();
  private made: { session: Session; ready: Promise<void> } | null = null;

  /** `pageDir`: out/renderer/preview. */
  constructor(private readonly pageDir: string) {}

  /** Is this a preview page (or trying to be one)? */
  owns(contents: WebContents): boolean {
    return this.made !== null && contents.session === this.made.session;
  }

  add(view: ServedView): void {
    this.views.set(view.host, view);
  }

  /** Also forgets what the page stored: it stays in the memory of main otherwise. Only of this view: another window can have one. */
  remove(view: ServedView): void {
    this.views.delete(view.host);
    view.close();
    void this.made?.session.clearStorageData({ origin: view.origin }).catch(() => undefined);
  }

  get(): { session: Session; ready: Promise<void> } {
    if (this.made) return this.made;
    const ses = session.fromPartition(PARTITION, { cache: false });
    ses.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler(null);
    ses.on('will-download', (ev) => ev.preventDefault());
    ses.webRequest.onBeforeRequest((d, answer) => answer({ cancel: !this.allowed(d) }));
    ses.protocol.handle(VIEW_SCHEME, (r) => this.serve(r));
    // Whatever no other rule sees goes to a proxy that is not there ("direct" would let it out, and without a setting
    // Windows looks for a proxy on the network). It does not stop "dns-prefetch": a page that is taken over could write
    // what it knows, also a password that was typed, into a host name and make Windows look it up. The content policy
    // and X-DNS-Prefetch-Control do not stop that either. The switch in viewHost.ts does.
    const ready = ses.setProxy({ mode: 'fixed_servers', proxyRules: DEAD_PROXY, proxyBypassRules: '<-loopback>' });
    return (this.made = { session: ses, ready });
  }

  private viewOf(url: string): ServedView | null {
    const m = /^letterdock-view:\/\/([0-9a-f]{48})\//.exec(url);
    return m ? (this.views.get(m[1]!) ?? null) : null;
  }

  private allowed(d: OnBeforeRequestListenerDetails): boolean {
    // Made by the page itself (a font or a picture of the file). Never a page or a frame.
    if (/^(blob|data):/i.test(d.url)) return d.resourceType !== 'mainFrame' && d.resourceType !== 'subFrame';
    return this.viewOf(d.url)?.allows({ url: d.url, method: d.method, contentsId: d.webContentsId, type: d.resourceType }) ?? false;
  }

  private async serve(r: Request): Promise<Response> {
    const view = r.method === 'GET' ? this.viewOf(r.url) : null;
    if (!view) return gone();
    const special = view.answer(r.url);
    if (special) return special;
    const name = pageFile(r.url.slice(view.origin.length));
    if (!name) return gone();
    try {
      const data = await readFile(join(this.pageDir, name));
      return new Response(data, {
        headers: { 'Content-Type': MIME[extname(name)] ?? 'application/octet-stream', 'Content-Security-Policy': PREVIEW_CSP, 'Permissions-Policy': PERMISSIONS_POLICY, ...SAFE },
      });
    } catch {
      return gone();
    }
  }
}
