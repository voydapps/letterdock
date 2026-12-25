// @vitest-environment jsdom
// The text of the editor (for "Copy text" after a crash, and for the attachment reminder): words that are apart on
// the screen do not stick together.
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { RichEditor, type RichEditorHandle } from '../../src/renderer/src/features/compose/RichEditor';
import { mentionsAttachment } from '../../src/renderer/src/lib/compose';
import { htmlToPlainText, readableText } from '../../src/renderer/src/lib/composeRescue';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
document.execCommand = (() => true) as typeof document.execCommand; // (jsdom has none)

describe('text of the editor', () => {
  it.each([
    ['cells', '<table><tr><td>store opens</td><td>nine daily</td></tr><tr><td>a</td><td></td><td>(b)</td></tr></table>', 'store opens nine daily\na (b)'],
    ['cells with line breaks in the source', '<table>\n<tr>\n<td>a</td>\n<td>b</td>\n</tr>\n<tr>\n<td>c</td>\n</tr>\n</table>', 'a b\nc'],
    ['an empty cell', '<table><tr><td>a</td><td>&nbsp;</td><td>b</td></tr></table>', 'a b'],
    ['other blocks', '<center>a</center><center>b</center><dl><dt>c</dt><dd>d</dd></dl><span style="display:block">e</span>f', 'a\nb\nc\nd\ne\nf'],
    ['a picture', 'a<img src="x">b<img src="x">, c', 'a b, c'],
    ['parts of words', '<b>W</b>ord auto<wbr>mobile H<sub>2</sub>O', 'Word automobile H2O'],
    ['as before', '<div>First line</div><div>Second<br>line</div><ul><li>a</li><li>b</li></ul><p>c</p>', 'First line\nSecond\nline\na\nb\nc'],
  ])('%s', (_name, html, text) => {
    expect(htmlToPlainText(html)).toBe(text);
  });

  it('text in very many elements', () => {
    const host = document.createElement('div');
    let at: Element = host;
    for (let i = 0; i < 8000; i++) at = at.appendChild(document.createElement(i % 2 ? 'div' : 'span'));
    at.textContent = 'deep';
    host.append('after');
    expect(readableText(host)).toBe('deep\nafter');
  });

  it('the reminder sees "attached" at the start of a new line', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const ref = createRef<RichEditorHandle>();
    const none = () => undefined;
    const initialHtml = 'Hi Bob<div>attached is the plan</div><blockquote class="letterdock-quote">see the attachment</blockquote>';
    act(() => root.render(createElement(RichEditor, { ref, initialHtml, label: 'Message', onChange: none, onFiles: none, onToolbarState: none })));
    expect(ref.current!.getOwnText()).toBe('Hi Bob\nattached is the plan');
    expect(mentionsAttachment(ref.current!.getOwnText())).toBe(true);
    act(() => root.unmount());
  });
});
