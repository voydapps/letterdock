// How deep the HTML parser of html-to-text (htmlparser2) really nests a mail. It closes an open element only when that is
// the innermost one, so "<li><td><li><td>..." goes two levels deeper each time, where a browser shows a flat list. With
// many thousands of levels it needs 10 seconds for 1 MB, and the engine does nothing else in that time. So such mail is
// not given to it. One pass over the text, in the steps of the parser (tests/unit/nesting.test.ts compares them).

/** Far above every real mail, also one that never closes its cells; the parser needs well under a second for it. */
export const MAX_NESTED = 4000;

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

const W = '[ \\t\\n\\f\\r]';
const START = new RegExp(`[a-z][^/> \\t\\n\\f\\r]*`, 'iy');
const END = new RegExp(`${W}*([a-z][^> \\t\\n\\f\\r]*)`, 'iy');
/** One attribute, or the end of the tag (1: with a slash before it). A value in quotes can hold a ">". */
const ATTRIBUTE = new RegExp(`(?:${W}|/(?!>))*(?:(/?>)|[^/> \\t\\n\\f\\r][^=/> \\t\\n\\f\\r]*(?:${W}*=${W}*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^>"' \\t\\n\\f\\r][^> \\t\\n\\f\\r]*)?)?)`, 'y');

/** The place in the HTML where more than `max` elements are open at the same time, or -1. */
export function nestedDeeperAt(html: string, max = MAX_NESTED): number {
  if (html.length < max * 3) return -1; // (the shortest tag is "<b>")
  const open: string[] = [];
  const count = new Map<string, number>();
  const pop = () => {
    const name = open.pop()!;
    count.set(name, count.get(name)! - 1);
    return name;
  };
  /** The place after the next `mark`, or the end of the text. */
  const after = (mark: string, from: number) => {
    const i = html.indexOf(mark, from);
    return i < 0 ? html.length : i + mark.length;
  };
  for (let at = html.indexOf('<'); at >= 0; at = html.indexOf('<', at)) {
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
      else if (name === 'p' && open.length + 1 > max) return at; // (the parser puts an empty one there)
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
        if (open.length > max) return from;
      }
      ATTRIBUTE.lastIndex = START.lastIndex;
      let end = ATTRIBUTE.exec(html);
      while (end && !end[1]) end = ATTRIBUTE.exec(html);
      if (!end) return -1; // the tag never ends
      at = ATTRIBUTE.lastIndex;
      if (TEXT_ONLY.has(name) && end[1] === '>') {
        const close = new RegExp(`</${name}(?=[> \\t\\n\\f\\r])`, 'ig');
        close.lastIndex = at;
        const m = close.exec(html);
        if (!m) return -1;
        at = m.index;
      }
    }
  }
  return -1;
}
