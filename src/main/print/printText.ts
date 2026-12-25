// The text that is printed when the window gave no cleaned HTML: the text part, else made from the HTML.
import { convert } from 'html-to-text';
import { nestedDeeperAt } from '../../shared/nesting';
import { APART_FORMATTERS, APART_SELECTORS, joinNoWidth } from '../../shared/wordsApart';

export function printText(body: { text: string | null; html: string | null }): string {
  if (body.text !== null || !body.html) return body.text ?? '';
  // The converter needs many seconds for mail with endless nesting: it gets only the part before that.
  const deep = nestedDeeperAt(body.html);
  const text = convert(joinNoWidth(deep < 0 ? body.html : body.html.slice(0, deep)), {
    wordwrap: false,
    limits: { maxDepth: 500 }, // as in engine/smtp/mime.ts: no stack overflow on hostile mail
    formatters: APART_FORMATTERS,
    selectors: APART_SELECTORS,
  });
  return deep < 0 ? text : `${text}\n\n[The rest of this message can not be printed.]`;
}
