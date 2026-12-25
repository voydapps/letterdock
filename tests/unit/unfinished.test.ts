// Mail made of things that never end: no path may search the rest of the mail again for each of them.
import { describe, expect, it } from 'vitest';
import { ftsText } from '../../src/engine/messages/bodyUtils';
import { htmlToPlain, quotableText } from '../../src/engine/smtp/mime';
import { printText } from '../../src/main/print/printText';
import { slowOnes } from '../fixtures/unfinished';

const KB = 1024;

describe.each([256 * KB, 1024 * KB])('%i characters of things that never end', (chars) => {
  it.each([
    ['quote', (html: string) => quotableText({ text: null, html }, { shownOnly: true })],
    ['text of sent mail', htmlToPlain],
    ['search index', (html: string) => ftsText(html, html)],
    ['print', (html: string) => printText({ text: null, html })],
  ])('%s: about as quick as a plain mail', (_name, f) => {
    for (const start of ['', '<blockquote><pre>']) expect(slowOnes(f, start, chars)).toEqual([]);
  }, 120_000);
});
