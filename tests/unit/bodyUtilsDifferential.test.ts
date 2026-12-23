// The text cleaning was rewritten without slow regular expressions. These tests compare it with the
// old code (tests/fixtures/legacyBodyUtils.ts) and check that hostile mail takes a short, fixed time.
import { describe, expect, it } from 'vitest';
import * as now from '../../src/engine/messages/bodyUtils';
import * as old from '../fixtures/legacyBodyUtils';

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

const PIECES = [
  ' ', '  ', '\n', '\t', 'Hello', 'world ', 'é', '\uFFFD', '\u200b', ';', ':', '"', "'", '=', '>', '<', '/', '-->', '<!--', '<!-->', '<!---->',
  '<![if !mso]>', '<!DOCTYPE html>', '<![endif]', '<!', '<style>', '<STYLE type="a">', '</style>', '</style >', '<style', '</Style\n>',
  '<script>', '</script>', '<head>', '</head>', '<title>', '</title>', '<xml>', '</xml>', '<noscript>', '</noscript>', '<template>',
  '</template>', '<body>', '<body class="x">', '<body', '</body>', '<mj-head>', '</mj-head>', '<mj-text>', '<mj-font a="b">', '</mj-font>',
  '<mj-title>', '</mj-title>', '<mj-style>', '<br>', '<br />', '<br', '</p>', '</div>', '</h1>', '<p>', '<div class="x">', '<a href="https://x.y/z">',
  '&amp;', '&nbsp;', '&#65;', '&#x2019;', '&bogus;', '&lt;div&gt;', '&', '@media', '@media screen', '@font-face', '@import url(x);', '@charset "a";',
  '@-webkit-keyframes', '@keyframes a', '@supports', '@page', '{', '}', '{}', '{ color: red }', 'p.a, td { margin : 0', 'font-family: Arial', 'a:b',
  '[', ']', '(', ')', '[image: logo]', '[image', '[cid:a@b]', '[ inline image 1', '[text](https://a.b/c)', '](', '](http://', '](www.a.b )', 'https://a.b/c?d=e',
  'www.site.com/x', 'music.amazon.com?ref_=1', 'example.com/x', 'a@b.com/x', '{"a": 1}', '[{"key": "v"', '{"x":{"y":[1,2]}}', '"key" :', '\\',
  'View this email in your browser', '| ', '- ', 'x'.repeat(90), '%%',
];

function random(r: () => number, max: number): string {
  let s = '';
  for (let n = 1 + Math.floor(r() * max); n > 0; n--) s += PIECES[Math.floor(r() * PIECES.length)];
  return s;
}

describe('the new text cleaning gives the same result as the old one', () => {
  it('on 12000 random mixes of tags, comments, css, json and links', () => {
    const r = rng(20261223);
    let sameText = 0;
    for (let i = 0; i < 12_000; i++) {
      const s = random(r, i % 3 === 0 ? 40 : 10);
      expect(now.stripHtml(s), JSON.stringify(s)).toBe(old.stripHtml(s));
      expect(now.cleanSnippetText(s), JSON.stringify(s)).toBe(old.cleanSnippetText(s));
      expect(now.stripJsonBlobs(s), JSON.stringify(s)).toBe(old.stripJsonBlobs(s));
      // Wanted difference since 0.8: codes such as &amp; in a plain-text part are decoded. See the list below.
      if (now.decodeText(s) === s) {
        sameText++;
        expect(now.makeSnippet(s, null), JSON.stringify(s)).toBe(old.makeSnippet(s, null));
      }
      expect(now.makeSnippet(null, s), JSON.stringify(s)).toBe(old.makeSnippet(null, s));
    }
    expect(sameText).toBeGreaterThan(5000);
  });

  // [text part, preview before 0.8, preview now]
  it.each([
    ['Fish &amp; chips', 'Fish &amp; chips', 'Fish & chips'],
    ['Hello&nbsp;world', 'Hello&nbsp;world', 'Hello world'],
    ['&#65; &#x2019;', '&#65; &#x2019;', "A '"],
    ['Shop &zwnj; &zwnj; news', 'Shop &zwnj; &zwnj; news', 'Shop news'],
    ['&lt;div&gt;Hello', '&lt;div&gt;Hello', 'Hello'],
  ])('wanted difference in a text part: %s', (text, before, after) => {
    expect(old.makeSnippet(text, null)).toBe(before);
    expect(now.makeSnippet(text, null)).toBe(after);
  });

  // [HTML, preview before 0.8, preview now]
  it.each([
    ['<p>only &euro;5</p>', 'only 5', 'only €5'],
    ['<p>&OElig;uvre</p>', 'uvre', 'Œuvre'],
    ['<p>it&#146;s</p>', 'it\u0092s', "it's"],
    ['<p>Shop &amp;zwnj;&amp;zwnj; news</p>', 'Shop &zwnj;&zwnj; news', 'Shop news'],
  ])('wanted difference in HTML: %s', (html, before, after) => {
    expect(old.makeSnippet(null, html)).toBe(before);
    expect(now.makeSnippet(null, html)).toBe(after);
  });

  it('for the remote picture check on 20000 random tags', () => {
    const r = rng(7);
    const bits = [
      '<img', '<IMG ', '<video ', '<source ', '<input ', '<image ', '<p ', '>', ' ', '\n', 'src', 'src=', 'src =', ' srcset=', ' poster = ', 'data-src=', '"', "'",
      'https://a.b', 'http://a.b', '//a.b', 'cid:x', '/', 'background=', ' background = ', 'url(', 'URL( ', ')', 'x', '=',
    ];
    let yes = 0;
    for (let i = 0; i < 20_000; i++) {
      let s = '';
      for (let n = 1 + Math.floor(r() * 14); n > 0; n--) s += bits[Math.floor(r() * bits.length)];
      const want = old.hasRemoteImages(s);
      if (want) yes++;
      expect(now.hasRemoteImages(s), JSON.stringify(s)).toBe(want);
    }
    expect(yes).toBeGreaterThan(500); // both answers were really compared
  });

  it('on ordinary newsletters', () => {
    const row = (i: number) =>
      `<tr><td style="padding:4px;color:#333"><a href="https://shop.example.com/p/${i}?utm=1"><img src="https://cdn.example.com/${i}.png" alt="Item ${i}"></a><p>Item ${i} &ndash; only &pound;${i}</p></td></tr>\n`;
    const mail =
      `<!DOCTYPE html><html><head><title>Offers</title><style>@media (max-width:600px){.a{width:100%}} td{color:red}</style><!--[if mso]><xml><o:p></o:p></xml><![endif]--></head><body class="b"><div style="display:none">Your weekly offers&zwnj;&nbsp;</div><table>` +
      Array.from({ length: 300 }, (_, i) => row(i)).join('') +
      '</table></body></html>';
    expect(now.stripHtml(mail)).toBe(old.stripHtml(mail));
    expect(now.makeSnippet(null, mail)).toBe(old.makeSnippet(null, mail));
    expect(now.ftsText(null, mail)).toBe(old.ftsText(null, mail));
    expect(now.hasRemoteImages(mail)).toBe(true);
  });
});

describe('hostile mail cannot keep the engine busy', () => {
  const MB = 1024 * 1024;
  const fill = (piece: string) => piece.repeat(Math.ceil(MB / piece.length));
  // Each of these took minutes or hours with the old code (1 MB of text).
  const hostile: [string, string][] = [
    '<', '<!--', '<!', '<style', '<style ', '<script><style>', '<body ', '<head></heae>', '<img ', '<img src=x ', '<img>', '<img src=" ', '<mj-head ', '<br ', '</style ',
    '@media ', '@media{', '@media{a{', '@media{}a{', '@media;', '@-a-keyframes ', '{', '{a:', '{a :b', 'a{', '{ a', '}', '[', '[image ', '[image: ', '[ ', '](', '[a](http://',
    '[a](http://x ', '](www.', '[](', '{"a":', '["a"', '[{ ', '"a":', '&', '&a', '&#', '&amp;', '&amp;amp;', '&amp;amp', '&zwnj;', '&zwnj; ', '&lt;b', '&lt;b&gt;', '&lt;', '&amp;foo;', '\uFFFD', '\uFFFD ', '\uFFFDx', 'http://', 'www.', 'a.', 'a-', 'a.b/', '-', '- ', '> ', '((', '( ',
    'background= ', 'background="', 'url( ', "url('", 'src= ', '</a', '</a ',
  ].map((p) => [p, fill(p)]);
  hostile.push(
    ['one long code', '&#' + '1'.repeat(MB)],
    ['one long name', '&' + 'a'.repeat(MB)],
    ['a coded tag and spaces', '&lt;b' + ' '.repeat(MB)],
    ['src= and spaces', '<img src=' + ' '.repeat(MB)],
    ['background= and spaces', 'background=' + ' '.repeat(MB)],
    ['url( and spaces', 'url(' + ' '.repeat(MB)],
    ['one open rule', 'a{b:' + 'x'.repeat(MB)],
    ['one long word', 'a'.repeat(MB)],
    ['one long host', 'a.'.repeat(MB / 2) + 'com'],
    ['spaces', ' '.repeat(MB) + 'x'],
    ['a rule before spaces', '{' + ' '.repeat(MB)],
  );

  it.each(hostile)('%j repeated to 1 MB', (_name, s) => {
    const t = performance.now();
    now.stripHtml(s);
    now.cleanSnippetText(s);
    now.stripJsonBlobs(s);
    now.hasRemoteImages(s);
    now.ftsText(null, s);
    now.ftsText(s, null);
    now.isPadded(s);
    now.makeSnippet(s, null);
    now.makeSnippet(null, s);
    now.looksLikeMarkup(s);
    // Normally 50 to 300 ms for all of them together; the limit is wide for a slow test machine.
    expect(performance.now() - t).toBeLessThan(4000);
  });

  it('a preview is found behind 300 KB of styles, and long input is cut', () => {
    const css = '<html><head><style>' + '.a{color:red}\n'.repeat(22_000) + '</style></head><body>';
    expect(css.length).toBeGreaterThan(now.PREVIEW_INPUT_CHARS);
    expect(now.makeSnippet(null, `${css}<p>Hello there</p></body></html>`)).toBe('Hello there');
    expect(now.ftsText(null, 'word '.repeat(2_000_000)).length).toBe(100 * 1024);
  });
});
