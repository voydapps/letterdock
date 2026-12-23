// Pure helpers for cached bodies.
import {
  hasRemoteImageTag,
  hasRemoteValue,
  replaceBlocks,
  replaceDelimited,
  replaceImageMarks,
  stripCss,
  trimBrokenEnd,
  unwrapMarkdownLinks,
} from './textScan';

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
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
  zwnj: '',
  zwj: '',
  shy: '',
};

// HTML 4 Latin-1 names for U+00A0..U+00FF (accented letters in Italian, French, Spanish... mail).
const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';
const LATIN1_BY_NAME = new Map<string, string>(
  LATIN1.split(' ').map((n, i) => [n, String.fromCharCode(0xa0 + i)] as [string, string]),
);

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' ';
      // Dashes and quotes become plain ASCII; other characters stay as they are.
      if (code === 0x2013 || code === 0x2014) return '-';
      if (code === 0x2018 || code === 0x2019) return "'";
      if (code === 0x201c || code === 0x201d) return '"';
      return String.fromCodePoint(code);
    }
    // Case matters for the letters (Eacute vs eacute); the punctuation names are lower case.
    return NAMED_ENTITIES[body.toLowerCase()] ?? LATIN1_BY_NAME.get(body) ?? ' ';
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

/** Removes the invisible characters (checked by code, so no regex class of combining characters is needed). */
function stripInvisible(text: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xad) continue;
    if (!INVISIBLE_CODES.has(c) && !INVISIBLE_RANGES.some(([lo, hi]) => c >= lo && c <= hi)) continue;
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
  s = replaceDelimited(s, '<', '>', 'drop');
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
export function makeSnippet(text: string | null, html: string | null, max = 200): string {
  const first = snippetFrom(text, html, max, PREVIEW_INPUT_CHARS);
  const cut = (text?.length ?? 0) > PREVIEW_INPUT_CHARS || (html?.length ?? 0) > PREVIEW_INPUT_CHARS;
  return first || !cut ? first : snippetFrom(text, html, max, SEARCH_INPUT_CHARS);
}

function snippetFrom(fullText: string | null, fullHtml: string | null, max: number, cap: number): string {
  const text = fullText && fullText.length > cap ? fullText.slice(0, cap) : fullText;
  const html = fullHtml && fullHtml.length > cap ? fullHtml.slice(0, cap) : fullHtml;
  // A "plain text" part that is really HTML (a document, a fragment, a cut-off block): strip it
  // like HTML. Any text that contains tags is treated this way.
  const textIsMarkup = !!text && looksLikeMarkup(text);
  if (textIsMarkup && !html) return finishSnippet(cleanSnippetText(stripHtml(text)), max);
  const fromText = text && text.trim() && !textIsMarkup ? cleanSnippetText(text) : '';
  if (fromText) return finishSnippet(fromText, max);
  return html ? finishSnippet(cleanSnippetText(stripHtml(html)), max) : '';
}

/**
 * Is this stored text one that the mail parser made from the HTML (before 0.7), not a part of the mail?
 * `source`: the raw message, when it is stored. For the repair job only.
 */
export function isGeneratedText(text: string, html: string, source: Uint8Array | null): boolean {
  if (source) {
    const raw = Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('latin1');
    if (!/^content-type:\s*text\/plain\b/im.test(raw)) return true;
  }
  if (/\[data:[a-z]+\//i.test(text.slice(0, PREVIEW_INPUT_CHARS))) return true;
  // The same words, but some in capitals (headings).
  const a = makeSnippet(text, null).slice(0, 40);
  const b = makeSnippet(null, html).slice(0, 40);
  return a !== b && a.toLowerCase() === b.toLowerCase();
}

/** Last guard: escaped markup (&lt;div&gt;) still there after cleaning is stripped once more. */
function finishSnippet(s: string, max: number): string {
  if (s && looksLikeMarkup(s)) s = cleanSnippetText(stripHtml(s));
  return s.slice(0, max);
}

/** Text stored in the search index, capped at 100 KB (ARCHITECTURE 5.5). */
export function ftsText(text: string | null, html: string | null): string {
  const plain = text && text.trim() ? text : '';
  const fromHtml = html ? stripHtml(html.slice(0, SEARCH_INPUT_CHARS)) : '';
  // The text part can be just a footer, or "open this in your browser": then the words are in the HTML.
  const src = !plain ? fromHtml : fromHtml.length > plain.trim().length ? `${plain}\n${fromHtml}` : plain;
  return src.slice(0, 100 * 1024);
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
