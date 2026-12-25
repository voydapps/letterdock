// The channel with the preview page: main believes nothing of what comes (shared/previewChannel.ts), and the file is sent once.
import { describe, expect, it, vi } from 'vitest';
import { CommandLine, MAX_REQUESTS_PER_SECOND, readSignal, RequestMeter } from '../../src/main/preview/channel';
import { pageFile, PREVIEW_CSP, ServedView } from '../../src/main/preview/viewSession';
import { linkQuestion } from '../../src/main/preview/links';
import { toBounds, toInsets } from '../../src/main/preview/bounds';

vi.mock('electron', () => ({ session: {} }));
const HOST = 'ab'.repeat(24);
const url = (rest: string, host = HOST) => `letterdock-view://${host}/signal/${rest}`;

describe('signals', () => {
  it('takes exactly the words of the list', () => {
    expect(readSignal(url('1/painted/'), 0)).toEqual({ seq: 1, signal: { name: 'painted', value: '' } });
    expect(readSignal(url('7/pong/12'), 6)?.signal).toEqual({ name: 'pong', value: '12' });
    expect(readSignal(url(`2/link/${encodeURIComponent('https://a.example/?q=1&b=ü#x')}`), 1)?.signal.value).toBe('https://a.example/?q=1&b=ü#x');
    expect(readSignal(url('3/leave/end'), 1)?.signal.value).toBe('end');
  });
  it('drops everything else', () => {
    const bad = [
      '1/painted', '1/painted/1', '1/paint/', '1/constructor/', '1/__proto__/', '1/toString/', '1/password/2', '1/password/', '1/search/true', '1/typing/01',
      '1/leave/middle', '1/step/2', '1/pong/', '1/pong/-1', '1/pong/1e5', '1/pong/1234567890', '1/link/', '1/link/%', '1/link/%ff', '-1/painted/', 'x/painted/',
      '1.5/painted/', '1234567890/painted/', '1/painted/?a', '1/painted/#a', '1/painted//', '1/link/a/b', '1/link/a?b', `1/link/${'a'.repeat(8193)}`, `1/link/${'a'.repeat(100_000)}`,
    ];
    for (const b of bad) expect(readSignal(url(b), 0), b.slice(0, 40)).toBeNull();
    for (const u of ['', 'x', `https://${HOST}/signal/1/painted/`, `letterdock-view://${HOST}.evil/signal/1/painted/`, `letterdock-view://u@${HOST}/signal/1/painted/`, url('1/painted/', 'ab')]) expect(readSignal(u, 0), u).toBeNull();
  });
  it('an old or repeated number counts no more', () => {
    expect(readSignal(url('5/search/1'), 5)).toBeNull();
    expect(readSignal(url('4/search/1'), 5)).toBeNull();
    expect(readSignal(url('0/search/1'), 0)).toBeNull();
  });
  it('counts requests per second', () => {
    let now = 5000;
    const m = new RequestMeter(() => now);
    for (let i = 0; i < MAX_REQUESTS_PER_SECOND; i++) expect(m.tooMany()).toBe(false);
    expect(m.tooMany()).toBe(true);
    now += 1000;
    expect(m.tooMany()).toBe(false);
  });
});

describe('commands', () => {
  it('waits for the page, sends lines, and is given out once', async () => {
    const c = new CommandLine();
    c.send({ do: 'ping', n: 1 });
    const r = c.open()!.getReader();
    expect(c.open()).toBeNull();
    c.send({ do: 'closeSearch' });
    const read = async () => new TextDecoder().decode((await r.read()).value);
    expect(await read()).toBe('{"do":"ping","n":1}\n');
    expect(await read()).toBe('{"do":"closeSearch"}\n');
    c.close();
    expect((await r.read()).done).toBe(true);
    expect(() => c.send({ do: 'ping', n: 2 })).not.toThrow();
    expect(c.open()).toBeNull();
  });
  it('a page that reads nothing does not fill the memory, and nothing ever throws', () => {
    const early = new CommandLine();
    for (let i = 0; i < 5000; i++) early.send({ do: 'ping', n: i });
    expect((early as unknown as { waiting: unknown[] }).waiting.length).toBeLessThanOrEqual(200);
    const c = new CommandLine();
    const s = c.open()!;
    for (let i = 0; i < 5000; i++) c.send({ do: 'ping', n: i });
    expect(-((c as unknown as { out: { desiredSize: number } }).out.desiredSize ?? 0)).toBeLessThanOrEqual(201);
    void s.cancel();
    expect(() => c.send({ do: 'ping', n: 1 })).not.toThrow();
  });
});

describe('what a view may load', () => {
  const make = () => {
    const on = { signal: vi.fn(), tooMuch: vi.fn() };
    const v = new ServedView(on, () => 0);
    v.contentsId = 7;
    return { v, on, may: (path: string, o: object = {}) => v.allows({ url: v.origin + path, method: 'GET', contentsId: 7, type: 'xhr', ...o }) };
  };
  const file = { mime: 'application/pdf', size: 3, open: () => new Uint8Array([1, 2, 3]) };

  it('the file goes out one time, only for its token, and never after the end', async () => {
    const { v } = make();
    const first = v.offer(file);
    expect(first).toMatch(/^\/file\/[0-9a-f]{48}$/);
    const second = v.offer(file);
    expect(second).not.toBe(first);
    expect(v.answer(v.origin + first)?.status).toBe(404); // an old one
    expect(v.answer(`${v.origin}/file/${'0'.repeat(48)}`)?.status).toBe(404); // a wrong one, and it does not use up the right one
    expect(v.answer(`${v.origin}${second}/x`)?.status).toBe(404);
    const ok = v.answer(v.origin + second)!;
    expect([ok.status, ok.headers.get('Content-Type'), ok.headers.get('X-Content-Type-Options')]).toEqual([200, 'application/pdf', 'nosniff']);
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(v.answer(v.origin + second)?.status).toBe(404); // used
    const third = v.offer(file);
    v.close();
    expect(v.answer(v.origin + third)?.status).toBe(404);
    expect(v.answer(`${v.origin}/commands`)?.status).toBe(404);
  });
  it('only its own web contents, only GET, one page and no frames', () => {
    const { v, may } = make();
    expect(may('/index.html', { type: 'mainFrame' })).toBe(true);
    expect(may('/assets/pdf.js')).toBe(true);
    expect(may(v.offer(file))).toBe(true);
    for (const o of [{ contentsId: 8 }, { method: 'POST' }, { type: 'subFrame' }, { type: 'mainFrame' }]) expect(may('/assets/pdf.js', o), JSON.stringify(o)).toBe(false);
    // A worker may come without a number: only the parts of the page.
    for (const p of ['/signal/1/painted/', '/commands', '/file/x']) expect(may(p, { contentsId: undefined }), p).toBe(false);
    expect(may('/assets/worker.js', { contentsId: undefined })).toBe(true);
  });
  it('too many requests end the preview', () => {
    const { may, on } = make();
    for (let i = 0; i < MAX_REQUESTS_PER_SECOND; i++) may('/assets/x.js');
    expect(on.tooMuch).not.toHaveBeenCalled();
    expect(may('/assets/x.js')).toBe(false);
    expect(on.tooMuch).toHaveBeenCalled();
  });
  it('serves the folder of the page and nothing around it', () => {
    for (const p of ['/index.html', '/assets/pdf-Ab_1.js', '/pdfjs/cmaps/78-H.bcmap', '/pdfjs/wasm/jbig2_nowasm_fallback.js']) expect(pageFile(p), p).toBe(p.slice(1));
    for (const p of ['/', '', '/../main/index.js', '/a/../../b', '/..%2fmain', '/%2e%2e/x', '/a\\b', '/C:/x', '//server/x', '/a/b/c/d/e', '/.hidden', '/a?b', '/a b']) expect(pageFile(p), p).toBeNull();
  });
  it('the content policy stays as it was tested', () => {
    expect(PREVIEW_CSP).toContain("default-src 'none'");
    expect(PREVIEW_CSP).not.toMatch(/unsafe|\*|https?:/);
  });
});

describe('links', () => {
  it('asks for http, https and mailto with the address that will be opened', () => {
    expect(linkQuestion('https://a.example/x', 'budget.pdf')).toMatchObject({ href: 'https://a.example/x', title: 'Open this link?', message: 'https://a.example/x', detail: 'This link is in budget.pdf.', buttons: ['Open in browser', 'Copy address', 'Cancel'], defaultId: 2, cancelId: 2 });
    expect(linkQuestion('mailto:a@b.example?subject=x', 'f.pdf')).toMatchObject({ mail: true, buttons: ['Write an email', 'Copy address', 'Cancel'] });
    expect(linkQuestion('https://bank.example@evil.example/', 'f.pdf')!.message).toBe('https://bank.example@evil.example/');
    expect(linkQuestion('https://раураӏ.com/', 'f.pdf')!.message).toMatch(/^https:\/\/xn--/);
    expect(linkQuestion('https://a.example/\u202Egpj.exe', 'f.pdf')!.message).not.toContain('\u202E');
    const long = linkQuestion(`https://a.example/${'x'.repeat(5000)}`, 'f.pdf')!;
    expect(long.message).toContain('more characters');
    expect(long.message.length).toBeLessThan(2050);
  });
  it('nothing for every other kind', () => {
    for (const l of ['javascript:alert(1)', 'file:///C:/x', 'file://server/x', '\\\\server\\x', 'ms-calculator:', 'data:text/html,x', 'letterdock-view://x/', 'ftp://a.example', 'calc.exe', '', ' java\nscript:x', 'tel:1', 'search-ms:x']) expect(linkQuestion(l, 'f.pdf'), l).toBeNull();
  });
});

describe('place of the view', () => {
  const content = { width: 1500, height: 1000 };
  it('CSS pixels times the zoom of the window', () => {
    const i = toInsets({ x: 0, y: 84, width: 1000, height: 560 }, 1.5, content);
    expect(toBounds(i, 0, 1.5, content)).toEqual({ x: 0, y: 126, width: 1500, height: 840 });
    expect(toBounds(i, 60, 1.5, content)).toEqual({ x: 0, y: 126, width: 1500, height: 750 });
    expect(toBounds(i, 0, 1.5, { width: 900, height: 700 })).toEqual({ x: 0, y: 126, width: 900, height: 540 }); // resized: same edges
  });
  it('never over the title bar and the bar with Close, never outside, never less than nothing', () => {
    expect(toBounds(toInsets({ x: 0, y: 0, width: 5000, height: 5000 }, 1, content), 0, 1, content)).toEqual({ x: 0, y: 84, width: 1500, height: 916 });
    expect(toBounds(toInsets({ x: 0, y: 900, width: 10, height: 10 }, 1, content), 1000, 2, { width: 100, height: 100 })).toMatchObject({ width: 0, height: 0 });
  });
});
