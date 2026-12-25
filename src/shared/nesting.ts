// Mail that would hold up the engine for many seconds is not given to html-to-text. Two things take it so long:
//   - Nesting. Its parser (htmlparser2) closes an open element only when that is the innermost one, so "<li><td><li><td>..."
//     goes two levels deeper each time, where a browser shows a flat list.
//   - Many lines in many levels of quotes or lists: each level writes all lines in it again, with one more "> ".
// One pass over the text, in the steps of the parser (tests/unit/nesting.test.ts compares them).

/** Far above every real mail, also one that never closes its cells; the parser needs well under a second for it. */
export const MAX_NESTED = 4000;

/**
 * The most work with quotes and lists: for each line its levels times their width, and a little for each character. Mail
 * just below this number mostly needs 0.1 seconds or less, the slowest that was found 0.3. A thread of 1 MB with 50 levels
 * has a fifth of it.
 */
const MAX_WORK = 100_000_000;
/** Shorter HTML can not have so much work, and not so many levels. */
const SMALL = 2000;
const LEVELS = new Set(['blockquote', 'ul', 'ol']);
/** The number of a list can have up to 27 characters ("mmmmmmmmdccclxxxviii"), and each line in it begins with so many. A usual level has 3. */
const WIDE = 9;
/** Elements that begin a new line, and the ones that also make an empty line. */
const LINES = new Map<string, number>([
  ...'br div tr li caption thead tbody tfoot address article aside footer form header main nav section'.split(' ').map((n) => [n, 1] as const),
  ...'p h1 h2 h3 h4 h5 h6 blockquote ul ol pre table hr'.split(' ').map((n) => [n, 2] as const),
]);

const P = ['p'];
const FORM = ['input', 'option', 'optgroup', 'select', 'button', 'datalist', 'textarea'];
/** Which innermost elements a start tag closes. */
const CLOSES = new Map<string, readonly string[]>([
  ...'p h1 h2 h3 h4 h5 h6 address article aside blockquote details div dl fieldset figcaption figure footer form header hr main nav ol pre section table ul'
    .split(' ')
    .map((n) => [n, P] as const),
  ...['select', 'input', 'output', 'button', 'datalist', 'textarea'].map((n) => [n, FORM] as const),
  ['tr', ['tr', 'th', 'td']],
  ['th', ['th']],
  ['td', ['thead', 'th', 'td']],
  ['body', ['head', 'link', 'script']],
  ['li', ['li']],
  ['option', ['option']],
  ['optgroup', ['optgroup', 'option']],
  ...['dd', 'dt'].map((n) => [n, ['dd', 'dt']] as const),
  ...['rt', 'rp'].map((n) => [n, ['rt', 'rp']] as const),
  ...['tbody', 'tfoot'].map((n) => [n, ['thead', 'tbody']] as const),
]);
const VOID = new Set('area base basefont br col command embed frame hr img input isindex keygen link meta param source track wbr'.split(' '));
/** What is in these is text, up to their end tag. */
const TEXT_ONLY = new Set(['script', 'style', 'title', 'textarea', 'xmp']);

/** A line break in <pre>, also written as a code. (The parser needs no semicolon after a number.) */
const BREAK = /\n|&(?:#0*10(?!\d)|#x0*a(?![\da-f])|NewLine;)/gi;

const W = '[ \\t\\n\\f\\r]';
const START = new RegExp(`[a-z][^/> \\t\\n\\f\\r]*`, 'iy');
const END = new RegExp(`${W}*([a-z][^> \\t\\n\\f\\r]*)`, 'iy');
/** One attribute, or the end of the tag (1: with a slash before it). A value in quotes can hold a ">". */
const ATTRIBUTE = new RegExp(`(?:${W}|/(?!>))*(?:(/?>)|[^/> \\t\\n\\f\\r][^=/> \\t\\n\\f\\r]*(?:${W}*=${W}*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^>"' \\t\\n\\f\\r][^> \\t\\n\\f\\r]*)?)?)`, 'y');

/** The place in the HTML where it gets too much: more than `max` elements are open, or too much work. Else -1. */
export function tooMuchAt(html: string, max = MAX_NESTED): number {
  if (html.length < Math.min(SMALL, max * 3)) return -1; // (the shortest tag is "<b>")
  const open: string[] = [];
  const count = new Map<string, number>();
  let levels = 0;
  /** The width of each open level, and of all together. */
  const widths: number[] = [];
  let width = 0;
  let work = 0;
  const pop = () => {
    const name = open.pop()!;
    count.set(name, count.get(name)! - 1);
    if (LEVELS.has(name)) {
      levels--;
      width -= widths.pop()!;
    }
    return name;
  };
  /** The next line break: looked for again only when the text is past it. */
  let nextBreak = -1;
  const findBreak = (from: number) => {
    BREAK.lastIndex = from;
    nextBreak = BREAK.exec(html)?.index ?? Infinity;
  };
  /** The text up to the next tag. (The last tag is in it: <pre> also writes the line breaks of an address.) */
  const text = (from: number, to: number) => {
    if (levels === 0) return;
    work += ((to - from) * levels) / 8;
    if (!count.get('pre')) return;
    if (nextBreak < from) findBreak(from);
    for (; nextBreak < to; findBreak(nextBreak + 1)) work += levels * width;
  };
  /** The place after the next `mark`, or the end of the text. */
  const after = (mark: string, from: number) => {
    const i = html.indexOf(mark, from);
    return i < 0 ? html.length : i + mark.length;
  };
  let last = 0;
  for (let at = html.indexOf('<'); at >= 0; at = html.indexOf('<', at)) {
    text(last, at);
    if (work > MAX_WORK) return at;
    last = at;
    const c = html[at + 1];
    if (c === '!') {
      if (html.startsWith('--', at + 2)) at = after('-->', at + 2);
      else if (html.startsWith('[CDATA[', at + 2)) at = after(']]>', at + 9);
      else at = after('>', at + (html[at + 2] === '-' ? 4 : 3)); // (the parser does not look at the first character)
    } else if (c === '?') at = after('>', at + 2);
    else if (c === '/') {
      END.lastIndex = at + 2;
      const m = END.exec(html);
      const name = m?.[1]!.toLowerCase();
      if (name && count.get(name)) while (pop() !== name);
      else if (name === 'p') {
        if (open.length + 1 > max) return at; // (the parser puts an empty one there)
        work += 2 * levels * width;
      } else if (name === 'br') work += levels * width; // (it reads </br> as <br>)
      at = after('>', m ? END.lastIndex : at + 2);
    } else {
      START.lastIndex = at + 1;
      const name = START.exec(html)?.[0].toLowerCase();
      if (name === undefined) {
        at++;
        continue;
      }
      const from = at;
      const closes = CLOSES.get(name);
      if (closes) while (open.length && closes.includes(open.at(-1)!)) pop();
      if (!VOID.has(name)) {
        open.push(name);
        count.set(name, (count.get(name) ?? 0) + 1);
        if (LEVELS.has(name)) {
          levels++;
          widths.push(1);
          width++;
        }
        if (open.length > max) return from;
      }
      work += (LINES.get(name) ?? 0) * levels * width;
      ATTRIBUTE.lastIndex = START.lastIndex;
      let end = ATTRIBUTE.exec(html);
      while (end && !end[1]) end = ATTRIBUTE.exec(html);
      if (!end) return -1; // the tag never ends
      at = ATTRIBUTE.lastIndex;
      if (name === 'ol' && /\b(?:start|type)\b/i.test(html.slice(from, at))) {
        width += WIDE - widths[widths.length - 1]!;
        widths[widths.length - 1] = WIDE;
      }
      if (TEXT_ONLY.has(name) && end[1] === '>') {
        const close = new RegExp(`</${name}(?=[> \\t\\n\\f\\r])`, 'ig');
        close.lastIndex = at;
        at = close.exec(html)?.index ?? html.length; // (without an end tag all the rest is its text)
      }
    }
  }
  text(last, html.length);
  return work > MAX_WORK ? last : -1;
}
