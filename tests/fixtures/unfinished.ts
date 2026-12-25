// Pieces of HTML whose end never comes. Repeated many times, each one can make a careless search look at the whole
// rest of the mail again for every piece. (tests/unit/unfinished.test.ts, tests/renderer/pasteTables.test.ts)
const PIECES = [
  // tags without a ">"
  '<', '<<', '<b', '<b ', '<td ', '<td a', '<td a=', '<td a="', "<td a='x", '<td a=""', '<td/', '<tr<td', '</', '</ ', '</td ', '</b', '<br ', '</br', '<img src="x', '<a href="http://x',
  // comments and the like
  '<!', '<!--', '<!-- x -', '<!-->', '<![CDATA[', '<!DOCTYPE ', '<?', '<![if x', '-->', ']]>',
  // blocks without an end tag
  '<style>', '<style', '<style>a{', '</style', '</style ', '<script>x', '<title>', '<textarea>', '<template>', '<xml>', '<head>', '<body', '<body>', '<noscript>x', '<select>',
  // codes and signs
  '&', '&#', '&#x', '&#0', '&#8203', 'a&#8203;', '&am', '&amp', '&amp;', '&nbsp', '&NewLin', '&zwnj;', 'a\u200b', 'a\u00ad',
  // style rules, picture marks, addresses
  '{', '}', 'a{b:', '@media ', '@media {', '@font-face{', '@import ', '[', '[image: ', '[data:x/', '[a](', '[a](http://x ', '](', '{"a":', '(', 'http://', '<http://x',
  // full lines and tags
  'x', ' ', '\n', 'x\n', '<b>x</b>', '<b>x</b>\n', '<a>x</a>', '<img>', '<td>', '<td>x', '<tr>', '</td>', '</tr>', '<table>', '<th>x</th>', '<li>x', '<p>x', '</p>', '<div>', '</div>',
];

/** Every piece again and again, with `start` before it. */
export const unfinished = (start: string, chars: number): { name: string; html: string }[] =>
  PIECES.map((piece) => ({ name: `${start}${piece} ...`, html: start + piece.repeat(Math.ceil((chars - start.length) / piece.length)) }));

const PLAIN = '<div>Some words of an answer, as people write them, and a few more here.</div>';

/**
 * The shapes that need more than `times` the time of a plain mail of this size (at least 25 ms), 3 times in a row.
 * One slow measurement can be chance (a busy machine), so a shape over the limit is measured again.
 */
export function slowOnes(f: (html: string) => unknown, start: string, chars: number, times = 20): string[] {
  const time = (html: string) => {
    const t = performance.now();
    f(html);
    return performance.now() - t;
  };
  const plain = PLAIN.repeat(Math.ceil(chars / PLAIN.length));
  time(plain);
  const max = times * Math.max(25, time(plain));
  return unfinished(start, chars).flatMap(({ name, html }) => {
    let ms = time(html);
    for (let again = 0; again < 2 && ms > max; again++) ms = Math.min(ms, time(html));
    return ms > max ? [`${name}: ${Math.round(ms)} ms, more than ${Math.round(max)}`] : [];
  });
}
