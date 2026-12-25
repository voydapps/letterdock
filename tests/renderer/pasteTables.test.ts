// @vitest-environment jsdom
// Pasting a table into the editor: what reaches it (the HTML given to insertHTML), and how that reads.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RichEditor } from '../../src/renderer/src/features/compose/RichEditor';
import { htmlToPlainText } from '../../src/renderer/src/lib/composeRescue';
import { tablesToLines } from '../../src/renderer/src/lib/pasteTables';
import { slowOnes } from '../fixtures/unfinished';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let calls: [string, string][] = [];
document.execCommand = ((cmd: string, _ui?: boolean, value?: string) => {
  if (/^insert/.test(cmd)) calls.push([cmd, value ?? '']);
  return true;
}) as typeof document.execCommand; // (jsdom has none)

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  calls = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const none = () => undefined;
  act(() => root.render(createElement(RichEditor, { initialHtml: '', label: 'Message', onChange: none, onFiles: none, onToolbarState: none })));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function paste(html: string, text = ''): [string, string] {
  const e = new Event('paste', { bubbles: true, cancelable: true });
  Object.assign(e, { clipboardData: { files: [], getData: (t: string) => (t === 'text/html' ? html : text) } });
  act(() => void host.querySelector('[contenteditable]')!.dispatchEvent(e));
  expect(e.defaultPrevented).toBe(true);
  expect(calls).toHaveLength(1);
  return calls[0]!;
}

const EXCEL = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><style>td {color:black}</style></head><body link="#0563C1">
<table border=0 cellpadding=0 style='width:96pt'>
<!--StartFragment-->
 <col width=64 span=2 style='width:48pt'>
 <tr height=20>
  <td height=20 class=xl65>Item</td>
  <td align=right>Price</td>
 </tr>
 <tr height=20>
  <td>Two chairs</td>
  <td align=right x:num>40</td>
 </tr>
<!--EndFragment-->
</table></body></html>`;
const WORD = `<body><table class=MsoTableGrid><tr><td><p class=MsoNormal><b>Name</b><o:p></o:p></p></td><td>\n<p class=MsoNormal>Phone<o:p></o:p></p>\n</td></tr>
<tr><td><p class=MsoNormal>Ann</p></td><td><p class=MsoNormal>123</p></td></tr></table><p class=MsoNormal>After</p></body>`;

describe('pasting a table', () => {
  it.each([
    ['from Excel', EXCEL, '<div>Item Price</div><div>Two chairs 40</div>'],
    ['from Word: a paragraph in each cell', WORD, '<div><b>Name</b> Phone</div><div>Ann 123</div><p>After</p>'],
    ['with text around it', '<p>a</p>b<table><caption>T</caption><thead><tr><th>1</th><th>2</th></tr></thead><tbody><tr><td>3</td></tr></tbody></table>c', '<p>a</p>b<div>T</div><div>1 2</div><div>3</div>c'],
    ['empty cells and rows', '<table><tr><td>a</td><td></td><td>&nbsp;</td><td>b</td></tr><tr><td></td></tr><tr><td>c</td></tr></table>', '<div>a b</div><div>c</div>'],
    ['a table in a cell', '<table><tr><td>x<table><tr><td>a</td><td>b</td></tr></table></td><td>c</td></tr></table>', '<div>x<div>a b</div> c</div>'],
    ['cells with more than one block', '<table><tr><td><p>a</p><p>b</p></td><td><ul><li>c</li></ul></td></tr></table>', '<div><p>a</p><p>b</p> <ul><li>c</li></ul></div>'],
    ['rows without a table', '<tr><td>a</td><td>b</td></tr><tr><td>c</td></tr>', '<div>a b</div><div>c</div>'],
    ['links and bold stay', '<table><tr><td><a href="https://x.com/" onclick="x()">l</a></td><td><b style="color:red">m</b></td></tr></table>', '<div><a href="https://x.com/">l</a> <b>m</b></div>'],
  ])('%s', (_name, html, want) => {
    const [cmd, got] = paste(html);
    expect([cmd, got.trim()]).toEqual(['insertHTML', want]);
  });

  it('it reads as lines', () => {
    expect(htmlToPlainText(paste(EXCEL)[1])).toBe('Item Price\nTwo chairs 40');
  });

  it('nothing dangerous gets through the change of the tables', () => {
    const [, html] = paste('<table><tr><td><img src=x onerror=alert(1)>a<script>alert(1)</script></td><td><a href="javascript:alert(1)">b</a><svg><style><img src=x onerror=alert(1)></style></svg></td></tr></table>');
    expect(html).not.toMatch(/onerror|script|img|svg|javascript/i);
    expect(htmlToPlainText(html)).toMatch(/^a b/);
  });

  it('other HTML goes through as before; an empty table gives the plain text', () => {
    expect(paste('<div>a <b>b</b></div><ul><li>c</li></ul><time>d</time>')).toEqual(['insertHTML', '<div>a <b>b</b></div><ul><li>c</li></ul>d']);
    calls = [];
    expect(paste('<table><tr><td></td></tr></table>', 'plain')).toEqual(['insertText', 'plain']);
  });

  it.each([
    ['a style between the cells', '<table><tr><style>td{color:red}</style><td>a</td><script>var x = 1</script><td>b</td></tr></table>', '<div>a b</div>'],
    ['the same between the rows', '<table><style>x{}</style><tbody><style>y{}</style><tr><td>a</td></tr><script>z()</script></tbody><template><tr><td>t</td></tr></template></table>', '<div>a</div>'],
    ['the same in the caption', '<table><caption><style>c{}</style>T<noscript>n</noscript></caption><colgroup><col><template>t</template></colgroup><tr><td>a</td></tr></table>', '<div>T</div><div>a</div>'],
    ['a cell with nothing but a style', '<table><tr><td>a</td><td><style>x{}</style></td><td>b</td></tr></table>', '<div>a b</div>'],
    ['comments and Office tags', '<table><!-- c --><tr><!--[if gte mso 9]><xml>m</xml><![endif]--><td>a<o:p></o:p></td><td><!-- d --><p>b<o:p>&nbsp;</o:p></p></td></tr></table>', '<div>a b&nbsp;</div>'],
    ['text around rows without a table', 'before<tr><td>a</td><td>b</td></tr>after', 'before<div>a b</div>after'],
    ['text between rows without a table', '<p>x</p><tr><td>a<td>b</tr><b>y</b><tr><td>c</td></tr>z', '<p>x</p><div>a b</div><b>y</b><div>c</div>z'],
  ])('only the cells: %s', (_name, html, want) => {
    expect(paste(html)).toEqual(['insertHTML', want]);
  });

  it('a table with 130,000 rows, a row with 130,000 cells, and a cell with 130,000 parts', () => {
    const n = 130_000;
    expect(tablesToLines(`<table>${'<tr><td>a<td>b'.repeat(n)}</table>`)).toBe('<div>a b</div>'.repeat(n));
    expect(tablesToLines(`<table><tr>${'<td>a'.repeat(n)}</table>`)).toBe(`<div>${'a '.repeat(n).trim()}</div>`);
    expect(tablesToLines(`<table><tr><td><p>${'<b>a</b>'.repeat(n)}</table>`)).toBe(`<div>${'<b>a</b>'.repeat(n)}</div>`);
    expect(tablesToLines(`<table><caption>${'a<br>'.repeat(n)}</caption><tr><td>b</table>`)).toBe(`<div>${'a<br>'.repeat(n)}</div><div>b</div>`);
  }, 120_000);

  it.each([256 * 1024, 1024 * 1024])('%i characters of things that never end: our look at the text is about as quick as for a plain paste', (chars) => {
    // (Without the parser: the one of jsdom needs many seconds for a deep tree.)
    const empty = new DOMParser().parseFromString('', 'text/html');
    const spy = vi.spyOn(DOMParser.prototype, 'parseFromString').mockReturnValue(empty);
    try {
      expect(slowOnes(tablesToLines, '<tr><td>', chars)).toEqual([]);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  }, 120_000);

  it('a cell whose tag never ends takes the rest of the text with it, as in a browser', () => {
    expect(tablesToLines('<tr><td>a</td><td class="x')).toBe('<div>a</div>');
  });

  it('when something goes wrong, or the HTML is far too big, the plain text is pasted', () => {
    const spy = vi.spyOn(DOMParser.prototype, 'parseFromString').mockImplementation(() => {
      throw new RangeError('too much');
    });
    expect(paste('<table><tr><td>a</td></tr></table>', 'plain')).toEqual(['insertText', 'plain']);
    spy.mockRestore();
    calls = [];
    expect(paste(`<table><tr><td>${'a '.repeat(6_000_000)}</td></tr></table>`, 'plain')).toEqual(['insertText', 'plain']);
  });
});
