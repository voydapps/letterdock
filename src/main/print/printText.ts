// The text that is printed when the window gave no cleaned HTML: the text part, else made from the HTML.
import { convert } from 'html-to-text';
import { tooMuchAt } from '../../shared/nesting';
import { APART_FORMATTERS, APART_SELECTORS, joinNoWidth } from '../../shared/wordsApart';

/** (This runs in the main process: 2 MB take about a quarter of a second.) */
const MAX_HTML_CHARS = 2 * 1024 * 1024;

/** A tag that the library may not know: it fails on "<constructor>". */
const UNUSUAL_TAG = /<(?!\/?(?:a|b|i|u|s|em|strong|small|big|font|span|br|hr|img|p|div|center|h[1-6]|ul|li|table|caption|thead|tbody|tfoot|tr|td|th|pre|blockquote|style|script)[\s>/])\/?[a-z][^>]*(?:>|$)/gi;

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
    // (It can not count a list from 10000 in Roman numbers, for example.) Again with only the simplest tags.
    return convertHtml(html.replace(/<(\/?)ol(?=[\s>/])/gi, '<$1ul').replace(UNUSUAL_TAG, ' '), cut);
  }
}
