// The channel with the preview page: main believes nothing of what comes (shared/previewChannel.ts), and the file is sent once.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DECODERS } from '../../previewPage.vite';
import { CommandLine, MAX_REQUESTS_PER_SECOND, readSignal, RequestMeter } from '../../src/main/preview/channel';
import { pageFile, PERMISSIONS_POLICY, PREVIEW_CSP, ServedView } from '../../src/main/preview/viewSession';
import { BIG_LINE, SMALL_LINE, widthOf } from '../../src/main/dialogText';
import { linkQuestion } from '../../src/main/preview/links';
import { parseMailto } from '../../src/engine/smtp/mime';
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
  it('of WebAssembly only the two picture decoders are taken along, not the JavaScript engine of PDF.js', () => {
    expect(DECODERS.filter((f) => f.endsWith('.wasm'))).toEqual(['openjpeg.wasm', 'jbig2.wasm']);
    expect(DECODERS.join()).not.toMatch(/quickjs/i);
    for (const f of DECODERS) expect(existsSync(join('node_modules/pdfjs-dist/wasm', f)), f).toBe(true);
  });
  it('the content policy stays as it was tested', () => {
    expect(PREVIEW_CSP).toContain("default-src 'none'");
    expect(PREVIEW_CSP.replace(" 'wasm-unsafe-eval'", '')).not.toMatch(/unsafe|\*|https?:/); // (WebAssembly, and only in scripts of our own)
    expect(PREVIEW_CSP).toMatch(/script-src 'self' 'wasm-unsafe-eval';/);
    // window.print() needs `allow-modals`.
    expect(PREVIEW_CSP.split('; ').find((p) => p.startsWith('sandbox'))).toBe('sandbox allow-scripts allow-same-origin allow-forms');
    expect(PERMISSIONS_POLICY).toMatch(/^picture-in-picture=\(\), fullscreen=\(\), clipboard-read=\(\), clipboard-write=\(\)/);
  });
});

describe('links', () => {
  const ask = (link: string, name = 'budget.pdf') => linkQuestion(link, name)!;
  /** What Windows has room for (see links.ts). */
  const fits = (text: string, room: number) => text.split('\n').every((l) => [...l].reduce((n, c) => n + widthOf(c), 0) <= room);

  it('asks for http, https and mailto, and says where the link goes', () => {
    expect(ask('https://a.example/x')).toEqual({
      href: 'https://a.example/x', mail: false, title: 'Open this link?', message: 'This link goes to\na.example',
      detail: 'The full address:\nhttps://a.example/x\n\nThis link is in the file\n"budget.pdf"',
      buttons: ['Open in browser', 'Copy address', 'Cancel'], choices: ['open', 'copy', 'cancel'], defaultId: 2, cancelId: 2, noLink: true,
    });
    expect(ask('http://a.example:8080/').message).toBe('This link goes to\na.example:8080');
    expect(ask('mailto:a%40b@c.example')).toMatchObject({ mail: true, message: 'This link writes an email' });
    expect(ask('mailto:a@b.example?subject=x')).toMatchObject({ mail: true, message: 'This link writes an email to\na@b.example', buttons: ['Write an email', 'Copy address', 'Cancel'] });
    expect(ask('mailto:a@b.example,c@d.example').message).toBe('This link writes an email to 2 addresses\na@b.example\nc@d.example');
    expect(ask('mailto:a%0Ab@c.example').message).toBe('This link writes an email');
    expect(ask('https://раураӏ.com/').message).toMatch(/^This link goes to\nxn--\S+\.com$/);
  });
  it('every receiver of an email counts, as the compose window will have them', () => {
    const say = (link: string) => ask(link).message.split('\n');
    expect(say('mailto:friend@good.example?to=evil@evil.example&bcc=evil2@evil.example')).toEqual(['This link writes an email to 3 addresses', 'friend@good.example', 'evil@evil.example', 'evil2@evil.example']);
    expect(say('mailto:?BCC=hidden@evil.example')).toEqual(['This link writes an email to', 'hidden@evil.example']);
    expect(say('mailto:a@b.example?cc=A@b.example')).toEqual(['This link writes an email to', 'a@b.example']);
    expect(say('mailto:a@b.example?cc=1@x.example;2@x.example%2C3@x.example&bcc=4@x.example')).toEqual(['This link writes an email to 5 addresses', 'a@b.example', '1@x.example', '2@x.example', 'and 2 more']);
    for (const link of ['mailto:a@b.example;c@d.example?To=e%2Bf@g.example&CC=h@i.example&x=y@z.example&bcc=', 'mailto:%61@b.example,not-one,a@b.example?cc=c@d.example&cc=e@f.example', 'mailto:?subject=a@b.example']) {
      const { to, cc, bcc } = parseMailto(ask(link).href);
      const all = [...to, ...cc, ...bcc].map((a) => a.address);
      expect(say(link), link).toEqual(all.length ? [`This link writes an email to ${all.length} addresses`, ...all.slice(0, 3), ...(all.length > 3 ? [`and ${all.length - 3} more`] : [])] : ['This link writes an email']);
    }
  });
  it('a long email address shows where it goes, like a website', () => {
    const say = (link: string) => ask(link).message.split('\n').slice(1);
    expect(say(`mailto:friend@paypal.com.${'x'.repeat(20)}.evil.example`)).toEqual(['friend@', `${'x'.repeat(20)}.`, 'evil.example']);
    expect(say(`mailto:${'support-'.repeat(8)}@evil.example`)).toEqual([`${'support-'.repeat(8).slice(0, 26)}…@`, 'evil.example']);
  });
  it('a line that begins inside a name has a mark: "…paypal.co.uk" is not paypal.co.uk', () => {
    const end = (host: string) => ask(`https://${host}/`).message.split('\n').slice(1);
    expect(end(`${'a'.repeat(30)}paypal.co.uk`)).toEqual(['a'.repeat(30), '…paypal.', 'co.uk']);
    expect(end(`${'a'.repeat(30)}${'b'.repeat(28)}paypal.co.uk`)).toEqual(['a'.repeat(30), `…${'b'.repeat(28)}`, '…paypal.', 'co.uk']);
    expect(end('[2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff]:65535')).toEqual(['[2001:db8:aaaa:bbbb:cccc:dddd:', '…eeee:ffff]:65535']);
  });
  it('the real website is alone on its line, whatever the address says', () => {
    const query = ask(`https://evil.example/?u=https://www.paypal.com/${'%20'.repeat(200)}x`);
    expect(query.message).toBe('This link goes to\nevil.example');
    expect(query.detail).toContain('… and 148 more characters');
    const user = ask('https://www.paypal.com@evil.example/login');
    expect(user.message).toBe('This link goes to\nevil.example');
    expect(user.detail).toMatch(/^Careful: there is a user name in front of the website\./);
    expect(ask('https://a.example/@x').detail).not.toContain('Careful');
    // Longer than a line: the end counts, and it is not broken.
    const long = `www.paypal.com.${'secure-account-verification.'.repeat(8)}evil.example`;
    const end = (host: string) => ask(`https://${host}/`).message.split('\n').slice(1);
    expect(end(long)).toEqual(['secure-account-verification.', 'evil.example']);
    expect(end(`${'www.paypal.com.'.repeat(6)}x.evil.example`)).toEqual(['paypal.com.x.evil.example']);
    expect(end(`www.paypal.com.${'a'.repeat(40)}.co.uk`)).toEqual(['a'.repeat(30), `…${'a'.repeat(10)}.`, 'co.uk']);
  });
  it('no line is longer than Windows shows, with the widest letters too', () => {
    const hosts = ['w'.repeat(63), 'm'.repeat(63), `${'m'.repeat(63)}.${'w'.repeat(63)}.co`, 'a'.repeat(63), new URL(`https://${'\u0448'.repeat(30)}.x`).hostname.slice(0, -2)];
    for (const h of hosts) {
      const q = ask(`https://${h}.example/${'W'.repeat(200)}${'@'.repeat(200)}${'%25'.repeat(400)}`, `${'W'.repeat(300)}.pdf`);
      const [say, ...name] = q.message.split('\n');
      expect(say).toMatch(/^This link goes to/);
      expect(fits(name.join('\n'), BIG_LINE), h).toBe(true);
      expect(`${h}.example`.endsWith(name.join('').replaceAll('…', '')), h).toBe(true);
      expect(name.join('').split('.').length, h).toBeGreaterThanOrEqual(2);
      expect(fits(q.detail, SMALL_LINE), h).toBe(true);
      expect(q.detail.split('\n').length).toBeLessThan(28);
    }
  });
  it('the name of the file cannot pretend anything', () => {
    const name = (n: string) => ask('https://a.example/', n).detail.split('\n').slice(4);
    expect(name('a\u202Efdp.exe')).toEqual(['"afdp.exe"']);
    expect(name('x.pdf"\r\n\r\nThe full address:\nhttps://good.example')).toHaveLength(1);
    expect(name(`${'invoice '.repeat(40)}.pdf`)[0]).toMatch(/^"invoice .*….*invoice \.pdf"$/);
    expect(name(`a${'\u0301'.repeat(200)}.pdf`)[0]!.length).toBeLessThan(12);
    for (const n of ['漢'.repeat(200), '😀'.repeat(200), 'W'.repeat(5000)]) expect(fits(name(n)[0]!, SMALL_LINE), n.slice(0, 2)).toBe(true);
    expect(ask('https://a.example/\u202Egpj.exe').detail).not.toContain('\u202E');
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
