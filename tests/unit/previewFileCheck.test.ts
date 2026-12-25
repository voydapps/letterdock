// What can be previewed, and what a file really is: by name for the chip, by its first bytes for main (DESIGN-SPEC 3.17.5).
import { describe, expect, it } from 'vitest';
import { canPreview, previewKind } from '../../src/shared/previewTypes';
import { checkFile, sniffPreview } from '../../src/main/preview/fileCheck';

const bytes = (...parts: (string | number[])[]) => Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const reader = (b: Uint8Array) => (at: number, n: number) => Promise.resolve(b.subarray(at, at + n));
const png = (w: number, h: number) => bytes('\x89PNG\r\n\x1a\n', be(13), 'IHDR', be(w), be(h), [8, 2, 0, 0, 0]);
const jpg = (w: number, h: number, before = 0) =>
  bytes([0xff, 0xd8, 0xff, 0xe1, ...be(before + 2).slice(2)], new Array<number>(before).fill(0x41), [0xff, 0xff, 0xc4, 0, 3, 0, 0xff, 0xc2, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3]);

describe('by name', () => {
  it('six endings, in any case', () => {
    for (const n of ['a.pdf', 'A.PDF', 'b.png', 'c.JPG', 'd.jpeg', 'e.gif', 'f.webp', 'my report.v2.pdf']) expect(canPreview(n), n).toBe(true);
    expect(previewKind('a.pdf')).toBe('pdf');
    expect(previewKind('a.gif')).toBe('picture');
  });
  it('nothing else: no SVG or HTML, and no name that pretends', () => {
    for (const n of ['a.svg', 'a.html', 'a.htm', 'a.xml', 'a.heic', 'a.tiff', 'a.docx', 'a.exe', 'a.pdf.exe', 'a.pdf.lnk', 'pdf', 'a.constructor', '', null, undefined]) expect(canPreview(n), String(n)).toBe(false);
    expect(canPreview('invoice\u202Efdp.exe')).toBe(false); // looks like "invoiceexe.pdf"
  });
});

describe('by content', () => {
  it('knows the five kinds', () => {
    expect(sniffPreview(png(1, 1))).toBe('image/png');
    expect(sniffPreview(jpg(1, 1))).toBe('image/jpeg');
    expect(sniffPreview(bytes('GIF89a', [1, 0, 1, 0]))).toBe('image/gif');
    expect(sniffPreview(bytes('RIFF', be(0), 'WEBPVP8 '))).toBe('image/webp');
    expect(sniffPreview(bytes('%PDF-1.7'))).toBe('application/pdf');
    expect(sniffPreview(bytes('junk from a scanner\r\n%PDF-1.4'))).toBe('application/pdf');
  });
  it('refuses the rest, whatever its name was', () => {
    for (const s of ['', '<svg xmlns="http://www.w3.org/2000/svg">', '<!doctype html><script>', 'MZ\x90\0', 'PK\x03\x04', '\x89PNG', 'GIF88a', 'RIFF....WAVE', 'BM'.padEnd(60, '\0'), 'II*\0', `${' '.repeat(1020)}%PDF-`])
      expect(sniffPreview(bytes(s)), s.slice(0, 20)).toBeNull();
  });
  it('reads the size of a picture from its header only', async () => {
    expect(await checkFile(reader(png(30_000, 20_000)))).toEqual({ kind: 'picture', mime: 'image/png', pixels: { width: 30_000, height: 20_000 } });
    expect((await checkFile(reader(png(4_000_000_000, 2))))?.pixels?.width).toBe(4_000_000_000);
    expect((await checkFile(reader(bytes('GIF89a', [0x40, 0x06, 0xb0, 0x04, 0, 0, 0]))))?.pixels).toEqual({ width: 1600, height: 1200 });
    expect((await checkFile(reader(jpg(8160, 6120, 60_000))))?.pixels).toEqual({ width: 8160, height: 6120 }); // behind 60 KB of camera data
    const vp8x = bytes('RIFF', be(0), 'WEBPVP8X', be(0), [0, 0, 0, 0], [0x0f, 0x27, 0], [0x87, 0x13, 0]);
    expect((await checkFile(reader(vp8x)))?.pixels).toEqual({ width: 10_000, height: 5000 });
    const vp8l = bytes('RIFF', be(0), 'WEBPVP8L', be(0), [0x2f, 0xff, 0xff, 0xff, 0x0f, 0, 0, 0, 0, 0]);
    expect((await checkFile(reader(vp8l)))?.pixels).toEqual({ width: 16_384, height: 16_384 });
    const vp8 = bytes('RIFF', be(0), 'WEBPVP8 ', be(0), [0, 0, 0, 0x9d, 1, 0x2a, 0x40, 0x06, 0xb0, 0x04]);
    expect((await checkFile(reader(vp8)))?.pixels).toEqual({ width: 1600, height: 1200 });
    expect(await checkFile(reader(bytes('%PDF-2.0')))).toEqual({ kind: 'pdf', mime: 'application/pdf' });
  });
  it('a GIF counts by its largest frame: the size at its start can be a lie', async () => {
    const le = (n: number) => [n & 255, n >> 8];
    const frame = (x: number, y: number, w: number, h: number, local = false) => [0x21, 0xf9, 4, 0, 0, 0, 0, 0, 0x2c, ...le(x), ...le(y), ...le(w), ...le(h), local ? 0x80 : 0, ...(local ? new Array<number>(6).fill(0x2c) : []), 8, 3, 0x2c, 0x2c, 0x3b, 1, 0x2c, 0];
    const gif = (...frames: number[][]) => bytes('GIF89a', le(10), le(20), [0x80, 0, 0], new Array<number>(6).fill(0x2c), ...frames, [0x3b]);
    const size = async (b: Uint8Array) => (await checkFile(reader(b)))?.pixels;
    expect(await size(gif(frame(0, 0, 10, 20)))).toEqual({ width: 10, height: 20 });
    expect(await size(gif(frame(0, 0, 12_000, 9000)))).toEqual({ width: 12_000, height: 9000 });
    expect(await size(gif(frame(60_000, 5, 5000, 10)))).toEqual({ width: 65_000, height: 20 });
    expect(await size(gif(frame(0, 0, 10, 20), frame(0, 0, 5, 5, true), frame(1, 2, 300, 400)))).toEqual({ width: 301, height: 402 }); // a later one, behind another palette
    expect(await size(gif(frame(0, 0, 100, 20)).subarray(0, 40))).toEqual({ width: 100, height: 20 }); // cut off: what is there counts
    // Behind more than one piece that is read, and with a sign that means nothing in it.
    const long = Array.from({ length: 3000 }, () => [255, ...new Array<number>(255).fill(0x2c)]).flat();
    expect(await size(gif([0x21, 0xfe, ...long, 0], frame(0, 0, 700, 800)))).toEqual({ width: 700, height: 800 });
    let reads = 0;
    const b = gif();
    await checkFile((at, n) => (reads++, Promise.resolve(at < 19 ? b.subarray(at, at + n) : new Uint8Array(n))));
    expect(reads).toBeLessThan(5); // no end in sight: it stops at the first thing that is no part of a GIF
    const tiny = new Uint8Array(20_000_000).fill(1);
    tiny.set(bytes('GIF89a', le(10), le(20), [0, 0, 0, 0x21, 0xfe]));
    const start = performance.now();
    expect(await size(tiny)).toEqual({ width: 10, height: 20 });
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it('a picture that does not say its size is not shown, and a bad one never makes it loop', async () => {
    expect(await checkFile(reader(png(0, 5)))).toBeNull();
    expect(await checkFile(reader(png(5, 5).subarray(0, 20)))).toBeNull();
    expect(await checkFile(reader(bytes([0xff, 0xd8, 0xff, 0xd9])))).toBeNull();
    expect(await checkFile(reader(bytes([0xff, 0xd8, 0xff, 0xe0, 0, 0])))).toBeNull(); // a part of length 0
    let reads = 0;
    const endless = (_at: number, n: number) => (reads++, Promise.resolve(new Uint8Array(n).fill(0xff)));
    expect(await checkFile(endless)).toBeNull();
    expect(reads).toBeLessThan(2100);
    expect(await checkFile(reader(new Uint8Array(0)))).toBeNull();
  });
});
