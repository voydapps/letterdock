// The text that is printed when the window gave no cleaned HTML: the text part, else made from the HTML.
import { convert } from 'html-to-text';
import { tooMuchAt } from '../../shared/nesting';
import { APART_FORMATTERS, APART_SELECTORS, joinNoWidth } from '../../shared/wordsApart';

/** (This runs in the main process: 2 MB of usual mail take about 0.2 seconds, of the slowest kind a little over 1.) */
const MAX_HTML_CHARS = 2 * 1024 * 1024;

/** Tags that the library surely knows: it fails on "<constructor>". */
const SIMPLE = new Set('a b i u s em strong small big font span br hr img p div center h1 h2 h3 h4 h5 h6 ul ol li table caption thead tbody tfoot tr td th pre blockquote'.split(' '));
/** A comment, a style sheet or script (1), or a tag (2). What never ends goes to the end of the text, so this is quick. */
const PIECE = /<!(?=--)[^]*?(?:-->|$)|<(style|script)(?=[\s>/])[^]*?(?:<\/\1[^>]*(?:>|$)|$)|<\/?([a-z][^\s>/]*)(?:[^>=]+|=\s*(?:"[^"]*"|'[^']*')?)*(?:>|$)/gi;

/** Only the simplest tags, and no numbers of lists: it can not count from 10000 in Roman numbers. */
function simplify(html: string): string {
  return html.replace(PIECE, (all: string, _block: string | undefined, tag: string | undefined) => {
    const name = tag?.toLowerCase();
    if (!name) return '';
    if (!SIMPLE.has(name)) return ' ';
    return name === 'ol' ? all.replace(/ol/i, 'ul') : all;
  });
}

function convertHtml(html: string, cut: boolean): string {
  // The converter would need many seconds for some hostile mail: it gets only the part before that.
  const deep = tooMuchAt(html);
  const text = convert(joinNoWidth(deep < 0 ? html : html.slice(0, deep)), {
    wordwrap: false,
    limits: { maxDepth: 500 }, // as in engine/smtp/mime.ts: no stack overflow on hostile mail
    formatters: APART_FORMATTERS,
    selectors: APART_SELECTORS,
  });
  return deep < 0 && !cut ? text : `${text}\n\n[The rest of this message can not be printed.]`;
}

export function printText(body: { text: string | null; html: string | null }): string {
  if (body.text !== null || !body.html) return body.text ?? '';
  const html = body.html.slice(0, MAX_HTML_CHARS);
  const cut = html.length < body.html.length;
  try {
    return convertHtml(html, cut);
  } catch {
    return convertHtml(simplify(html), cut);
  }
}
