// The words of HTML mail in the search index and in previews: a word that is joined with the next one, or cut in two
// by a tag, can not be found.
import { describe, expect, it } from 'vitest';
import { ftsText, keepWords, makeSnippet, stripHtml } from '../../src/engine/messages/bodyUtils';
import { htmlToLines } from '../../src/engine/messages/fallbackBody';
import { stripHtml as oldStripHtml } from '../fixtures/legacyBodyUtils';

/** Small seeded random generator, so a failure can be repeated. */
function dice(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]): T => list[int(list.length)]! };
}

describe('words of HTML in the index and in previews', () => {
  it.each([
    ['cells', '<table><tr><td>store opens</td><td>nine daily</td></tr><tr><th>a</th></tr></table>', 'store opens nine daily a'],
    ['blocks', 'a<div>b</div>c<br>d<li>e</li>f<center>g</center>h<dt>i</dt>j<hr>k<img src="x">l<option>m', 'a b c d e f g h i j k l m'],
    ['a part of a word', '<b>W</b>ord auto<wbr>mobile H<sub>2</sub>O w<font color="red">o</font>rd <b><i>W</i></b>ord', 'Word automobile H2O word Word'],
    ['signs after a word', '<b>Hello</b>, you: <i>20</i>%', 'Hello, you: 20%'],
    ['a note', 'price<sup>1</sup> Brand<sup>TM</sup>', 'price 1 Brand TM'],
    ['links in a row', '<a href="x">Shop</a><a href="y">Sale</a>', 'Shop Sale'],
    ['two elements in a row', '<span>Home</span><span>About</span><b>us</b><b>all</b>', 'Home About us all'],
    ['a class or a style that can set it apart', '<span class="t">a</span>b<b style="display:block">c</b>d<span style="padding-left:9px">e</span>f', 'a b c d e f'],
    ['end tags in the wrong order', '<b class="x">a<i>b</b>c</i>d', 'ab cd'],
    ['a letter tag next to a cell', '<td><b>a</b></td><td><b>b</b></td>', 'a b'],
    ['tags that only begin like one', 'a<body2>b<section>c<strongly>d<b-c>e<big-x>f', 'a b c d e f'],
    ['cut off', 'a<b>b</b', 'ab'],
  ])('%s', (_name, html, text) => {
    expect(stripHtml(html)).toBe(text);
    expect(makeSnippet(null, html)).toBe(text);
    expect(ftsText(null, html)).toBe(text);
    expect(htmlToLines(html).split(/\s+/).join(' ')).toBe(text);
  });

  it('words that are only in the HTML are found too, each once, and nothing else is added', () => {
    const plain = 'Our Caf\u00e9 opens at nine every day, except on Sunday. See you there! https://shop.example.com/a/b/c?d=1';
    expect(ftsText(plain, '<p>our CAFE opens, every day</p>')).toBe(plain);
    expect(ftsText(plain, '<td>Terrace</td><td>terrace caf\u00e9</td><td>Garden</td>')).toBe(`${plain}\nTerrace Garden`);
    expect(ftsText('store opensnine daily, and more than that', '<td>store opens</td><td>nine daily</td>')).toBe('store opensnine daily, and more than that\nopens nine');
    // A word is added when it is only behind the end of what is indexed of the text; the added words have a limit.
    const long = 'word '.repeat(30_000);
    expect(ftsText(long, '<p>word other</p>')).toBe(`${long.slice(0, 100 * 1024)}\nother`);
    const many = Array.from({ length: 5000 }, (_, i) => `only${i}`).join(' ');
    const got = ftsText('x'.repeat(60_000), `<p>${many}</p>`).slice(60_001);
    expect(got.length).toBeGreaterThan(8000);
    expect(got.length).toBeLessThanOrEqual(8 * 1024);
    expect(many.startsWith(`${got} `)).toBe(true); // whole words
  });

  it('one word that is longer than all added words may be does not stop the others', () => {
    const text = `Some text ${'and more of it '.repeat(1000)}`;
    expect(ftsText(text, `<p>${'q'.repeat(9000)} Terrace</p>`)).toBe(`${text}\nTerrace`);
  });

  it('a letter with a long row of mixed accents does not hold up the engine', () => {
    for (const row of ['\u0301\u0316', '\u0316\u0301\u0323']) {
      const marks = `a${row.repeat(100_000 / row.length)}`;
      const plain = 'word '.repeat(marks.length / 5);
      const time = (f: () => unknown) => {
        const t = performance.now();
        f();
        return performance.now() - t;
      };
      time(() => ftsText(plain, `<p>${plain.slice(5)}</p>`)); // (warm)
      const normal = time(() => ftsText(plain, `<p>${plain.slice(5)}</p>`));
      expect(time(() => ftsText(`${marks} and some more`, `<p>${marks}</p>`))).toBeLessThan(200 + 10 * normal);
      expect(time(() => ftsText(`${plain} and some more`, `<p>${marks}</p>`))).toBeLessThan(200 + 10 * normal);
    }
  });

  it('a break without a width inside a word of the text part', () => {
    expect(ftsText('zero\u200bwidth news\u00adletter auto&#8203;mobile', null)).toBe('zerowidth newsletter automobile');
    const thai = '\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35\u200b\u0e04\u0e23\u0e31\u0e1a'; // there it stands between two words
    expect(ftsText(thai, null)).toBe(thai);
  });

  it('random mail: the same words, none joined and none split', () => {
    const LETTER = ['b', 'i', 'u', 'em', 'strong', 'span', 'font color="red"', 'sub', 'small'];
    const APART = ['td', 'th', 'tr', 'li', 'div', 'p', 'h1', 'center', 'dt', 'dd', 'a href="x"', 'span class="a"', 'b style="display:block"', 'address', 'caption', 'option', 'pre'];
    const end = (tag: string) => `</${tag.split(' ')[0]}>`;
    for (let seed = 1; seed <= 3000; seed++) {
      const { int, chance, pick } = dice(seed);
      const want: string[] = [];
      const word = () => {
        const w = `w${want.length + 1}q`.padEnd(3 + int(6), 'xyz');
        want.push(w);
        if (chance(0.5)) return w;
        const [a, b] = [int(w.length), 1 + int(w.length)].sort((x, y) => x - y) as [number, number];
        const [t, u] = [pick(LETTER), pick(LETTER)];
        const both = chance(0.3);
        return `${w.slice(0, a)}<${t}>${both ? `<${u}>` : ''}${w.slice(a, b)}${chance(0.2) ? '<wbr>' : ''}${both ? end(u) : ''}${end(t)}${w.slice(b)}`;
      };
      const part = (depth: number): string => {
        const tag = pick(APART);
        const inner = depth > 0 && chance(0.6) ? Array.from({ length: 1 + int(3) }, () => part(depth - 1)).join('') : Array.from({ length: 1 + int(3) }, word).join(pick([' ', '<br>', '<img src="a">', '&nbsp;', '\n']));
        return `<${tag}>${inner}${chance(0.9) ? end(tag) : ''}`;
      };
      const html = Array.from({ length: 1 + int(4) }, () => part(int(4))).join('');
      expect(stripHtml(html).split(' '), `${seed}: ${html}`).toEqual(want);
    }
  });

  it('any tags: the same letters as before, and only a space inside a word is gone', () => {
    const TAGS = ['<b>', '</b>', '<i>', '</i>', '<span>', '<span class="a">', '</span>', '<font size=1>', '</font>', '<td>', '</td>', '<a href=x>', '</a>', '<wbr>', '<', '>', '</', '<b', '<div>', ' ', 'a', 'b ', ' c', 'word', '&lt;b&gt;', '<!-- x -->'];
    let shorter = 0;
    for (let seed = 1; seed <= 5000; seed++) {
      const { int, pick } = dice(seed);
      const html = Array.from({ length: 1 + int(20) }, () => pick(TAGS)).join('');
      const [now, old] = [stripHtml(html), oldStripHtml(html)];
      let at = 0;
      for (const c of old) if (c === now[at]) at++;
      else expect(c, `${seed}: ${html}\n${now}\n${old}`).toBe(' ');
      expect(at, `${seed}: ${html}`).toBe(now.length);
      if (now !== old) shorter++;
    }
    expect(shorter).toBeGreaterThan(300);
  });

  it.each(['<b ', '<b>', '</b>', '<span ', '<b></i>', '<b>a</b>', '<b class', '<wbr>', '<font size=1 '])('%j repeated to 1 MB is quick', (piece) => {
    const html = piece.repeat(Math.ceil((1024 * 1024) / piece.length));
    const t = performance.now();
    stripHtml(html);
    stripHtml(`<b ${html}>x`);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe('keepWords: what the repair keeps of the old index text', () => {
  it.each([
    ['art lost', 'party time', 'party time\nart\nlost'],
    ['the re is art', 'there is a party', 'there is a party\nart'],
    ['art y p art y', 'party', 'party\nart\ny'],
    ['W ord and W ord', 'Word and Word', 'Word and Word'],
    ['n e w s letter', 'Newsletter', 'Newsletter'],
    ['caf\u00e9 s', 'CAFES', 'CAFES'],
    ['one two', 'two one', 'two one'],
    ['one three', 'one two', 'one two\nthree'],
    ['ab foo cd', 'abcd foo', 'abcd foo\nab\ncd'],
  ])('%j, now %j', (old, now, want) => {
    expect(keepWords(old, now)).toBe(want);
    expect(keepWords(want, now), 'the same again').toBe(want);
  });

  it('random texts: a second time gives the same, and every word is there or is a piece of one', () => {
    const PARTS = ['a', 'b', 'ab', 'ba', 'abc', 'c'];
    for (let seed = 1; seed <= 5000; seed++) {
      const { int, pick } = dice(seed);
      const text = () => Array.from({ length: 1 + int(8) }, () => pick(PARTS) + pick(['', ' ', ' ', '\n'])).join('');
      const [old, now] = [text(), text()];
      const once = keepWords(old, now);
      expect(keepWords(once, now), `${seed}: ${JSON.stringify([old, now])}`).toBe(once);
      for (const w of old.split(/\s+/)) expect(once, `${seed}: ${JSON.stringify([old, now])}`).toContain(w);
    }
  });

  it('is quick for a full index text', () => {
    for (const w of ['a ', 'ab ', 'word ', `${'a'.repeat(99)} `]) {
      const old = w.repeat(Math.ceil((100 * 1024) / w.length));
      const other = Array.from({ length: 15_000 }, (_, i) => `x${i}`).join(' ');
      const t = performance.now();
      keepWords(old, old.replaceAll(' ', ''));
      keepWords(old, other);
      keepWords(other, old);
      expect(performance.now() - t, w).toBeLessThan(2000);
    }
  });
});
