// HTML to text for quotes, sent mail and printing: words that the reader sees apart stay apart, and nothing else
// changes (compared with 0.9.1).
import { describe, expect, it } from 'vitest';
import { convert } from 'html-to-text';
import { htmlToPlain } from '../../src/engine/smtp/mime';
import { APART_FORMATTERS, APART_SELECTORS } from '../../src/shared/wordsApart';
import { oldHtmlToPlain } from '../fixtures/oldHtmlToPlain';

const table = (rows: string) => `<table>${rows}</table>`;

/** Small seeded random generator, so a failure can be repeated. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function dice(seed: number) {
  const next = rng(seed);
  const int = (n: number) => Math.floor(next() * n);
  return { int, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]): T => list[int(list.length)]! };
}

describe('tables', () => {
  it.each([
    ['cells', table('<tr><td>store opens</td><td>nine daily</td></tr>'), 'store opens nine daily'],
    ['head cells', table('<tr><th>Name</th><th>Price</th></tr>'), 'Name Price'],
    ['rows', table('<tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr>'), 'a b\nc d'],
    ['rows with line breaks in the source', table('\n<tr>\n<td>a</td>\n<td>b</td>\n</tr>\n<tr>\n<td>c</td>\n<td>d</td>\n</tr>\n'), 'a b\nc d'],
    ['no end tags', '<table><tr><td>a<td>b<tr><td>c<td>d</table>', 'a b\nc d'],
    ['head, body, foot and title', table('<caption>Prices</caption><thead><tr><th>a</th></tr></thead><tbody><tr><td>b</td></tr></tbody><tfoot><tr><td>c</td></tr></tfoot>'), 'Prices\na\nb\nc'],
    ['empty cells', table('<tr><td></td><td>a</td><td></td><td>&nbsp;</td><td><font>&nbsp;&zwnj;</font></td><td><br></td><td><img src="x"></td><td>b</td><td>&nbsp;</td></tr>'), 'a b'],
    ['empty rows', table('<tr><td>a</td></tr><tr></tr><tr><td></td></tr><tr><td height="20">&nbsp;</td></tr><tr><td><br></td></tr><tr><td>b</td></tr>'), 'a\nb'],
    ['a table in a cell', table(`<tr><td>out</td><td>${table('<tr><td>in</td><td>side</td></tr>')}</td><td>end</td></tr>`), 'out\n\nin side\n\nend'],
    ['tables that only make space', `a${table('<tr><td height="20">&nbsp;</td></tr>').repeat(3)}b${table('<tr><td></td></tr>')}${table('<tr><td>c</td></tr>')}`, 'a\n\nb\n\nc'],
    ['a line break at the end of a row', table('<tr><td>a<br></td></tr><tr><td>b</td></tr>'), 'a\nb'],
    ['a link in a cell', table('<tr><td><a href="https://x.test/">a</a></td><td>b</td></tr>'), 'a [https://x.test/] b'],
    ['parts of words', table('<tr><td><b>W</b>ord</td><td>H<sub>2</sub>O</td></tr>'), 'Word H2O'],
    ['rows without a table', 'x<tr><td>a</td><td>b</td></tr>y', 'x\na b\ny'],
    ['in a list', `<ul><li>${table('<tr><td>a</td><td>b</td></tr><tr><td>c</td></tr>')}</li></ul>`, ' * a b\n   c'],
    ['in text with fixed spaces', `<pre>${table('<tr><td>a</td><td></td><td></td><td>b</td></tr><tr><td>c</td></tr>')}</pre>`, 'a b\nc'],
    ['the same with line breaks', `<pre>${table('<tr><td>a</td><td>b</td></tr>\n<tr><td>c</td></tr>')}</pre>`, 'a b\nc'],
  ])('%s', (_name, html, text) => {
    expect(htmlToPlain(html)).toBe(text);
  });

  it('text around a table keeps its empty lines, also after rows that only make space', () => {
    const spacer = '<tr><td height="20">&nbsp;</td></tr>';
    expect(htmlToPlain(`Hi${table('<tr><td>a</td></tr>')}bye`)).toBe('Hi\n\na\n\nbye');
    expect(htmlToPlain(`Hi${table(`${spacer}<tr><td>a</td></tr>${spacer}`)}bye`)).toBe('Hi\n\na\n\nbye');
  });

  it('a newsletter made of nested tables', () => {
    const gap = '<tr><td style="font-size:1px;line-height:1px" height="24">&nbsp;</td></tr>';
    const side = '<td width="20">&nbsp;</td>';
    const box = (inner: string) => `<table width="600"><tbody>${gap}<tr>${side}<td>${inner}</td>${side}</tr>${gap}</tbody></table>`;
    const item = (name: string, price: string) => `<tr><td><img src="https://x.test/a.png"></td><td><b>${name}</b></td>${side}<td align="right">${price}</td></tr>`;
    expect(htmlToPlain(`<body><center>${box(box(`<h1>Offers</h1>${table(item('Red shoes', '20 EUR') + gap + item('Blue hat', '9 EUR'))}`))}</center></body>`)).toBe(
      'Offers\n\nRed shoes 20 EUR\nBlue hat 9 EUR',
    );
  });

  it('random grids: one line for each row with text, one space between cells', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const { int, chance, pick } = dice(seed);
      const lines: string[] = [];
      let html = '';
      let n = 0;
      const gap = () => (chance(0.3) ? pick(['\n', '  ', '\n\t']) : '');
      for (let r = 1 + int(5); r > 0; r--) {
        const words: string[] = [];
        html += `${gap()}<tr>${gap()}`;
        for (let c = int(5); c > 0; c--) {
          const full = chance(0.6);
          if (full) words.push(`w${++n}`);
          html += `<td>${gap()}${full ? words.at(-1) : pick(['', '&nbsp;', '<span>&nbsp;</span>', '<img src="a">', '<br>'])}${gap()}${chance(0.8) ? '</td>' : ''}${gap()}`;
        }
        if (words.length) lines.push(words.join(' '));
        html += chance(0.8) ? '</tr>' : '';
      }
      expect(htmlToPlain(table(html)), `${seed}: ${html}`).toBe(lines.join('\n'));
    }
  });
});

describe('other blocks', () => {
  it.each([
    ['<dl><dt>a</dt><dd>b</dd></dl>c', 'a b c'],
    ['<center>a</center><center>b</center>', 'a b'],
    ['a<address>b</address>c', 'a b c'],
    ['<fieldset><legend>a</legend>b</fieldset>c', 'a b c'],
    ['<figure>a<figcaption>b</figcaption></figure>', 'a b'],
    ['<details><summary>a</summary>b</details>', 'a b'],
    ['<li>a</li><li>b</li>', 'a b'],
    ['<menu><li>a</li><li>b</li></menu>', 'a b'],
    ['<select><option>a</option><option>b</option></select>', 'a b'],
    ['<button>a</button><button>b</button>', 'a b'],
    ['<title>a</title>b', 'a b'],
    ['<span style="color:red; display : block">a</span><b style="display:block">b</b>c', 'a b c'],
    ['a<img src="x">b', 'a b'],
    ['a<img src="x">, b', 'a, b'],
    ['a<a href="https://x.test/"><img src="x"></a>b', 'a https://x.test/ b'],
    ['<pre>a<center>b</center>c\n  d</pre>', 'a b c\n  d'],
    ['<pre>a<b><center>b</center></b>c</pre>', 'a b c'],
    ['<pre>a<div>b</div>c<b>d</b><div>e</div>\n  f<hr>g</pre>', `a\nb\ncd\ne\n  f\n\n${'-'.repeat(40)}\ng`],
  ])('%s', (html, text) => {
    expect(htmlToPlain(html)).toBe(text);
  });

  it.each([
    ['zero&#8203;width auto&#x200B;mobile long\u200b\u200bword &#8203;a&ZeroWidthSpace;b&#8203; c', 'zerowidth automobile longword ab c'],
    ['a&#8203;, b&#8203;<b>c</b>', 'a , b c'], // (as before)
    ['1&lt;&#8203;b&gt;2', '1< b>2'],
  ])('a space without a width inside a word: %s', (html, text) => {
    expect(htmlToPlain(html)).toBe(text);
  });

  it('parts of words stay together', () => {
    const html = '<b>W</b>ord <i>it</i>alic auto<wbr>mobile a<!-- c -->b <span style="display:inline">c</span>d <b>Hello</b>, you';
    expect(htmlToPlain(html)).toBe('Word italic automobile ab cd Hello, you');
    expect(htmlToPlain(html)).toBe(oldHtmlToPlain(html));
  });
});

const INLINE = ['b', 'i', 'u', 'em', 'strong', 'span', 'font', 'small', 'sup', 'code'];
const KNOWN = ['div', 'p', 'h1', 'h2', 'h3', 'blockquote', 'ul><li', 'ol><li', 'section', 'article', 'header', 'form', 'pre'];
const NEW = ['center', 'dl', 'dt', 'dd', 'address', 'fieldset', 'legend', 'figure', 'figcaption', 'details', 'summary', 'button', 'li', 'menu'];
const LINK = '<a href="https://x.test/">link</a>';
const close = (tag: string) => tag.split('><').reverse().map((t) => `</${t.split(' ')[0]}>`).join('');

it('printing without the reading view uses the same rules, with its own settings', () => {
  const text = convert('<h1>Big</h1><table><tr><th>store opens</th><th>nine daily</th></tr><tr><td>a<img src="x" alt="y"></td></tr></table>', {
    wordwrap: false,
    formatters: APART_FORMATTERS,
    selectors: APART_SELECTORS,
  });
  expect(text).toBe('BIG\n\nstore opens nine daily\na');
});

describe('words in random mail', () => {
  it('the same words in the same order, none joined and none split', () => {
    let cells = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const { int, chance, pick } = dice(seed);
      const want: string[] = [];
      /** A word, sometimes with tags inside it. */
      const word = () => {
        const w = `w${want.length + 1}q`.padEnd(3 + int(6), 'xyz');
        want.push(w);
        if (chance(0.5)) return w;
        const [a, b] = [int(w.length), 1 + int(w.length)].sort((x, y) => x - y) as [number, number];
        const tag = pick(INLINE);
        return `${w.slice(0, a)}<${tag}>${w.slice(a, b)}${pick(['', '', '<wbr>', '<!-- x -->', '<b></b>'])}</${tag}>${w.slice(b)}`;
      };
      const text = () => Array.from({ length: 1 + int(3) }, word).join(pick([' ', '<br>', '\n', ' <br> ', '<hr>', '<img src="a">', ' &nbsp; ']));
      /** Blocks and cells with nothing between them. */
      const part = (depth: number): string => {
        if (depth <= 0 || chance(0.2)) return chance(0.15) ? pick(['', '&nbsp;', '<br>']) : `<div>${text()}</div>`;
        const inner = () => (chance(0.5) ? text() : Array.from({ length: 1 + int(3) }, () => part(depth - 1)).join(''));
        const what = int(10);
        if (what < 5) {
          let t = '<table>';
          for (let r = 1 + int(3); r > 0; r--) {
            t += '<tr>';
            for (let c = 1 + int(3); c > 0; c--, cells++) t += `<td>${chance(0.2) ? '' : inner()}</td>`;
            t += '</tr>';
          }
          return `${t}</table>`;
        }
        const tag = what < 7 ? pick(KNOWN) : what < 9 ? pick(NEW) : 'span style="display:block"';
        return `<${tag}>${inner()}${close(tag)}`;
      };
      const html = Array.from({ length: 1 + int(4) }, () => part(1 + int(4))).join('');
      const out = htmlToPlain(html);
      const got = out.split(/[\s\u00a0]+/).filter((w) => w && !/^(?:[*>]+|\d+\.|-{40})$/.test(w));
      expect(got, `${seed}: ${html}\n${out}`).toEqual(want);
    }
    expect(cells).toBeGreaterThan(4_000);
  });
});

describe('compared with 0.9.1', () => {
  /** Tags in any order, also without an end. */
  const soup = (seed: number, tags: string[], texts: string[]): string => {
    const { int, chance, pick } = dice(seed);
    const open: string[] = [];
    let html = '';
    for (let i = 3 + int(25); i > 0; i--) {
      const what = int(10);
      if (what < 4) {
        open.push(pick(tags));
        html += `<${open.at(-1)}>`;
      } else if (what < 7) html += pick(texts);
      else if (open.length && chance(0.9)) html += close(open.pop()!);
      else html += close(pick(tags));
    }
    return html;
  };

  it('mail without tables, pictures and the blocks that were glued is exactly the same', () => {
    const texts = ['word', 'word ', ' word', ' ', '\n', '&nbsp;', ', ', 'a &amp; b', ' &#8203; ', '\u200b,', '<br>', '<hr>', '<wbr>', '<!-- x -->', '<style>a{}</style>', LINK];
    for (let seed = 1; seed <= 2500; seed++) {
      const html = soup(seed, [...INLINE, ...KNOWN.filter((t) => t !== 'pre'), 'span style="color:red"', 'a name="x"'], texts);
      expect(htmlToPlain(html), `${seed}: ${html}`).toBe(oldHtmlToPlain(html));
    }
  });

  it('the same in text with fixed spaces, where no text touches the block before it', () => {
    const texts = [' word', '\n  two words\n', '  ', '\n', ' a, b '];
    for (let seed = 1; seed <= 1500; seed++) {
      const html = `<pre>${soup(seed, [...INLINE, ...KNOWN], texts)}`;
      expect(htmlToPlain(html), `${seed}: ${html}`).toBe(oldHtmlToPlain(html));
    }
  });

  it('the other blocks and pictures only add a space, and only where there was none', () => {
    const tags = [...INLINE, ...KNOWN.filter((t) => t !== 'pre'), ...NEW, 'span style="display:block"'];
    let added = 0;
    for (let seed = 1; seed <= 2500; seed++) {
      const apart = soup(seed, tags, [' word ', ' a, b ', '<br>', ' <img src="a"> ', ` ${LINK} `]);
      expect(htmlToPlain(apart), `${seed}: ${apart}`).toBe(oldHtmlToPlain(apart));
      const html = soup(seed, tags, ['word', 'word ', ' ', '<br>', '<img src="a">', '&nbsp;']);
      const [now, old] = [htmlToPlain(html), oldHtmlToPlain(html)];
      if (now !== old) added++;
      // Take out the spaces that are only in the new text: then it is the old text.
      let at = 0;
      for (const c of now) if (c === old[at]) at++;
      else expect(c, `${seed}: ${html}\n${now}\n${old}`).toBe(' ');
      expect(at, `${seed}: ${html}`).toBe(old.length);
    }
    expect(added).toBeGreaterThan(300);
  });
});

describe('levels of quotes and lists', () => {
  const time = (f: () => unknown) => {
    const t = performance.now();
    f();
    return performance.now() - t;
  };
  const LINE = '<div>Some words of an answer, as people write them, and a few more here.</div>';
  const thread = (levels: number, bytes: number) =>
    `<div>${`${LINE.repeat(Math.floor(bytes / levels / LINE.length))}<p>On Monday Bob wrote:</p><ul><li>a</li><li>b</li></ul><blockquote type="cite">`.repeat(levels)}${'</blockquote>'.repeat(levels)}</div>`;

  it.each([[30, 1000], [50, 1000], [50, 50], [90, 500]])('a long thread with %i levels and %i KB reads as before', (levels, kb) => {
    const html = thread(levels, kb * 1024);
    const text = htmlToPlain(html);
    expect(text).toBe(oldHtmlToPlain(html));
    expect(text).toContain(`\n${'> '.repeat(levels - 1)}Some words`);
  });

  it.each([
    ['quotes', '<blockquote>', 400, 'x<br>'],
    ['lists', '<ul><li>', 200, 'x<br>'],
    ['numbered lists', '<ol><li>', 200, '<div>x</div>'],
    ['both, with paragraphs', '<blockquote><ul><li>', 100, '<p>x'],
    ['lines in <pre>', `${'<blockquote>'.repeat(300)}<pre>`, 1, 'x\n'],
    ['text without tags for lines', '<blockquote>', 400, '<option>x'],
  ])('many levels times many lines: %s', (_name, open, levels, piece) => {
    const size = 1024 * 1024;
    const html = `first ${open.repeat(levels)}${piece.repeat(size / piece.length)}`;
    const plain = LINE.repeat(size / LINE.length);
    htmlToPlain(plain);
    const normal = Math.max(20, time(() => htmlToPlain(plain)));
    const took = time(() => expect(htmlToPlain(html)).toMatch(/^first/));
    expect(took).toBeLessThan(15 * normal);
  }, 120_000);

  it.each([['type=i start=8888', '</xmp><tr>&#0;</ul>'], ['start=1.2345678901234567e-300', '<tr>x']])('lists with long numbers: %s', (list, piece) => {
    const html = `${`<ol ${list}><li>`.repeat(90)}${piece.repeat((200 * 1024) / piece.length)}`;
    expect(time(() => htmlToPlain(html))).toBeLessThan(500);
  });

  it('a numbered list that the library can not count', () => {
    expect(htmlToPlain('<p>a</p><ol type="i" start="10000"><li>b</li></ol>')).toMatch(/^a\s+b$/);
  });
});

describe('big and hostile mail', () => {
  const fill = (piece: string, size = 1024 * 1024) => piece.repeat(Math.ceil(size / piece.length));
  const nested = (start: string, inner: string) => fill(start.repeat(990) + inner + '</td></tr></table>'.repeat(990));
  const time = (f: () => void) => {
    const t = performance.now();
    f();
    return performance.now() - t;
  };

  it.each([
    // (Mail with more than 1000 open elements is not kept as HTML: see parseSource.ts. Deeper than this the time goes
    // to the HTML parser of the library, as in 0.9.1.)
    ['nested tables', nested('<table><tr><td>', 'x')],
    ['nested tables with text', nested('<table><tr><td>a', '')],
    ['nested tables with nothing in them', nested('<table><tr><td>', '')],
    ['nested empty cells', nested('<table><tr><td>&nbsp;</td><td>', '&nbsp;')],
    ['one table with very many levels', '<table><tr><td>'.repeat(10_000) + 'x' + '</td></tr></table>'.repeat(10_000)],
    ['rows', fill('<tr><td>a</td></tr>')],
    ['rows in text with fixed spaces', `<pre><table>${fill('<tr><td>a</td><td>b</td></tr>')}`],
    ['cells', fill('<td>')],
    ['cells with many parts', fill(`<td>${'<b></b>'.repeat(40)}</td>`)],
    ['blocks', fill('<center>a</center>')],
    ['cells in items of a list, nested by the parser', fill('<li><td>')],
    ['the same with text', fill('<p><li>word ')],
    ['spaces without a width', fill('a&#8203;')],
    ['one long row of them', `a${fill('&#8203;')}`],
    ['nested blocks', fill('<center>'.repeat(990) + 'a' + '</center>'.repeat(990))],
    ['pictures', fill('<img>')],
    ['a long style', `<span style="${fill('; ')}">x</span>`],
    ['a style of spaces', `<span style="${fill(' ')}">x</span>`],
  ])('%s: no overflow, and not much slower than a plain mail of that size', (_name, html) => {
    const plain = fill('<div>Some words of an answer, as people write them, and a few more here.</div>');
    htmlToPlain(plain);
    const normal = Math.max(20, time(() => htmlToPlain(plain)));
    expect(time(() => htmlToPlain(html))).toBeLessThan(20 * normal);
  });

  it('text below the depth limit is cut, as before', () => {
    const deep = (n: number) => `top${'<table><tr><td>'.repeat(n)}deep${'</td></tr></table>'.repeat(n)}`;
    expect(htmlToPlain(deep(160))).toMatch(/^top\s+deep$/);
    expect(htmlToPlain(deep(1000))).toMatch(/^top\s+\.\.\.$/);
    expect(htmlToPlain(deep(5000))).toMatch(/^top\s+deep$/); // (not given to the parser: the simple text has all words)
    for (const n of [160, 165, 166, 167, 170]) expect(htmlToPlain(deep(n)).includes('deep'), `${n}`).toBe(oldHtmlToPlain(deep(n)).includes('deep'));
  });
});
