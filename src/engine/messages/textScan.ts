// Text scanners for previews and the search index (used by bodyUtils.ts). They do the work of regular
// expressions such as /<style[\s\S]*?<\/style>/g, but in time that grows with the length of the text.
// A regular expression starts a new search at every possible beginning, so 1 MB of "<style<style<style"
// would keep the engine busy for hours. The rule in this file: a position is found by walking forward,
// and "there is no such character after here" is remembered instead of being searched again.

/**
 * Replace every `open ... close` (nearest close) with one space.
 * An `open` without a `close` after it: 'keep' leaves the text as it is, 'drop' removes the rest.
 */
export function replaceDelimited(s: string, open: string, close: string, unclosed: 'keep' | 'drop'): string {
  let from = s.indexOf(open);
  if (from < 0) return s;
  let out = '';
  let pos = 0;
  while (from >= 0) {
    const end = s.indexOf(close, from + open.length);
    // No closing mark after this one means there is none after any later one either.
    if (end < 0) return unclosed === 'drop' ? out + s.slice(pos, from) + ' ' : out + s.slice(pos);
    out += s.slice(pos, from) + ' ';
    pos = end + close.length;
    from = s.indexOf(open, pos);
  }
  return out + s.slice(pos);
}

/** Replace `<name ...> ... </name>` blocks (nearest closing tag of the same name) with one space. */
export function replaceBlocks(s: string, names: string[]): string {
  const opener = new RegExp(`<(${names.join('|')})\\b`, 'gi');
  /** Names with no closing tag in the rest of the text. */
  const never = new Set<string>();
  const closers = new Map<string, RegExp>();
  let out = '';
  let pos = 0;
  for (let m = opener.exec(s); m; m = opener.exec(s)) {
    const name = m[1]!.toLowerCase();
    if (never.has(name)) continue;
    let closer = closers.get(name);
    if (!closer) closers.set(name, (closer = new RegExp(`</${name}\\s*>`, 'gi')));
    closer.lastIndex = m.index + m[0].length;
    if (!closer.exec(s)) {
      never.add(name);
      continue;
    }
    out += s.slice(pos, m.index) + ' ';
    pos = closer.lastIndex;
    opener.lastIndex = pos;
  }
  return pos === 0 ? out + s : out + s.slice(pos);
}

/** Tags for the look of letters: they can stand inside a word. (Not a link: links in a row are seen apart. Not sup: "price<sup>1</sup>" is a word and a note.) */
const LETTER_TAGS = new Set('b i u s em strong small big font span sub mark ins del strike tt wbr'.split(' '));
/** With a class or one of these styles, an element can stand apart from the text around it. */
const MAY_BE_APART = /\b(?:class|id)\b|display|position|float|width|height|padding|margin|border/i;
const MAX_ATTRS = 500;

/**
 * Replace every tag with a space, so that no two words are joined; a tag that is cut off at the end removes the
 * rest. Only a tag that is surely inside the text gives nothing: "<b>W</b>ord" is one word. In doubt it is a space.
 */
export function dropTags(s: string): string {
  let from = s.indexOf('<');
  if (from < 0) return s;
  /** The letter tags that are open now: is it a plain one? */
  const open: { name: string; plain: boolean }[] = [];
  let out = '';
  let pos = 0;
  /** The number of tags since the last text, and whether they set the texts apart (then each one is a space). */
  let tags = 0;
  let apart = false;
  /** One of them was an end tag: when a start tag follows, these are two elements. */
  let ended = false;
  while (from >= 0) {
    if (from > pos) {
      out += (apart ? ' '.repeat(tags) : '') + s.slice(pos, from);
      tags = 0;
      apart = ended = false;
    }
    const end = s.indexOf('>', from + 1);
    if (end < 0) return `${out} `;
    tags++;
    const closing = s[from + 1] === '/';
    const at = from + (closing ? 2 : 1);
    let k = at;
    while (k < end && k - at < 8 && /[a-z]/i.test(s[k]!)) k++;
    const name = s.slice(at, k).toLowerCase();
    if (!LETTER_TAGS.has(name) || !(k === end || s[k] === '/' || isSpace(s[k]))) apart = true;
    else if (closing) {
      ended = true;
      // Not in order: nobody knows which one this ends.
      if (open.at(-1)?.name !== name) apart = true;
      else if (!open.pop()!.plain) apart = true;
    } else {
      const plain = end - k <= MAX_ATTRS && !MAY_BE_APART.test(s.slice(k, end));
      if (!plain || ended) apart = true;
      if (name !== 'wbr') open.push({ name, plain });
    }
    pos = end + 1;
    from = s.indexOf('<', pos);
  }
  return out + (apart ? ' '.repeat(tags) : '') + s.slice(pos);
}

const isSpace = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);

function skipSpace(s: string, i: number): number {
  while (i < s.length && isSpace(s[i])) i++;
  return i;
}

/** Finds the next character of a set. Positions must not go down between calls: the last find is used again. */
class NextOf {
  private at = -1;

  constructor(
    private readonly s: string,
    private readonly set: string,
  ) {}

  /** Index of the first character of the set at or after `i`, or the length of the text. */
  from(i: number): number {
    if (this.at < i) {
      let k = i;
      while (k < this.s.length && !this.set.includes(this.s[k]!)) k++;
      this.at = k;
    }
    return this.at;
  }
}

/** The end of a `{ ... }` block with at most one level of blocks inside, or -1 (deeper, or never closed). */
function endOfBlock(s: string, open: number): number {
  let i = open + 1;
  let inner = false;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '}') {
      if (!inner) return i + 1;
      inner = false;
    } else if (c === '{') {
      if (inner) return -1;
      inner = true;
    }
  }
  return -1;
}

const AT_RULE = /@(?:font-face|media|import|charset|page|keyframes|supports|-[a-z]+-keyframes)\b/gi;
const AT_BLOCK = /@(?:font-face|media|keyframes|supports)\b/gi;

/** "@font-face {...}", "@media ... { a {...} }", "@import ...;" */
function stripAtRules(s: string): string {
  if (!s.includes('@')) return s;
  const next = new NextOf(s, '{};');
  const ends = new Map<number, number>();
  let out = '';
  let pos = 0;
  AT_RULE.lastIndex = 0;
  for (let m = AT_RULE.exec(s); m; m = AT_RULE.exec(s)) {
    const stop = next.from(m.index + m[0].length);
    if (stop >= s.length) break; // nothing closes this rule or a later one
    let end = -1;
    if (s[stop] === ';') end = stop + 1;
    else if (s[stop] === '{') {
      // Many rules in a row can lead to the same "{": look at it once.
      const known = ends.get(stop);
      end = known ?? endOfBlock(s, stop);
      if (known === undefined) ends.set(stop, end);
    }
    if (end < 0) continue;
    out += s.slice(pos, m.index) + ' ';
    pos = end;
    AT_RULE.lastIndex = end;
  }
  return out + s.slice(pos);
}

/** An at-rule whose block is cut off (or nested too deep) swallows the rest. */
function cutOpenAtRule(s: string): string {
  if (!s.includes('@')) return s;
  const next = new NextOf(s, '{}');
  AT_BLOCK.lastIndex = 0;
  for (let m = AT_BLOCK.exec(s); m; m = AT_BLOCK.exec(s)) {
    const stop = next.from(m.index + m[0].length);
    if (stop >= s.length) break;
    if (s[stop] === '{') return s.slice(0, m.index) + ' ';
  }
  return s;
}

const DECLARATION = /\s*[a-z-]+\s*:/iy;
const SELECTOR_MAX = 80;

/** "selector { prop: value }", with up to 80 characters of selector, becomes one space. */
function stripRules(s: string): string {
  let open = s.indexOf('{');
  if (open < 0) return s;
  const brace = new NextOf(s, '{}');
  let out = '';
  let pos = 0;
  /** Just after the last "{", "}" or ";" seen before `open`. */
  let runStart = 0;
  let scanned = 0;
  while (open >= 0) {
    for (; scanned < open; scanned++) {
      const c = s[scanned];
      if (c === '}' || c === ';' || c === '{') runStart = scanned + 1;
    }
    let next = open + 1;
    DECLARATION.lastIndex = next;
    if (DECLARATION.test(s)) {
      const end = brace.from(DECLARATION.lastIndex);
      if (s[end] === '}') {
        out += s.slice(pos, Math.max(pos, runStart, open - SELECTOR_MAX)) + ' ';
        pos = end + 1;
        next = pos;
      }
    }
    open = s.indexOf('{', next);
  }
  return out + s.slice(pos);
}

/** The same, for a last rule whose "}" is cut off. */
function cutOpenRule(s: string): string {
  const open = s.lastIndexOf('{');
  if (open < 0) return s;
  DECLARATION.lastIndex = open + 1;
  if (!DECLARATION.test(s) || s.indexOf('}', DECLARATION.lastIndex) >= 0) return s;
  let from = open;
  while (from > 0 && open - from < SELECTOR_MAX && !'{};'.includes(s[from - 1]!)) from--;
  return s.slice(0, from) + ' ';
}

/** Remove CSS that leaked into text: at-rules ("@font-face {...}") and "selector { prop: value }" blocks. */
export function stripCss(src: string): string {
  return cutOpenRule(stripRules(cutOpenAtRule(stripAtRules(src))));
}

const IMAGE_MARK = /\[\s*(?:(?:image|img|inline image|cid)\b|data:[a-z]+\/)/gi;

/** "[image: logo]", "[cid:part1@x]", "[data:image/png;base64,...]" become a space. Marks without "]" stay (the caller handles them). */
export function replaceImageMarks(s: string): string {
  if (!s.includes('[')) return s;
  let out = '';
  let pos = 0;
  IMAGE_MARK.lastIndex = 0;
  for (let m = IMAGE_MARK.exec(s); m; m = IMAGE_MARK.exec(s)) {
    const end = s.indexOf(']', m.index + m[0].length);
    if (end < 0) break;
    out += s.slice(pos, m.index) + ' ';
    pos = end + 1;
    IMAGE_MARK.lastIndex = pos;
  }
  return out + s.slice(pos);
}

const LINK_START = /\s*(?:https?:\/\/|www\.)/iy;
const LINK_TEXT_MAX = 200;

/** Markdown-style [text](https://...) becomes " text ". */
export function unwrapMarkdownLinks(s: string): string {
  let mid = s.indexOf('](');
  if (mid < 0) return s;
  /** Where an address stops: ")" or a space. */
  let stopAt = -1;
  /** The end of the link for the last `stopAt` (-1 = not a link). */
  let linkEnd = -1;
  let out = '';
  let pos = 0;
  while (mid >= 0) {
    // The text part: the first "[" with no "]" or line break up to `mid`, at most 200 characters.
    let text = -1;
    for (let i = mid - 1; i >= pos && i >= mid - 1 - LINK_TEXT_MAX; i--) {
      const c = s[i];
      if (c === '[') text = i;
      else if (c === ']' || c === '\n') break;
    }
    LINK_START.lastIndex = mid + 2;
    if (text >= 0 && LINK_START.test(s)) {
      const from = LINK_START.lastIndex;
      if (stopAt < from) {
        stopAt = from;
        while (stopAt < s.length && s[stopAt] !== ')' && !isSpace(s[stopAt])) stopAt++;
        const close = skipSpace(s, stopAt);
        linkEnd = s[close] === ')' ? close + 1 : -1;
      }
      if (linkEnd >= 0) {
        out += s.slice(pos, text) + ` ${s.slice(text + 1, mid)} `;
        pos = linkEnd;
        mid = s.indexOf('](', pos);
        continue;
      }
    }
    mid = s.indexOf('](', mid + 1);
  }
  return out + s.slice(pos);
}

/** Drop replacement characters at the very end (a cut-off multi-byte character). */
export function trimBrokenEnd(s: string): string {
  const t = s.trimEnd();
  let end = t.length;
  while (end > 0 && t.charCodeAt(end - 1) === 0xfffd) end--;
  return end === t.length ? s : t.slice(0, end);
}

const REMOTE = /(?:https?:)?\/\//iy;
const REMOTE_HTTP = /https?:\/\//iy;

/** Is the value at `i` (spaces and one quote allowed in front) a remote address? */
function remoteAt(s: string, i: number, protocolRelative: boolean): boolean {
  let k = skipSpace(s, i);
  if (s[k] === '"' || s[k] === "'") k = skipSpace(s, k + 1);
  const re = protocolRelative ? REMOTE : REMOTE_HTTP;
  re.lastIndex = k;
  return re.test(s);
}

/** Is there a match of `before` (global) that is followed by a remote address? */
export function hasRemoteValue(html: string, before: RegExp, protocolRelative: boolean): boolean {
  before.lastIndex = 0;
  for (let m = before.exec(html); m; m = before.exec(html)) {
    if (remoteAt(html, m.index + m[0].length, protocolRelative)) return true;
  }
  return false;
}

/** <img src="https://...">, <video poster=...>, <source srcset=...> and so on. */
export function hasRemoteImageTag(html: string): boolean {
  const tag = /<(?:img|video|source|image|input)\b/gi;
  const attr = /\b(?:src|poster|srcset)\s*=/gi;
  /** The next attribute at or after the current tag; kept when it belongs to a later tag. */
  let a = attr.exec(html);
  for (let m = tag.exec(html); m && a; m = tag.exec(html)) {
    const from = m.index + m[0].length;
    const close = html.indexOf('>', from);
    const end = close < 0 ? html.length : close;
    if (a.index < from) {
      attr.lastIndex = from;
      a = attr.exec(html);
    }
    for (; a && a.index < end; a = attr.exec(html)) {
      if (remoteAt(html, a.index + a[0].length, true)) return true;
    }
    tag.lastIndex = end;
  }
  return false;
}
