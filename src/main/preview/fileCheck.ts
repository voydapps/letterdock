// What a file really is, from its first bytes, and how large a picture is before anything decodes it. The name, the
// type in the mail and the window have no say in this. Five kinds and nothing else: no SVG, no HTML.
import type { PreviewKind } from '../../shared/previewTypes';

export type PreviewMime = 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface CheckedFile {
  kind: PreviewKind;
  mime: PreviewMime;
  /** Pictures only. */
  pixels?: { width: number; height: number };
}

/** Reads `length` bytes from `at`; less at the end of the file. */
export type ReadAt = (at: number, length: number) => Promise<Uint8Array>;

const HEAD = 1024;
const PIECE = 256 * 1024;
/** Parts of a JPEG that are looked at before its size (a photo has about ten). */
const MAX_JPEG_PARTS = 2000;

const ascii = (b: Uint8Array, at: number, length: number): string => String.fromCharCode(...b.subarray(at, at + length));
const u16 = (b: Uint8Array, at: number): number => (b[at]! << 8) | b[at + 1]!;
const u16le = (b: Uint8Array, at: number): number => b[at]! | (b[at + 1]! << 8);
const u24le = (b: Uint8Array, at: number): number => u16le(b, at) | (b[at + 2]! << 16);
const u32 = (b: Uint8Array, at: number): number => u16(b, at) * 65536 + u16(b, at + 2);

export function sniffPreview(head: Uint8Array): PreviewMime | null {
  if (head.length >= 8 && ascii(head, 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(ascii(head, 0, 6))) return 'image/gif';
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') return 'image/webp';
  // Real files have some bytes before the sign (mail programs, scanners); PDF.js and Acrobat look at the first 1024 too.
  if (ascii(head, 0, HEAD).includes('%PDF-')) return 'application/pdf';
  return null;
}

/** Null: this is none of the five kinds, or a picture that does not say its size. */
export async function checkFile(read: ReadAt): Promise<CheckedFile | null> {
  const head = await read(0, HEAD);
  const mime = sniffPreview(head);
  if (!mime) return null;
  if (mime === 'application/pdf') return { kind: 'pdf', mime };
  const pixels = mime === 'image/jpeg' ? await jpegSize(read) : mime === 'image/gif' ? await gifSize(read) : pictureSize(mime, head);
  return pixels && pixels.width > 0 && pixels.height > 0 ? { kind: 'picture', mime, pixels } : null;
}

function pictureSize(mime: PreviewMime, b: Uint8Array): { width: number; height: number } | null {
  if (mime === 'image/png') return b.length >= 24 && ascii(b, 12, 4) === 'IHDR' ? { width: u32(b, 16), height: u32(b, 20) } : null;
  if (b.length < 30) return null;
  switch (ascii(b, 12, 4)) {
    case 'VP8X':
      return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
    case 'VP8L': {
      if (b[20] !== 0x2f) return null;
      const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case 'VP8 ':
      return ascii(b, 23, 3) === '\x9d\x01\x2a' ? { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff } : null;
  }
  return null;
}

/**
 * The size at the start of a GIF is only a wish: Chromium makes the picture as large as its first frame when that is
 * larger (measured: 267 KB that say 10 x 10 took 2.8 GB). So every frame counts. The other kinds cannot lie like this:
 * their decoders refuse a frame that does not fit (tried with a file for each).
 */
async function gifSize(read: ReadAt): Promise<{ width: number; height: number } | null> {
  let piece = await read(0, PIECE);
  let start = 0;
  let at = 0;
  // (No `await` for bytes that are here: a file can have millions of tiny parts.)
  const here = (n: number): boolean => at >= start && at + n <= start + piece.length;
  const load = async (n: number): Promise<boolean> => (piece = await read((start = at), PIECE)).length >= n;
  const byte = (i: number) => piece[at - start + i]!;
  const word = (i: number) => u16le(piece, at - start + i);
  const palette = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  if (!here(13)) return null;
  const size = { width: word(6), height: word(8) };
  at += 13 + palette(byte(10));
  while (here(1) || (await load(1))) {
    const sign = byte(0);
    if (sign === 0x2c) {
      if (!here(10) && !(await load(10))) break;
      size.width = Math.max(size.width, word(1) + word(5));
      size.height = Math.max(size.height, word(3) + word(7));
      at += 11 + palette(byte(9)); // (and one byte before the data)
    } else if (sign === 0x21) at += 2;
    else break; // the end
    while ((here(1) || (await load(1))) && byte(0) !== 0) at += 1 + byte(0);
    at += 1;
  }
  return size;
}

/** The size is behind the camera data, the colour profile and a small picture: go from part to part. */
async function jpegSize(read: ReadAt): Promise<{ width: number; height: number } | null> {
  let at = 2;
  for (let i = 0; i < MAX_JPEG_PARTS; i++) {
    const b = await read(at, 9);
    if (b.length < 4 || b[0] !== 0xff) return null;
    const marker = b[1]!;
    if (marker === 0xff) at += 1; // a filler
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2; // no content
    else if (marker === 0xd9 || marker === 0xda) return null; // the picture starts or ends without a size
    // C0 to CF are the start of a frame, but for C4, C8 and CC.
    else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return b.length < 9 ? null : { width: u16(b, 7), height: u16(b, 5) };
    else {
      const length = u16(b, 2);
      if (length < 2) return null;
      at += 2 + length;
    }
  }
  return null;
}
