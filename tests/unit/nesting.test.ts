// The count of open elements is the one of the real parser, for any mix of tags.
import { Parser } from 'htmlparser2';
import { describe, expect, it } from 'vitest';
import { MAX_NESTED, tooMuchAt } from '../../src/shared/nesting';

/** The most elements that the real parser has open at the same time. */
function realDepth(html: string): number {
  let depth = 0;
  let most = 0;
  const VOID = /^(?:area|base|basefont|br|col|command|embed|frame|hr|img|input|isindex|keygen|link|meta|param|source|track|wbr)$/;
  const p = new Parser({
    onopentagname: (n) => void (VOID.test(n) || (most = Math.max(most, ++depth))),
    onclosetag: (n) => void (VOID.test(n) || depth--),
  });
  p.write(html);
  p.end();
  return most;
}

const TAGS = 'li td tr th table tbody thead tfoot p div h1 ul b span a font br img input select option optgroup dd dt dl rt rp body title style textarea script xmp center hr'.split(' ');
const PIECES = [
  'x', ' ', '>', '<', '</', '"', "'", '=', '/', '<!', '<!-- <li><td>', '-->', '<!-->', '<!--->', '--!>', '<?', '<![CDATA[', ']]>', '&lt;', '< li>', '</ td>', '<li', '<td a="><b>">', "<b a='>'>",
  '<a href=x/>', '<b/>', '<p a = "', '<i a=b"c>', '<b ="x">', '<td nowrap class>', '</3>', '<\u00a0b>', '<b\u00a0c>', '<TD>', '</TD >', '</p>', '<style/>', '<title>&amp;</b></title>', '</title', '</style x>',
];

describe('tooMuchAt', () => {
  it('counts as the parser does, in 30000 random mixes', () => {
    let a = 20261225;
    const next = () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(l: readonly T[]): T => l[Math.floor(next() * l.length)]!;
    let deepest = 0;
    for (let i = 0; i < 30_000; i++) {
      let html = '';
      for (let n = 1 + Math.floor(next() * 25); n > 0; n--) html += next() < 0.7 ? `<${next() < 0.25 ? '/' : ''}${pick(TAGS)}>` : pick(PIECES);
      const d = realDepth(html);
      deepest = Math.max(deepest, d);
      // (Spaces behind it: a short text is not looked at.)
      const long = html + ' '.repeat(200);
      const real = realDepth(long);
      expect(tooMuchAt(long, real), `${real}: ${html}`).toBe(-1);
      if (real > 0) expect(tooMuchAt(long, real - 1), `${real}: ${html}`).toBeGreaterThanOrEqual(0);
    }
    expect(deepest).toBeGreaterThan(12);
  });

  it('long lists and tables without end tags are fine; endless nesting is not', () => {
    for (const row of ['<li>x', '<tr><td>x', '<p>x', '<dt>x<dd>y', '<div><b>x</b></div>', '<br><img>']) expect(tooMuchAt(row.repeat(50_000)), row).toBe(-1);
    for (const row of ['<tr><td><font>x', '<li><p>x', '<tr><td><p>x']) expect(tooMuchAt(row.repeat(1200)), row).toBe(-1);
    for (const row of ['<li><td>', '<p><li>', '<div>', '<li><td a="</td></li>">']) expect(tooMuchAt(row.repeat(MAX_NESTED + 1)), row).toBeGreaterThan(0);
  });

  it.each(['<', '<a ', '<a a', '<a a=', '<a a="', '<a a=""', '</', '</a', '<!--', '<!', '<![CDATA[', '<title>', '<style></style', '<li><td></li>', '<b></b>', '<a ' + ' '.repeat(5000), '<a a' + ' '.repeat(5000), '</' + ' '.repeat(5000)])('%j repeated to 1 MB is quick', (piece) => {
    const html = piece.repeat(Math.ceil((1024 * 1024) / piece.length));
    const t = performance.now();
    tooMuchAt(html);
    tooMuchAt(html, 300_000);
    expect(performance.now() - t).toBeLessThan(2000);
  });

  it('counts all that makes a line in many quotes', () => {
    const inQuotes = (html: string) => tooMuchAt('<blockquote>'.repeat(400) + html);
    const n = 20_000;
    expect(inQuotes('x</br>'.repeat(n))).toBeGreaterThan(0);
    const codes = ['\n', '\r\n', '&#10;', '&#10', '&#010;', '&#000000000010;', '&#xa;', '&#XA;', '&#x0a', '&#x000000a;', '&NewLine;', '</br>', '<br>'];
    for (const code of codes) expect(inQuotes(`<pre>${`x${code} `.repeat(n)}`), code).toBeGreaterThan(0);
    // (The address of a link is written into the text.)
    expect(inQuotes(`<pre>${'<a href="y&#10;z">x</a>'.repeat(n)}`)).toBeGreaterThan(0);
    // The end tag never comes: all the rest is its text.
    for (const tag of ['xmp', 'textarea', 'title']) expect(inQuotes(`<pre><${tag}>${'x\n'.repeat(n)}`), tag).toBeGreaterThan(0);
    // Wide numbers of lists are written before each line.
    for (const list of ['type=i start=8888', 'start=1.2345678901234567e-300', 'TYPE="&#105;" START="&#56;888"', 'a="x"start=123456789012345678901']) expect(tooMuchAt(`<ol ${list}><li>`.repeat(90) + '<tr>x'.repeat(5000)), list).toBeGreaterThan(0);
    expect(tooMuchAt('<ol><li>'.repeat(50) + '<ol type="1" start="3"><li>'.repeat(3) + '<tr>x'.repeat(n))).toBe(-1);
    // These make no line in the text.
    for (const code of ['\r', '&#13;', '&#xd;', '&#100;', '&#1010;', '&#xa0;', '&#xab;', '&NewLine', '&#8232;']) expect(inQuotes(`<pre>${`x${code} `.repeat(n)}`), code).toBe(-1);
    for (const code of ['\n', '&#10;', '&NewLine;']) expect(inQuotes(`x${code}`.repeat(n)), `${code}, not in pre`).toBe(-1);
  });
});
