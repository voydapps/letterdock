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
    expect((await checkFile(reader(bytes('GIF89a', [0x40, 0x06, 0xb0, 0x04, 0]))))?.pixels).toEqual({ width: 1600, height: 1200 });
    expect((await checkFile(reader(jpg(8160, 6120, 60_000))))?.pixels).toEqual({ width: 8160, height: 6120 }); // behind 60 KB of camera data
    const vp8x = bytes('RIFF', be(0), 'WEBPVP8X', be(0), [0, 0, 0, 0], [0x0f, 0x27, 0], [0x87, 0x13, 0]);
    expect((await checkFile(reader(vp8x)))?.pixels).toEqual({ width: 10_000, height: 5000 });
    const vp8l = bytes('RIFF', be(0), 'WEBPVP8L', be(0), [0x2f, 0xff, 0xff, 0xff, 0x0f, 0, 0, 0, 0, 0]);
    expect((await checkFile(reader(vp8l)))?.pixels).toEqual({ width: 16_384, height: 16_384 });
    const vp8 = bytes('RIFF', be(0), 'WEBPVP8 ', be(0), [0, 0, 0, 0x9d, 1, 0x2a, 0x40, 0x06, 0xb0, 0x04]);
    expect((await checkFile(reader(vp8)))?.pixels).toEqual({ width: 1600, height: 1200 });
    expect(await checkFile(reader(bytes('%PDF-2.0')))).toEqual({ kind: 'pdf', mime: 'application/pdf' });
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
