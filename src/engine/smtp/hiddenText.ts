// The preview line of a newsletter: text at the very top that only the mail list should show. It is cut out of the
// source of a mail for a reply or forward. Everything here is on the careful side, because a cut must never take text
// that the reader saw: only a plain, short <div> or <span> with display:none before the first text of the mail is
// cut, and only when no style sheet could show it again. With anything unusual the text stays in the quote.

const W = '[ \\t\\n\\r\\f]';
const ATTR = `${W}+[a-z_:][\\w:.-]*(?:${W}*=${W}*(?:"[^"<>]*"|'[^'<>]*'|[^\\s"'=<>\`]+))?`;
/** What can stand before the first text: comments and the like, a style sheet (1), tags (2 to 4), and spaces (5). */
const TOP = new RegExp(
  '<!--(?:-?>|[^]*?--!?>)|<(?:!(?!--)|\\?)[^>]*>|<title>[^<]*</title>|' +
    `<style(?:${ATTR})*${W}*>([^]*?)</style(?:${W}*>|[ \\t\\n\\r\\f/])|` +
    `<(/?)(html|head|body|meta|link|img|center|div|span|table|tbody|tr|td)((?:${ATTR})*)${W}*/?>|([^<]{1,20000})`,
  'iy',
);
/** The start tag of a sheet, without a > in an attribute: that would not be its end. */
const SHEET = new RegExp(`^<style(?:${ATTR})*${W}*/?>`, 'i');
/** The rest of a preview line: only text, line breaks, and simple parts of text (often with the invisible characters). */
const LINE = new RegExp(`([^<]*(?:(?:<br${W}*/?>|<div>[^<]*</div>|<span>[^<]*</span>)[^<]*)*)</(div|span)${W}*>`, 'iy');
const READABLE = /[\p{L}\p{N}\p{P}\p{S}]/gu;

/** Parts looked at before the first text. (Also far below the depth where a browser stops nesting: 512.) */
const MAX_PARTS = 300;
const MAX_CUTS = 10;
/** Longest preview line: letters, digits and signs, and with the invisible characters that fill it up. */
const MAX_LETTERS = 300;
const MAX_LINE = 20_000;
const MAX_STYLE = 2000;
const MAX_NAMES = 2000;
const MAX_SHEETS = 200_000;
/** The preview line and everything before it. */
const MAX_TOP = 500_000;
/** A longer mail is not searched for style sheets, and so it is left alone. (A quote has only its first part.) */
const MAX_MAIL = 5_000_000;

interface Cut {
  from: number;
  to: number;
  tag: string;
  /** Its class and id, as in a selector. */
  names: Set<string>;
}

/** The number of characters that can be read: no spaces, and not the invisible ones that fill up a preview line. */
export function letters(html: string): number {
  const text = html.replace(/<[^>]*>|&(?:#(\d{1,7})|#x([\da-f]{1,6})|(nbsp|zwnj|zwj|shy|ensp|emsp|thinsp)|\w+);?/gi, (m, dec, hex, space) => {
    if (space || m.startsWith('<')) return ' ';
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : 'x';
  });
  return text.match(READABLE)?.length ?? 0;
}

/** The HTML without the preview line at the top (or a few of them); the same HTML when there is none, or any doubt. */
export function withoutPreview(html: string): string {
  if (html.length > MAX_MAIL) return html;
  const top = html.slice(0, MAX_TOP);
  const sheets: string[] = [];
  const cuts: Cut[] = [];
  let at = 0;
  for (let i = 0; i < MAX_PARTS && cuts.length < MAX_CUTS; i++) {
    TOP.lastIndex = at;
    const m = TOP.exec(top);
    if (!m || (m[5] && letters(m[5]))) break;
    const from = at;
    at = TOP.lastIndex;
    if (m[1]) sheets.push(m[1]);
    const tag = m[3]?.toLowerCase();
    const names = !m[2] && (tag === 'div' || tag === 'span') && hiddenBy(m[4]!);
    if (!names) continue;
    LINE.lastIndex = at;
    const [, line, end] = LINE.exec(top) ?? [];
    if (end?.toLowerCase() !== tag || line!.length > MAX_LINE || letters(line!) > MAX_LETTERS) break;
    at = LINE.lastIndex;
    cuts.push({ from, to: at, tag: tag!, names });
  }
  if (!cuts.length) return html;
  for (const m of html.slice(at).matchAll(/<style(?=[ \t\n\r\f/>])[^>]*(?:>([^]*?)(?:<\/style[ \t\n\r\f/>]|$)|$)/gi)) {
    if (!SHEET.test(m[0])) return html;
    sheets.push(m[1]!);
  }
  // A comment or an attribute can look like the start of a sheet: what follows is then read wrongly.
  if (sheets.join('').length > MAX_SHEETS || sheets.some((s) => /<style/i.test(s))) return html;
  const shows = sheets.map(selectorsThatShow);
  if (shows.includes(null)) return html;
  const selectors = new Set(shows.flatMap((s) => s!));
  let out = '';
  let done = 0;
  for (const c of cuts) {
    if ([...selectors].some((s) => couldMean(s, c))) break; // (this is the first visible text then)
    out += html.slice(done, c.from);
    done = c.to;
  }
  return out + html.slice(done);
}

/** The class and id of an element that its own style hides with display:none. null: not hidden, or not plain. */
function hiddenBy(attrs: string): Set<string> | null {
  const all = new Map<string, string>();
  for (const [a] of attrs.matchAll(new RegExp(ATTR, 'gi'))) {
    const [, name, value = ''] = /^\s*([^\s=]+)(?:\s*=\s*([^]*))?$/.exec(a)!;
    if (all.has(name!.toLowerCase())) return null;
    all.set(name!.toLowerCase(), value.replace(/^(["'])([^]*)\1$/, '$2'));
  }
  const style = all.get('style') ?? '';
  const [cls, id] = [all.get('class') ?? '', all.get('id') ?? ''];
  if (style.length > MAX_STYLE || cls.length + id.length > MAX_NAMES) return null;
  if (!/^(?:[ \t\n\r\f\w:;,.#%!+-]|'[\w -]*')*$/.test(style) || !/^[ \t\n\r\f\w-]*$/.test(cls + id)) return null;
  let hidden = false;
  for (const part of style.split(';')) {
    const [, name, value] = /^\s*([a-z-]+)\s*:([^:]+)$/i.exec(part) ?? [];
    if (!name && !part.trim()) continue;
    if (!name || /^all$/i.test(name)) return null;
    if (!/^display$/i.test(name)) continue;
    if (!/^\s*none\s*(?:!\s*important\s*)?$/i.test(value!)) return null;
    hidden = true;
  }
  const names = [...cls.split(/\s+/).map((c) => `.${c}`), `#${id}`];
  return hidden ? new Set(names.map((n) => n.toLowerCase())) : null;
}

/** The selectors of all rules with another `display` than none. null: not a plain sheet, it could do anything. */
function selectorsThatShow(css: string): string[] | null {
  // Comments, texts and addresses first, then everything in brackets: a star stands for what is not looked at.
  let flat = css.replace(
    /\/\*[^]*?(?:\*\/|$)|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*'|(?<![\w#@-])url\((?:[^()"'\\]*\)|\s*(?:"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*')\s*\))?/gi,
    (m) => (m.startsWith('/*') ? ' ' : /^url\($/i.test(m) ? '\\' : '*'),
  );
  for (let i = 0; i < 3; i++) flat = flat.replace(/\([^(){}[\]]*\)|\[[^(){}[\]]*\]/g, '*');
  if (/[^ -~\t\n\r\f]|[\\<&|"'()[\]]/.test(flat)) return null;
  const shows: string[] = [];
  let depth = 0;
  let selector: string | null = null;
  for (const [, text, brace] of flat.matchAll(/([^{}]*)([{}]|$)/g)) {
    // (The reading view never loads another sheet.)
    const part: string = selector === null ? text!.replace(/^(?:\s*@import\b[^;]*;)+/i, '') : text!;
    if (brace === '{') {
      if (selector !== null || part.includes(';')) return null;
      if (/^\s*@(?:media|supports)\b/i.test(part)) depth++;
      else selector = part;
    } else if (brace && selector !== null) {
      if (/(?<![\w-])(?:all|display)\s*:(?!\s*none\s*(?:!\s*important\s*)?(?:;|$))/i.test(part)) shows.push(...selector.split(','));
      selector = null;
    } else if (part.trim() || (brace && --depth < 0)) return null;
  }
  return selector === null && depth === 0 ? shows : null;
}

/** Could this selector mean the element? Only its last part is looked at; in doubt yes. */
function couldMean(selector: string, el: Cut): boolean {
  const last = selector.toLowerCase().split(/[\s>+~]+/).filter(Boolean).pop() ?? '';
  const type = /^[a-z][\w-]*/.exec(last)?.[0];
  if (type && type !== el.tag) return false;
  if (!/^[\w.#:-]*$/.test(last)) return true;
  return (last.match(/[.#][\w-]+/g) ?? []).every((n) => el.names.has(n));
}
