// HTML to text for quotes as it was in 0.9.1, to compare the new one with (tests/unit/wordsApart.test.ts).
import { convert } from 'html-to-text';

export function oldHtmlToPlain(html: string): string {
  return convert(html, {
    wordwrap: false,
    limits: { maxDepth: 500 },
    selectors: [
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true, ignoreHref: false } },
      { selector: 'img', format: 'skip' },
      ...(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const).map((selector) => ({ selector, options: { uppercase: false } })),
      { selector: 'table', options: { uppercaseHeaderCells: false } },
      { selector: 'style', format: 'skip' },
      { selector: 'script', format: 'skip' },
    ],
  });
}
