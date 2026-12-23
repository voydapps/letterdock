// Small pure safety checks shared by main and engine.

/** Only http, https and mailto may leave the app (ARCHITECTURE section 6, rule 9). */
export function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** C0 control characters (U+0000 to U+001F) and DEL (U+007F). */
export function isControlCode(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

/** Does the text contain a control character (line break, tab, NUL, DEL...)? */
export function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (isControlCode(text.charCodeAt(i))) return true;
  return false;
}

/** Replaces every control character with `replacement` (default: removes it). */
export function replaceControlChars(text: string, replacement = ''): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    out += isControlCode(text.charCodeAt(i)) ? replacement : text[i];
  }
  return out;
}

/**
 * Characters that show nothing, or that change the order of the letters around them. In a file name or a link text
 * they only serve to fool the reader ("invoice\u202Efdp.exe" looks like "invoiceexe.pdf"):
 * soft hyphen, combining joiner, Arabic letter mark, Hangul fillers, Khmer and Mongolian invisible signs, zero-width
 * characters and direction marks (U+200B-200F, U+202A-202E, U+2060-206F), braille blank, variation selectors,
 * byte order mark, half-width filler, annotation marks, musical format signs and tag characters.
 */
const INVISIBLE =
  // eslint-disable-next-line no-misleading-character-class -- single characters on purpose
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;

/** Removes invisible characters and text direction controls. */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, '');
}
