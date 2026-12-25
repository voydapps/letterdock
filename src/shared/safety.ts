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

/** Scripts that write with U+200C and U+200D: the letters join, or a sign between two consonants makes one of them. */
const JOINING = [
  'Arabic', 'Syriac', 'Nko', 'Mongolian', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu',
  'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar', 'Tibetan',
];
/**
 * An invisible character that does its work where it stands:
 * - a joiner between two letters of one of these scripts (a vowel sign is part of its letter);
 * - U+200D after the sign that takes the vowel away: the last letter of many Malayalam names;
 * - U+200D between two pictures of one emoji, and U+FE0F after a picture or in a keycap;
 * - the flags of England, Scotland and Wales, letter by letter: other text in these characters is hidden text.
 */
const AT_WORK = new RegExp(
  [
    ...JOINING.map((s) => `(?<=(?=[\\p{L}\\p{M}])\\p{scx=${s}})[\\u200C\\u200D](?=[\\u200C\\u200D]*(?=[\\p{L}\\p{M}])\\p{scx=${s}})`),
    '(?<=[\\u094D\\u09CD\\u0A4D\\u0ACD\\u0B4D\\u0BCD\\u0C4D\\u0CCD\\u0D4D\\u0DCA])\\u200D',
    '(?<=\\p{Extended_Pictographic}[\\uFE0F\\p{Emoji_Modifier}]?)\\u200D(?=\\p{Extended_Pictographic})',
    '(?<=\\p{Extended_Pictographic})\\uFE0F',
    '(?<=[0-9#*])\\uFE0F(?=\\u20E3)',
    '(?<=\\u{1F3F4})\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}',
  ].join('|'),
  'gu',
);

/**
 * For text that is read, not checked (names of people, subjects): like `stripInvisible`, but a character that a word or
 * an emoji needs stays. Never for file names, links and addresses: two that look the same must be the same there.
 */
export function stripHidden(text: string): string {
  if (text.search(INVISIBLE) < 0) return text;
  let [out, at] = ['', 0];
  for (const m of text.matchAll(AT_WORK)) {
    out += stripInvisible(text.slice(at, m.index)) + m[0];
    at = m.index + m[0].length;
  }
  return out + stripInvisible(text.slice(at));
}
