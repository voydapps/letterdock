// Main-process guards: own pages only, no frame navigation, keys that the old menu gave, Windows programs by full path,
// special network ranges, and redirects that must fail quietly.
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { readdirSync, readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appKey, guardContents, isOwnPage, mayFrameNavigate, nextZoomLevel } from '../../src/main/navigation';
import { system32Dir, system32File, useSafeWorkingDirectory } from '../../src/main/systemPaths';
import { isPrivateIp } from '../../src/main/imageCache/ssrf';
import { fetchImage } from '../../src/main/imageCache/fetcher';
import { startLoopback } from '../../src/main/oauth/loopback';
import { fetchHttpsOnly } from '../../src/engine/accounts/autodiscover';

const dir = 'C:\\Users\\Anna B\\AppData\\Local\\Programs\\letterdock\\resources\\app.asar\\out\\renderer';
const own = { rendererUrl: undefined, rendererDir: dir };
const page = 'file:///C:/Users/Anna%20B/AppData/Local/Programs/letterdock/resources/app.asar/out/renderer/index.html';

describe('pages a window may show', () => {
  it('only the three pages of the app', () => {
    expect(isOwnPage(page, own)).toBe(true);
    expect(isOwnPage(`${page}#x=1`, own)).toBe(true);
    expect(isOwnPage(page.replace('index', 'viewer').replace('C:', 'c:'), own)).toBe(true);
    expect(isOwnPage(page.replace('index', 'compose'), own)).toBe(true);
    for (const bad of [
      page.replace('index', 'other'),
      page.replace('/index.html', '/../main/index.js'),
      page.replace('file:///', 'file://server/'),
      'file://server/share/index.html',
      'file:///C:/Users/anna/Downloads/index.html',
      'https://example.com/index.html',
      'http://localhost:5173/',
      'about:blank',
      'nonsense',
    ])
      expect(isOwnPage(bad, own), bad).toBe(false);
  });
  it('in development: the server itself, not an address that only starts the same', () => {
    const dev = { rendererUrl: 'http://localhost:5173', rendererDir: dir };
    expect(isOwnPage('http://localhost:5173/viewer.html#msg=1', dev)).toBe(true);
    expect(isOwnPage('http://localhost:51730/', dev)).toBe(false);
    expect(isOwnPage('http://localhost:5173.other.example/', dev)).toBe(false);
  });
  it('frames never go to an address', () => {
    expect(mayFrameNavigate('about:srcdoc')).toBe(true);
    for (const u of ['https://a.example/', 'file://server/share', page, 'data:text/html,x', '']) expect(mayFrameNavigate(u), u).toBe(false);
  });

  it('puts the guards on every window', () => {
    const on = new Map<string, (...a: never[]) => void>();
    let openHandler: ((d: { url: string }) => { action: string }) | null = null;
    const openExternal = vi.fn(async () => undefined);
    const contents = {
      on: (n: string, f: (...a: never[]) => void) => on.set(n, f),
      setWindowOpenHandler: (f: typeof openHandler) => (openHandler = f),
      getZoomLevel: () => 0,
      setZoomLevel: vi.fn(),
    };
    guardContents(contents as never, { own, isPackaged: true, openExternal, toggleFullScreen: vi.fn(), previewTakesKey: () => false });
    const fire = (name: string, ev: object, ...rest: unknown[]) => {
      const e = { ...ev, preventDefault: vi.fn() };
      (on.get(name) as unknown as (...a: unknown[]) => void)(e, ...rest);
      return e.preventDefault.mock.calls.length > 0;
    };
    expect(fire('will-frame-navigate', { isMainFrame: false, url: 'file://server/share' })).toBe(true);
    expect(fire('will-frame-navigate', { isMainFrame: false, url: 'https://a.example/' })).toBe(true);
    expect(fire('will-frame-navigate', { isMainFrame: false, url: 'about:srcdoc' })).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();
    expect(fire('will-navigate', {}, page)).toBe(false);
    expect(fire('will-navigate', {}, 'file://server/share')).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(fire('will-navigate', {}, 'https://a.example/')).toBe(true);
    expect(openExternal).toHaveBeenCalledWith('https://a.example/');
    expect(openHandler!({ url: 'file://server/share' })).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(fire('will-attach-webview', {})).toBe(true);
    expect(fire('before-input-event', {}, { type: 'keyDown', key: '=', control: true, shift: false, alt: false, meta: false })).toBe(true);
    expect(contents.setZoomLevel).toHaveBeenCalledWith(0.5);
  });

  it('every window has the developer tools off in an installed app, and only index.ts reads the dev address', () => {
    const main = join(__dirname, '..', '..', 'src', 'main');
    const files = readdirSync(main, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
    for (const f of files) {
      const src = readFileSync(join(main, f), 'utf8');
      const prefs = src.match(/nodeIntegration: false,/g)?.length ?? 0;
      expect(src.match(/devTools: (!app\.isPackaged|false),/g)?.length ?? 0, f).toBe(prefs);
      const dev = src.match(/process\.env\['ELECTRON_RENDERER_URL'\]/g)?.length ?? 0;
      expect(dev, f).toBe(f === 'index.ts' ? 1 : 0);
      if (dev) expect(src).toContain("app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL']");
      // Programs and libraries of Windows are never started by their bare name.
      expect(src, f).not.toMatch(/(execFile|spawn|exec|load)\(\s*['"`][^'"`]*\.(exe|dll|cmd|bat)/);
    }
  });
});

describe('keys of the old menu', () => {
  const k = (key: string, over: object = {}) => ({ type: 'keyDown', key, control: true, shift: false, alt: false, meta: false, ...over });
  it('zoom, full screen, and the tools only in development', () => {
    expect(appKey(k('='), true)).toBe('zoomIn');
    expect(appKey(k('+', { shift: true }), true)).toBe('zoomIn');
    expect(appKey(k('-'), true)).toBe('zoomOut');
    expect(appKey(k('0'), true)).toBe('zoomReset');
    expect(appKey(k('F11', { control: false }), true)).toBe('fullScreen');
    expect(appKey(k('I', { shift: true }), true)).toBeNull();
    expect(appKey(k('F12', { control: false }), true)).toBeNull();
    expect(appKey(k('I', { shift: true }), false)).toBe('devTools');
    expect(appKey(k('0', { control: false }), true)).toBeNull();
    expect(appKey(k('0', { alt: true }), true)).toBeNull(); // AltGr types a character
    expect(appKey(k('=', { type: 'keyUp' }), true)).toBeNull();
    expect(appKey(k('r'), true)).toBeNull();
  });
  it('zoom stays between 50 and 200 percent', () => {
    let z = 0;
    for (let i = 0; i < 30; i++) z = nextZoomLevel(z, 'zoomIn');
    expect(1.2 ** z).toBeLessThanOrEqual(2);
    for (let i = 0; i < 60; i++) z = nextZoomLevel(z, 'zoomOut');
    expect(1.2 ** z).toBeGreaterThanOrEqual(0.5);
    expect(nextZoomLevel(z, 'zoomReset')).toBe(0);
  });
});

describe('Windows programs by full path', () => {
  it('uses System32 of this PC, and a normal path when the setting is strange', () => {
    expect(system32File('reg.exe', { SystemRoot: 'D:\\Windows' })).toBe('D:\\Windows\\System32\\reg.exe');
    for (const SystemRoot of ['', 'Windows', '\\\\server\\share', '.\\x']) expect(system32Dir({ SystemRoot })).toBe('C:\\Windows\\System32');
    expect(win32.isAbsolute(system32Dir())).toBe(true);
  });
  it('leaves the start folder, on Windows only, and never fails', () => {
    const cd = vi.fn();
    useSafeWorkingDirectory(cd, 'win32');
    expect(cd).toHaveBeenCalledWith(system32Dir());
    cd.mockClear();
    useSafeWorkingDirectory(cd, 'linux');
    expect(cd).not.toHaveBeenCalled();
    expect(() => useSafeWorkingDirectory(() => { throw new Error('no'); }, 'win32')).not.toThrow();
  });
});

describe('special IPv6 ranges', () => {
  it('are refused when they lead to a private IPv4 address or are not public', () => {
    for (const ip of [
      '64:ff9b::10.0.0.1', '64:ff9b::7f00:1', '64:ff9b::192.168.1.1', '64:ff9b:1::8.8.8.8', '2002:7f00:1::', '2002:808:808::1', '::127.0.0.1', '::8.8.8.8',
      'fec0::1', 'feff::1', '2001:0:1::1', '::ffff:10.0.0.1', '::ffff:0:10.0.0.1', '::1', '::', 'fe80::1%eth0', 'fd00::1', 'ff02::1',
    ])
      expect(isPrivateIp(ip), ip).toBe(true);
  });
  it('public servers stay reachable, also over NAT64', () => {
    for (const ip of ['64:ff9b::8.8.8.8', '64:ff9b::101:101', '2606:4700:4700::1111', '2a00:1450:4002:402::200e', '2001:4860:4860::8888', '::ffff:8.8.8.8'])
      expect(isPrivateIp(ip), ip).toBe(false);
  });
});

describe('redirects', () => {
  const close: (() => void)[] = [];
  afterEach(() => close.splice(0).forEach((c) => c()));
  it('a picture with a broken redirect address fails, and nothing is thrown outside', async () => {
    const outside = vi.fn();
    process.on('uncaughtException', outside);
    close.push(() => process.off('uncaughtException', outside));
    const server = createServer((_q, r) => r.writeHead(302, { Location: 'http://[broken' }).end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    close.push(() => server.close());
    const { port } = server.address() as AddressInfo;
    await expect(fetchImage(`http://127.0.0.1:${port}/a.png`, { allowPrivate: true })).rejects.toThrow('Bad redirect');
    expect(outside).not.toHaveBeenCalled();
  });
  it('a broken request to the sign-in listener is answered, and the sign-in goes on', async () => {
    const lb = await startLoopback({ expectedState: 's' });
    close.push(() => lb.close());
    const answer = await new Promise<string>((resolve, reject) => {
      const s = connect(lb.port, '127.0.0.1', () => s.end('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let t = '';
      s.on('data', (d) => (t += d));
      s.on('end', () => resolve(t));
      s.on('error', reject);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    await fetch(`http://127.0.0.1:${lb.port}/?state=s&code=c`);
    expect(await lb.result).toEqual({ code: 'c' });
  });
  it('server search stays on https at every step', async () => {
    const seen: string[] = [];
    const get = (map: Record<string, string | null>) =>
      (async (u: string, init: RequestInit) => {
        expect(init.redirect).toBe('manual');
        seen.push(u);
        const to = map[u];
        return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response('ok');
      }) as unknown as typeof fetch;
    const sig = new AbortController().signal;
    const a = 'https://a.example/x?emailaddress=me';
    expect(await (await fetchHttpsOnly(a, sig, get({ [a]: '/y', 'https://a.example/y': null })))!.text()).toBe('ok');
    seen.length = 0;
    expect(await fetchHttpsOnly(a, sig, get({ [a]: 'http://a.example/y' }))).toBeNull();
    expect(seen).toEqual([a]); // the http address was never asked
    expect(await fetchHttpsOnly(a, sig, get({ [a]: a }))).toBeNull(); // a loop ends
    await expect(fetchHttpsOnly(a, sig, get({ [a]: 'https://[broken' }))).rejects.toThrow();
  });
  it('Node gives the redirect itself to that code (redirect: manual)', async () => {
    const server = createServer((_q, r) => r.writeHead(302, { Location: '/y' }).end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    close.push(() => server.close());
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { redirect: 'manual' });
    expect([res.status, res.headers.get('location')]).toEqual([302, '/y']);
  });
});
