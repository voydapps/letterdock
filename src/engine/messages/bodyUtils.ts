// Pure helpers for cached bodies.
import {
  dropTags,
  hasRemoteImageTag,
  hasRemoteValue,
  replaceBlocks,
  replaceDelimited,
  replaceImageMarks,
  stripCss,
  trimBrokenEnd,
  unwrapMarkdownLinks,
} from './textScan';

const NAMED_ENTITIES = new Map<string, string>(Object.entries({
  nbsp: '\u00a0',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '-',
  mdash: '-',
  hellip: '...',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  bull: '-',
  middot: '-',
  copy: '(c)',
  reg: '(R)',
  trade: '(TM)',
  zwnj: '\u200c',
  zwj: '\u200d',
  lrm: '\u200e',
  rlm: '\u200f',
  shy: '\u00ad',
  zerowidthspace: '\u200b',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  euro: '\u20ac',
  sbquo: ',',
  bdquo: '"',
  lsaquo: '\u2039',
  rsaquo: '\u203a',
  permil: '\u2030',
  larr: '\u2190',
  rarr: '\u2192',
}));

// HTML 4 Latin-1 names for U+00A0..U+00FF (accented letters in Italian, French, Spanish... mail).
const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';
const LATIN1_BY_NAME = new Map<string, string>(
  LATIN1.split(' ').map((n, i) => [n, String.fromCharCode(0xa0 + i)] as [string, string]),
);
for (const [n, c] of [['OElig', 0x152], ['oelig', 0x153], ['Scaron', 0x160], ['scaron', 0x161], ['Yuml', 0x178]] as const)
  LATIN1_BY_NAME.set(n, String.fromCharCode(c));
// Windows-1252 for 0x80..0x9f (a table: not every runtime decodes these the same way).
const WINDOWS_1252 = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160,
  0x2039, 0x0152, 0x008d, 0x017d, 0x008f, 0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022,
  0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
];

/** The character for the inside of "&...;" ("eacute", "#233", "#xe9"), or null when it is not a known code. */
function entityChar(body: string): string | null {
  // Case matters for the letters (Eacute vs eacute); the punctuation names are lower case.
  if (body[0] !== '#') return NAMED_ENTITIES.get(body.toLowerCase()) ?? LATIN1_BY_NAME.get(body) ?? null;
  let code = body[1]!.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
  // Old mail programs wrote the Windows number (&#146; is an apostrophe), and browsers show it that way.
  if (code >= 0x80 && code <= 0x9f) code = WINDOWS_1252[code - 0x80]!;
  // Dashes and quotes become plain ASCII; other characters stay as they are.
  if (code === 0x2013 || code === 0x2014) return '-';
  if (code === 0x2018 || code === 0x2019) return "'";
  if (code === 0x201c || code === 0x201d) return '"';
  return String.fromCodePoint(code);
}

/** For HTML: a code that is not known becomes a space. */
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (_m, body: string) => entityChar(body) ?? ' ');
}

/**
 * For real text (a plain-text part): some senders write HTML codes there. Only known codes are decoded;
 * all other text with "&" ("AT&T; Q&A;", "a &foo; b", "?a=1&copy=2") keeps every character. Codes that
 * were escaped twice ("&amp;zwnj;") are decoded too. One pass over the text.
 */
export function decodeText(s: string, only?: (char: string) => boolean): string {
  if (!s.includes('&')) return s;
  return s.replace(/&((?:amp;){0,2})(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z][a-z0-9]{1,24});/gi, (m, amp: string, body: string) => {
    const c = entityChar(body);
    if (only) return c !== null && only(c) ? c : m;
    return c ?? (amp ? `&${body};` : m);
  });
}

// Characters marketing mails use as invisible padding after the preview text.
const INVISIBLE_CODES = new Set([
  0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x3164, 0xfeff, 0xffa0,
]);
const INVISIBLE_RANGES: [number, number][] = [
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfe00, 0xfe0f],
];

/** Text that was cut off can end inside a code ("&zwnj; &zw"): drop that half. */
export function dropCutCode(s: string): string {
  return s.replace(/&(?:amp;){0,2}[#a-z0-9]{0,24}\s*$/i, '');
}

const isInvisible = (c: number): boolean =>
  c >= 0xad && (INVISIBLE_CODES.has(c) || INVISIBLE_RANGES.some(([lo, hi]) => c >= lo && c <= hi));
/** Invisible, or the fixed space that senders mix with it. */
const isFiller = (c: number): boolean => c === 0xa0 || isInvisible(c);
/** Take the padding codes out of text that `stripHtml` made (they were escaped twice in the HTML). */
const dropCodedFillers = (s: string): string => decodeText(s, (c) => isFiller(c.charCodeAt(0)));

/** This many invisible characters or fixed spaces in a row (normal spaces between them) are padding. */
const PADDING_RUN = 8;

/**
 * Does this text or HTML hold padding: a run of invisible characters, written as such or as codes?
 * Marketing mails put it behind the first words, so that a list shows nothing else.
 */
export function isPadded(source: string): boolean {
  const s = decodeText(source);
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isFiller(c)) {
      if (++run >= PADDING_RUN) return true;
    } else if (c > 0x20) run = 0;
  }
  return false;
}

/** Removes the invisible characters (checked by code, so no regex class of combining characters is needed). */
function stripInvisible(text: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (!isInvisible(c)) continue;
    out += text.slice(from, i);
    from = i + 1;
  }
  return out + text.slice(from);
}

const DROPPED_BLOCKS = ['script', 'style', 'head', 'title', 'xml', 'noscript', 'template'];
// MJML / Mailjet metadata blocks (the visible text is in <mj-text> and friends: keep those).
const DROPPED_MJ_BLOCKS = ['mj-head', 'mj-style', 'mj-attributes', 'mj-global-style', 'mj-font', 'mj-breakpoint', 'mj-title'];

/**
 * Cheap HTML to text for snippets and the search index. Not for display.
 * Works on cut-off HTML too (a 3 KB peek often ends inside <style> or <head>): blocks that never
 * close are dropped to the end, and when a <body> tag exists everything before it is ignored.
 *
 * Every step takes time in proportion to the length of the text, also for hostile input (see
 * textScan.ts). Never add a regular expression here that can scan the same text again and again.
 */
export function stripHtml(html: string): string {
  // Comments, including Outlook conditional comments (<!--[if gte mso 9]><xml>...<![endif]-->), then
  // downlevel-revealed conditionals and doctype: <![if !mso]>, <![endif]>, <!DOCTYPE ...>
  let s = replaceDelimited(replaceDelimited(html, '<!--', '-->', 'drop'), '<!', '>', 'keep');
  // A cut-off peek can start in the middle of a block: "...css... </style><![endif]-->". Drop
  // everything up to an orphan closing tag (one with no opening tag before it).
  for (const tag of ['style', 'script', 'head', 'title', 'xml', 'noscript', 'template']) {
    const close = new RegExp(`</${tag}\\s*>`, 'i').exec(s);
    if (close && !new RegExp(`<${tag}\\b`, 'i').test(s.slice(0, close.index)))
      s = s.slice(close.index + close[0].length);
  }
  // Left-over comment markers whose other half was cut off.
  s = s.replace(/-->/g, ' ');
  // Skip the document head when we can see where the body starts.
  const body = /<body\b/i.exec(s);
  const bodyEnd = body ? s.indexOf('>', body.index) : -1;
  if (bodyEnd >= 0) s = s.slice(bodyEnd + 1);
  s = replaceBlocks(replaceBlocks(s, DROPPED_BLOCKS), DROPPED_MJ_BLOCKS);
  // An unclosed block (cut-off input) swallows the rest of the text.
  const unclosed =
    /<(?:script|style|head|title|xml|noscript|template|mj-head|mj-style|mj-attributes|mj-global-style)\b/i.exec(s);
  if (unclosed) s = s.slice(0, unclosed.index) + ' ';
  s = s.replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])>/gi, ' ');
  // All other tags, and a tag that is cut off at the end of the chunk.
  s = dropTags(s);
  s = stripInvisible(decodeEntities(s));
  return stripCss(s).replace(/\s+/g, ' ').trim();
}

// Start of an embedded JSON object / array: {"key": ...  or  [{"key": ...
const JSON_OPEN = /[[{]\s*(?:\{\s*)?"[^"\\\r\n]{1,60}"\s*:/g;

/**
 * Remove JSON that leaked into text (Mailjet / MJML editor data, tracking blobs). A blob that is cut
 * off (partial fetch) is dropped to the end. One linear pass; no parser.
 */
export function stripJsonBlobs(src: string): string {
  if (!src.includes('"')) return src;
  JSON_OPEN.lastIndex = 0;
  let out = '';
  let pos = 0;
  for (;;) {
    JSON_OPEN.lastIndex = pos;
    const m = JSON_OPEN.exec(src);
    if (!m) break;
    out += src.slice(pos, m.index) + ' ';
    let depth = 0;
    let inStr = false;
    let end = -1;
    for (let i = m.index; i < src.length; i++) {
      const c = src[i];
      if (inStr) {
        if (c === '\\') i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if ((c === '}' || c === ']') && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) return out; // cut off: nothing real follows
    pos = end + 1;
  }
  return out + src.slice(pos);
}

/** Does a stored snippet look like code instead of text? (Used by the repair job and the tests.) */
export const BROKEN_SNIPPET_LIKE = [
  '{%',
  '[{%',
  '%{"%',
  '%tagName%',
  '%mj-%',
  '%@media%',
  '%font-family:%',
  '%<!--%',
  '%<style%',
  '%<mj%',
  // HTML that survived (0.6.16): closing tags, fragments, conditional comments, attributes.
  '%</%',
  '%<div %',
  '%<div>%',
  '%<table %',
  '%<table>%',
  '%<span %',
  '%<span>%',
  '%<td %',
  '%<td>%',
  '%<tr %',
  '%<tr>%',
  '%<img %',
  '%<img>%',
  '%<br %',
  '%<br>%',
  '%<br/%',
  '%<body %',
  '%<body>%',
  '%<html%',
  '%<![%',
  '%-->%',
  '%class="%',
];

const MARKUP_LIKE =
  /<\/[a-z][a-z0-9:-]*\s*>|<!--|<!\[|<(?:div|table|span|style|script|html|head|body|p|br|img|a|td|tr|th|ul|li|font|center|meta|link|title|mj-[a-z]+)(?=[\s/>]|$)/i;

/** Does this text contain HTML tags or comment markers (so it must be stripped like HTML)? */
export function looksLikeMarkup(s: string): boolean {
  return MARKUP_LIKE.test(s);
}

export function looksBrokenSnippet(s: string): boolean {
  return (
    /^s*[[{]|tagName|mj-|@media|font-family:|<!--|<style|<mj|{"|-->|class="/.test(s) ||
    looksLikeMarkup(s)
  );
}

// A web address without "http://": host.tld followed by a path, query or fragment
// (music.amazon.com?ref_=..., example.com/x?y=1). A bare "amazon.com" does not match.
const BARE_HOST = String.raw`(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|edu|gov|info|biz|io|app|dev|shop|store|online|site|xyz|[a-z]{2})(?![a-z0-9-])[/?#][^\s)\]>]*`;
const BARE_URL_ANYWHERE = new RegExp(String.raw`(?<![\w@.\-/])` + BARE_HOST, 'gi');
const BARE_URL_LEADING = new RegExp('^' + BARE_HOST, 'i');
const SCHEME_URL_LEADING = /^(?:https?:\/\/|www\.)\S*/i;
// Separators left in front of the text after a link was removed.
const LEADING_JUNK = /^(?:[\s|:;,.>*_~=/\\)\]–—•·]|-(?=[\s-]|$))+/;

/** A long or tracking-style bare address: has a query string, or is longer than 40 characters. */
function isTrackingUrl(u: string): boolean {
  return /[?=&]/.test(u) || u.length > 40;
}

/**
 * Remove image placeholders, web addresses and "view in browser" lines from snippet text.
 * Addresses at the start are always dropped; a short bare address in a sentence is kept.
 */
export function cleanSnippetText(src: string): string {
  let s = replaceImageMarks(stripCss(stripJsonBlobs(src)))
    .replace(/\[\s*(?:(?:image|img|inline image|cid)\b|data:[a-z]+\/)\S*/gi, ' ')
    // Pictures written into the text: data:image/png;base64,iVBOR...
    .replace(/\bdata:[a-z]+\/[a-z0-9.+-]{1,60}[;,]\S*/gi, ' ');
  // Markdown-style [text](url): keep the text.
  s = unwrapMarkdownLinks(s)
    // Links in angle brackets or square brackets, and bare URLs.
    .replace(/[<[(]\s*(?:https?:\/\/|www\.)[^\s>\])]*\s*[>\])]?/gi, ' ')
    .replace(/(?:https?:\/\/|www\.)\S*/gi, ' ')
    // Long addresses without "http://" (tracking links) in the middle of the text.
    .replace(BARE_URL_ANYWHERE, (m) => (isTrackingUrl(m) ? ' ' : m))
    .replace(/<\s*>|\(\s*\)|\[\s*\]/g, ' ');
  s = trimBrokenEnd(stripInvisible(s))
    .replace(/\s+/g, ' ')
    .trim();
  // "View in browser" style opening lines and addresses at the start, possibly several in a row.
  const lead =
    /^(?:(?:view|read|open)\s+(?:this\s+)?(?:email|message|newsletter|mail|it|online)?\s*(?:in|on)\s+(?:your\s+|a\s+)?(?:web\s+)?browser|having trouble (?:viewing|reading) this (?:email|message)\??(?: view it in your browser)?|(?:email )?not displaying (?:correctly|properly)\??(?: view it in your browser)?)[\s.:|-]*/i;
  for (let i = 0; i < 8; i++) {
    const next = s
      .replace(LEADING_JUNK, '')
      .replace(lead, '')
      .replace(SCHEME_URL_LEADING, '')
      .replace(BARE_URL_LEADING, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

/** Length of a stored list preview. */
export const PREVIEW_CHARS = 200;

/**
 * Previews are made from the first 256 KB of the text or HTML. When that shows nothing (a very long
 * head), one more try with 1 MB. The search index reads the first 1 MB of HTML.
 */
export const PREVIEW_INPUT_CHARS = 256 * 1024;
export const SEARCH_INPUT_CHARS = 1024 * 1024;

/**
 * `text` is the plain-text part (null when the message only has HTML: do not pass text that was
 * generated from the HTML). `max` caps the length.
 */
export function makeSnippet(text: string | null, html: string | null, max = PREVIEW_CHARS): string {
  const first = snippetFrom(text, html, max, PREVIEW_INPUT_CHARS);
  const cut = (text?.length ?? 0) > PREVIEW_INPUT_CHARS || (html?.length ?? 0) > PREVIEW_INPUT_CHARS;
  return first || !cut ? first : snippetFrom(text, html, max, SEARCH_INPUT_CHARS);
}

/** A preview this short with padding behind it is only the sender's name or a greeting. */
const THIN_CHARS = 40;

/**
 * Is there nothing in this text part but a few words and padding? Then the HTML part may say more.
 * The peek at arrival (imap/snippets.ts) and `makeSnippet` both ask this, so they find the same preview.
 */
export function isThinPreview(snippet: string, text: string): boolean {
  return snippet.length < THIN_CHARS && isPadded(text);
}

/** The preview of the HTML part is used for a thin text part only when it says more. */
export function fullerPreview(fromText: string, fromHtml: string): string {
  return fromHtml.length > fromText.length ? fromHtml : fromText;
}

// Small tags that `looksLikeMarkup` does not count. Only for text where they were written as codes.
const CODED_TAG = /<\/?(?:b|i|u|s|em|strong|small|big|sub|sup|code|pre|tt|hr|h[1-6]|blockquote)\s*\/?>/gi;

/** The preview of a real text part: codes are read as characters, and never turn into markup. */
function previewOfText(raw: string, max: number): string {
  let text = decodeText(raw);
  if (text !== raw) {
    text = text.replace(CODED_TAG, ' ');
    if (looksLikeMarkup(text)) text = stripHtml(text);
  }
  return text.trim() ? finishSnippet(cleanSnippetText(text), max) : '';
}

function previewOfHtml(html: string, max: number): string {
  return finishSnippet(cleanSnippetText(dropCodedFillers(stripHtml(html))), max);
}

function snippetFrom(fullText: string | null, fullHtml: string | null, max: number, cap: number): string {
  const text = fullText && fullText.length > cap ? fullText.slice(0, cap) : fullText;
  const html = fullHtml && fullHtml.length > cap ? fullHtml.slice(0, cap) : fullHtml;
  // A "plain text" part that is really HTML (a document, a fragment, a cut-off block): strip it
  // like HTML. Any text that contains tags is treated this way.
  if (text && looksLikeMarkup(text)) return previewOfHtml(html || text, max);
  const fromText = text ? previewOfText(text, max) : '';
  if (!html || (fromText && !isThinPreview(fromText, text!))) return fromText;
  return fullerPreview(fromText, previewOfHtml(html, max));
}

/** Last guard: escaped markup (&lt;div&gt;) still there after cleaning is stripped once more. */
function finishSnippet(s: string, max: number): string {
  if (s && looksLikeMarkup(s)) s = cleanSnippetText(stripHtml(s));
  return s.slice(0, max);
}

const LETTER = '[\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{N}]';
/** A place where a word may be broken. (Not in other scripts: there it can stand between two words, as in Thai.) */
const SOFT_BREAK = new RegExp(`(?<=${LETTER})[\\u00ad\\u200b]+(?=${LETTER})`, 'gu');

/** A text part for the search index: "perch&eacute;" is found as a word, and padding is not text. */
function wordsOfText(text: string): string {
  const head = text.length > SEARCH_INPUT_CHARS ? text.slice(0, SEARCH_INPUT_CHARS) : text;
  const s = decodeText(head).replace(SOFT_BREAK, '');
  return s === head ? text : stripInvisible(s).replace(/\u00a0/g, ' ');
}

const FTS_CHARS = 100 * 1024;
/** Words that are only in the HTML: not more than this, on top of it. */
const MISSING_CHARS = 8 * 1024;
/** A word as the search index sees it (unicode61: letters and digits, without accents and capitals). */
const WORD = /[\p{L}\p{N}\p{Co}\p{M}]+/gu;
/** (A very long one keeps its accents: to sort a long row of them takes seconds.) */
const plainWord = (w: string): string => (w.length > 100 ? w : w.normalize('NFD').replace(/\p{M}+/gu, '')).toLowerCase();

/** The words of `html` that are not in `plain`, each once: the text part can leave out or join some of them. */
function missingWords(plain: string, html: string): string {
  const known = new Set<string>();
  for (const [w] of plain.matchAll(WORD)) known.add(plainWord(w));
  let out = '';
  for (const [w] of html.matchAll(WORD)) {
    const key = plainWord(w);
    if (!key || known.has(key)) continue;
    known.add(key);
    if (out.length + w.length >= MISSING_CHARS) continue;
    out += (out ? ' ' : '') + w;
  }
  return out;
}

/** Text stored in the search index, capped at 100 KB (ARCHITECTURE 5.5). */
export function ftsText(text: string | null, html: string | null): string {
  const plain = text && text.trim() ? wordsOfText(text) : '';
  const fromHtml = html ? stripHtml(html.slice(0, SEARCH_INPUT_CHARS)) : '';
  if (!plain || !fromHtml) return (plain || fromHtml).slice(0, FTS_CHARS);
  // The text part can be just a footer, or "open this in your browser": then the words are in the HTML.
  if (fromHtml.length > plain.trim().length) return `${plain}\n${fromHtml}`.slice(0, FTS_CHARS);
  const start = plain.slice(0, FTS_CHARS);
  const missing = missingWords(start, fromHtml.slice(0, FTS_CHARS));
  return missing ? `${start}\n${missing}` : start;
}

/** A word that was cut in pieces has not more of them than this. */
const MAX_PIECES = 20;

/**
 * For the repair of stored mail: `now` with the words of the index text `old` that would get lost. The pieces of a word
 * that is one word now ("W ord") are not lost. Each kept word gets its own line, and only words on one line can be pieces:
 * so a second time gives the same.
 */
export function keepWords(old: string, now: string): string {
  if (old === now) return now;
  const have = new Set<string>();
  for (const [w] of now.matchAll(WORD)) have.add(plainWord(w));
  const found = [...old.matchAll(WORD)];
  const words = found.map(([w]) => w);
  const keys = words.map(plainWord);
  const newLine = found.map((m, i) => i > 0 && old.slice(found[i - 1]!.index + words[i - 1]!.length, m.index).includes('\n'));
  /** Up to here the words are pieces of a word. */
  let end = 0;
  const lost: string[] = [];
  keys.forEach((key, i) => {
    let joined = key;
    for (let k = i + 1; k < keys.length && k < i + MAX_PIECES && joined.length <= 100 && !newLine[k]; k++) {
      joined += keys[k]!;
      if (k >= end && have.has(joined)) end = k + 1;
    }
    if (i < end || !key || have.has(key)) return;
    lost.push(words[i]!);
  });
  return lost.length === 0 ? now : `${now}\n${[...new Map(lost.map((w) => [plainWord(w), w])).values()].join('\n')}`;
}

/** Hint for the UI: does the HTML pull in remote content (http/https images, srcset, CSS url())? */
export function hasRemoteImages(html: string | null): boolean {
  if (!html) return false;
  return (
    hasRemoteImageTag(html) ||
    hasRemoteValue(html, /\bbackground\s*=/gi, false) ||
    hasRemoteValue(html, /url\(/gi, true)
  );
}

export { safeFileName } from '../../shared/fileName';

/**
 * SQL (SQLite) test for "the stored preview starts with a web address" (column `m.snippet`):
 * after leading separators, the first word is http(s)://..., www... or host.tld followed by / ? #.
 * Used by the repair job; the same rule as migration 018.
 */
export const LEADING_URL_SQL = (() => {
  const s = "lower(ltrim(m.snippet, ' <[(|:*>-'))";
  return (
    `(${s} LIKE 'http://%' OR ${s} LIKE 'https://%' OR ${s} LIKE 'www.%' OR ` +
    `substr(${s}, 1, instr(${s} || ' ', ' ') - 1) GLOB '*[a-z0-9].[a-z][a-z]*[/?#]*')`
  );
})();

/**
 * A picture that the text of the mail shows (a logo): Forward leaves it out. Another file that the text only points at is
 * a real attachment, and no window lists it: it goes along.
 */
export function isPictureInText(a: { inline: boolean; contentType: string; filename: string | null }): boolean {
  if (!a.inline) return false;
  return /^image\//i.test(a.contentType) || (/^application\/octet-stream$/i.test(a.contentType) && /\.(png|jpe?g|jfif|gif|webp|bmp|svg|tiff?)$/i.test(a.filename ?? ''));
}
