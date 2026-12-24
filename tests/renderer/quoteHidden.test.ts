// @vitest-environment jsdom
// The hidden preview line of a newsletter stays out of a reply, and everything the reading view shows stays in it.
// The last part compares both on mails with random mistakes in their HTML and their style sheets.
import { describe, expect, it } from 'vitest';
import { forwardHtml, initialHtml, quotableText, quoteHtml } from '../../src/engine/smtp/mime';
import { withoutPreview } from '../../src/engine/smtp/hiddenText';
import { sanitizeEmailHtml } from '../../src/renderer/src/lib/sanitize';
import type { MessageBody } from '../../src/shared/ipc';
import { random } from '../fakes/random';

const quote = (html: string, text: string | null = null) => quotableText({ html, text }, { shownOnly: true });
/** All words of the test mails are like "w1", so that nothing else can match. */
const words = (s: string) => new Set(s.match(/w\d+/g) ?? []);

describe('the hidden preview line of a newsletter in the quote', () => {
  const src = (html: string) =>
    ({
      html,
      text: null,
      header: { from: { address: 'news@x.test' }, to: [{ address: 'me@x.test' }], cc: [], date: 0, subject: 'News' },
    }) as unknown as MessageBody;
  const preview =
    '<div style="display:none;font-size:1px;color:#fff;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;mso-hide:all;">' +
    'Fresh offers inside&nbsp;&zwnj;&#8199;&#65279;&#847;</div>';

  it('reply, reply all and forward leave the preview line out', () => {
    const mail = src(`<html><body>${preview}<table><tr><td><h1>Hello</h1><p>Real &amp; visible</p></td></tr></table></body></html>`);
    const all = [
      quoteHtml(mail),
      forwardHtml(mail),
      ...(['reply', 'replyAll', 'forward'] as const).map((mode) => initialHtml({ mode, signature: null, source: mail })),
    ];
    for (const html of all) {
      expect(html).not.toContain('Fresh offers');
      expect(html).toContain('Hello');
      expect(html).toContain('Real &amp; visible');
    }
  });

  it.each([
    ['display', '<div style="display:none">w1</div>'],
    ['written differently', '<DIV STYLE=" DISPLAY : None !important ;">w1</div >'],
    ['without quotes, a span', '<span class=pre style=display:none>w1<br>w2</span>'],
    ['with simple parts', '<div style="display:none">w1<div> &zwnj;</div><span>w2</span><br/></div>'],
    ['with a font', `<div style="font-family:'Open Sans', Arial;display:none">w1</div>`],
    ['a few of them', '<div style="display:none">w1</div> &nbsp;<span style="display:none">w2</span><div style="display:none">&zwnj;&nbsp;</div>'],
    ['after invisible text', '<div style="max-height:0">&nbsp;&zwnj;&#8199;&#xfeff;\u00ad</div><div style="display:none">w1</div>'],
    ['in the first cell', '<center><table role="presentation"><tbody><tr><td style="padding:0"><div style="display:none">w1</div></td></tr></tbody></table></center>'],
    [
      'after the head and comments',
      '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0"><html xmlns:v="urn:x"><head><meta charset="utf-8"/><title>w1</title><!--[if mso]><style>v\\:*{x:y}</style><![endif]-->' +
        '<link href="https://x.test/a?b=c&d" rel="stylesheet"></head><body bgcolor=#ffffff><!--[if !gte mso 9]><!----><span style="display:none;mso-hide:all">w2</span><!--<![endif]--><img src="a.png" alt="x">',
    ],
  ])('left out: %s', (_name, html) => {
    expect([...words(quote(`${html}<p>w99</p>`))]).toEqual(['w99']);
  });

  it.each([
    // Not at the top.
    ['after visible text', '<p>w5</p><div style="display:none">w1</div>'],
    ['after one visible letter', 'x<div style="display:none">w1</div>'],
    // Not a plain div or span with plain text.
    ['a paragraph', '<p style="display:none">w1</p>'],
    ['in a link', '<a href="https://x.test"><div style="display:none">w1</div></a>'],
    ['with a table', '<div style="display:none"><table><tr><td>w1</td></tr></table></div>'],
    ['with parts in parts', '<div style="display:none">w1<div><div></div></div></div>'],
    ['with a part that is never closed', '<div style="display:none">w2<div>w3</div>w1'],
    ['with a part closed by another tag', '<div style="display:none">w2<span>w3</div>w1'],
    ['never closed', '<div style="display:none">w1'],
    ['closed by another tag', '<div style="display:none">w1</span>'],
    ['a long text', `<div style="display:none">w1 ${'word '.repeat(80)}</div>`],
    // Not hidden, or not plainly.
    ['another way to hide', '<div style="max-height:0;overflow:hidden">w1</div>'],
    ['hidden in Outlook only', '<div style="mso-hide:all">w1</div>'],
    ['a later display', '<div style="display:none;display:block">w1</div>'],
    ['all', '<div style="display:none;all:unset">w1</div>'],
    ['two styles', '<div style="color:red" style="display:none">w1</div>'],
    ['only looks like it', '<div style="background:url(a;display:none;b)">w1</div>'],
    ['only looks like it, in quotes', `<div style="font-family:'a;display:none'">w1</div>`],
    ['a comment', '<div style="color:red;/*;display:none">w1</div>'],
    ['a code', '<div style="displa&#121;:none">w1</div>'],
    ['a tag in quotes', '<img alt="<div style=\'display:none\'>">w1</div>'],
    // Found by a reviewer: these lost their text.
    ['a heading closed with another number', '<div><h2 style="display:none">w2</h1>w1<br>and w3</div>'],
    ['a hard space before the name', '<div style="color:red;&nbsp;display:none">w1</div>'],
    ['a hard space before the value', '<div style="display:&nbsp;none">w1</div>'],
    ['a hard space after the value', '<div style="display:none&nbsp;">w1</div>'],
    ['the same, not as a code', '<div style="display:\u00a0none">w1</div>'],
    ['a listing in a paragraph', '<p style="display:none">w2<listing>w1</listing>'],
    ['a heading group in a paragraph', '<p style="display:none">w2<hgroup><b>w1</b></hgroup>'],
  ])('stays: %s', (_name, html) => {
    expect(words(quote(`${html}<p>w99</p>`))).toContain('w1');
  });

  const PHONE = '<div class="phone big" id="p" style="display:none;max-height:0;overflow:hidden">w1</div>';
  it.each([
    '@media only screen and (max-width:600px){.other{color:red}.phone{display:block!important;max-height:none!important}}',
    '.phone.big{display:block !important}',
    '.PHONE{DISPLAY:BLOCK!IMPORTANT}',
    'td.x, div[class="phone"]{display:block!important}',
    '*[class~=phone]{display:block!important}',
    '#p{display:table!important}',
    'div{all:unset!important}',
    ':not(.x .y){display:block!important}',
    ':is(.x, .phone):not([a="b c"]){display:block!important}',
    '.a .b > div:first-child{display:block!important}',
    '.a{&.phone{display:block!important}}',
    '@layer a{.phone{display:block!important}}',
    '.phone\\:x{display:block!important}',
    '@import url(a.css){.x{color:red}} .phone{display:block!important}',
    '@import url(a.css) .phone{display:block!important}',
    '@imp\\6frt url(a.css);.x{color:red}',
    '.phone{@import url(a.css);display:block!important}',
    '.x{color:red}}.y{color:red}',
    '.phone{w:)(;} .x{y:);display:block!important;z:(}',
    // Found by a reviewer: these lost the text.
    '@media only screen and (max-width:600px){.phone{display:block!important; .btn{width:100%!important} }',
    '.phone{display:block!important; .x{color:red}}',
    '.phone{display:block!important; @media (max-width:600px){color:red}}',
    '.a{background:url(https://x.test/*.png)} .phone{display:block!important} .b{background:url(https://x.test/*/a.png)}',
    '.a::after{content:"/*"} .phone{display:block!important} .b::after{content:"*/"}',
    ".a{background:url(https://x.test/it's.png)}.phone{display:block!important}.b{background:url(https://x.test/it's.png)}",
    '.phone{displa\\79:block!important}',
  ])('stays, a rule could show it: %s', (css) => {
    const html = `${PHONE}<p>w99</p>`;
    expect(words(quote(`<style>${css}</style>${html}`))).toContain('w1');
    expect(words(quote(`${html}<STYLE type="text/css">${css}</STYLE>`))).toContain('w1');
    expect(words(quote(`${html}<style>${css}`))).toContain('w1');
  });

  const SHEET = '<style>.phone{display:block!important}</style>';
  it.each([
    ['in a comment', `<!-- <style>/* old -->${SHEET}`],
    ['in a comment, a whole tag', `<!-- <style> -->${SHEET}`],
    ['in an attribute', `<p title="<style>/*">w3</p>${SHEET}`],
    ['in a script', `<script>var a="<style>/*"</script>${SHEET}`],
    ['a title with >', '<style title="a>/*">.phone{display:block!important}</style>'],
    ['a title with an end tag', '<style title="</style>/*">.phone{display:block!important}</style>'],
    ['a title with an address', `<style title='a>url("'>.phone{display:block!important}.q{a:f(") .z{color:red}</style>`],
    ['at the top of a real sheet', `<style>/*<style>*/</style>${SHEET}`],
    ['an end with a hard space', '<style>.a{color:red}/*</style\u00a0>*/.phone{display:block!important}</style>'],
    ['an end with a vertical tab', '<style>.a{color:red}/*</style\u000b>*/.phone{display:block!important}</style>'],
  ])('stays, a sheet begins or ends in an odd place: %s', (_name, sheets) => {
    expect(words(quote(`${PHONE}<p>w99</p>${sheets}`))).toContain('w1');
    expect(words(quote(`${sheets}${PHONE}<p>w99</p>`))).toContain('w1');
  });

  it.each([
    '@import url(https://fonts.test/css?family=A:400;700&display=swap);.x{color:red}',
    ' /* fonts */ @import "a;b.css" screen; @IMPORT url("c.css") layer(d);\n.phone{display:none}',
    '.x{color:red}@import url(a.css);@media screen{.x{color:red}}@import url(b.css);',
    '.phone{display:none!important}',
    '.phone{display:none;font-size:0} /* it\'s {display:block} */ @media screen{ .phone{color:red!important;padding:0} }',
    '.desktop{display:block!important}span.phone{display:block!important}#q,td[class="phone"]{display:block!important}.phone.small{display:block!important}',
    '.phone p, .phone > a:hover{display:block!important}',
    '@font-face{font-family:"X y";src:url(https://x.test/a.woff2) format("woff2"), url("b.woff")}@media only screen and (max-width:600px){.m{width:calc(100% - (2 * 4px))!important}}',
  ])('left out, no rule shows it: %s', (css) => {
    expect([...words(quote(`<style type="text/css">${css}</style>${PHONE}<p>w99</p>`))]).toEqual(['w99']);
  });

  it('a mail with nothing but hidden text keeps it; without any text the text part is used', () => {
    expect(quote(`${preview}<img src="https://x.test/a.png">`)).toContain('Fresh offers inside');
    expect(quote(`${preview}<p>&zwnj;&nbsp;&#847;</p>`)).toContain('Fresh offers inside');
    expect(quote(`${preview}<p>Hi</p>`)).toBe('Hi');
    expect(quote('<div style="display:none"></div>', 'Text part')).toBe('Text part');
  });

  it('a very long mail: rules in the part that is cut off count too', () => {
    const long = (end: string) => `${preview}<p>w1</p>${'<p>text</p>'.repeat(100_000)}${end}`;
    expect(quote(long(''))).not.toContain('Fresh offers');
    expect(quote(long('<style>div{display:block!important}</style>'))).toContain('Fresh offers');
  });

  it('a draft from another program opens with all its text', () => {
    expect(quotableText({ html: `${preview}<p>Hi</p>`, text: null })).toContain('Fresh offers inside');
  });

  it('stays fast on hostile mail', () => {
    const cap = 1024 * 1024;
    const fill = (part: string, size = cap) => part.repeat(Math.floor(size / part.length));
    const hidden = '<div class="a b" style="display:none">x</div>';
    const css = (text: string) => `<style>${text}</style>${hidden.repeat(20)}`;
    const mails = {
      // The two of the reviewer: 33 seconds and 3 seconds.
      'one long selector': `<style>${'.a'.repeat(150_000)}{display:block!important}</style>${fill('<p class=a hidden>x', cap * 0.7)}`,
      'one long style': `${'<div style="visibility:hidden">'.repeat(490)}<b style="visibility:visible;${fill('x ', 900_000)}">x</b>`,
      'as long as is looked at': css(`${fill('.a', 199_000)}{display:block!important}`),
      'many selectors': css(Array.from({ length: 16_000 }, (_, i) => `.a.${i.toString(36)}z`).join(',') + '{display:block}'),
      'brackets': css(fill('(', 100_000) + fill('[', 90_000)),
      'addresses': css(fill('url(', 199_000)),
      'comments': css(fill('/*', 199_000)),
      'quotes': css(fill(`"'\n`, 199_000)),
      'names': css(`a{${fill('display', 99_000)}${fill(' ', 100_000)}}`),
      'sheets without an end': hidden + fill('<style'),
      'sheets': hidden + fill('<style>'),
      'comments without an end': hidden + fill('<!--'),
      'tags': fill('<div>'),
      'attributes': `<div ${fill('a=b ')}`,
      'spaces in a tag': `<div${fill(' ')}`,
      'a long name': `<div ${fill('a')}`,
      'a style with quotes': `<div style="${fill("'")}`,
      'line breaks': `<div style="display:none">${fill('<br>')}`,
      'parts': `<div style="display:none">${fill('<div></div>')}`,
      'parts without an end': `<div style="display:none">${fill('<div>')}`,
      'a long class name': `<div class="${fill('a ')}" style="display:none">x</div>`,
      'the same in a huge mail': `<div class="${fill('a ', 20 * cap)}" style="display:none">x</div>`,
      'a huge mail': `${hidden}<p>x</p>${fill('<p>text</p>', 20 * cap)}`,
      'a huge tag': `<div ${fill('a=b ', 20 * cap)}>`,
      'imports': css(fill('@import ', 199_000)),
      'more imports': css(fill('@import a;', 199_000)),
      'invisible text': `<div style="display:none">${fill('&zwnj;&nbsp;')}</div>`,
    };
    for (const [name, html] of Object.entries(mails)) {
      const t = performance.now();
      withoutPreview(html);
      expect(performance.now() - t, name).toBeLessThan(500);
    }
  });
});

describe('compared with the reading view', () => {
  /** Sheets that show the elements with class "s", and sheets that do not. All were written by hand from what a browser does. */
  const SHOWS = [
    '.s{display:block!important}',
    '@media screen{.x{color:red}.s{display:block!important}}',
    '@media screen{.s{display:block!important; .x{width:1px!important} }',
    '.s{display:block!important; .x{color:red}}',
    '.x{color:red; .y &, &.s{display:block!important}}',
    "a{background:url(https://x.test/it's.png)}.s{display:block!important}b{background:url(https://x.test/it's.png)}",
    'a{background:url(https://x.test/*.png)}.s{display:block!important}b{background:url(https://x.test/*/a.png)}',
    '.s{displa\\79:block!important}',
    '[class="s"]{display:block!important}',
  ];
  const SHOWS_NOT = ['.s{color:red}', '.s{display:none!important}td{padding:0}', '@media screen{.x,.s p{display:block!important}}', 'a{b:c'];
  /** Not a sheet, but it can look like the start of one. */
  const FALSE_STARTS = ['<!-- <style>/* old -->', '<!-- <style> -->', '<!--<style>.a{}</style>-->', '<img alt="<style>/*">', "<b title='<style>'></b>", '<style>.a{color:red}/*</style\u00a0>*/</style>'];
  /** Start tags of real sheets, with a title that looks like the end of the tag or of the sheet. */
  const ODD_TAGS = ['<style title="a>/*">', '<style title="</style>/*">', '<style title="a>">', '<style type="text/css" media=screen>'];
  /** The words that show in the reading view: the HTML read by a real HTML parser. `clean`: cleaned as there (slow). */
  function shown(html: string, sheetShows: boolean, clean: boolean): Set<string> {
    const body = document.implementation.createHTMLDocument('').body;
    body.innerHTML = clean ? sanitizeEmailHtml(html).blocked : html;
    const out: string[] = [];
    // (By hand: getComputedStyle of jsdom is far too slow for this many, and it takes a hard space for a space.)
    const visit = (el: HTMLElement): void => {
      const s = el.style;
      const none = s.display === 'none' && !(el.getAttribute('style') ?? '').includes('\u00a0');
      const shows = sheetShows && el.classList.contains('s') && s.getPropertyPriority('display') !== 'important';
      if (none && !shows && el.tagName !== 'FORM') return; // (the reading view keeps only what is in a form)
      for (const n of el.childNodes) {
        if (n.nodeType === 3) out.push(n.textContent ?? '');
        else if (n.nodeType === 1 && (n as Element).tagName !== 'STYLE') visit(n as HTMLElement);
      }
    };
    visit(body);
    return words(out.join(' '));
  }
  /** A PC under load may need many times what it normally takes. */
  const LIMIT = 120_000;
  const MAILS = Number(process.env['QUOTE_MAILS'] ?? 1500);

  it('no visible word is lost, in many mails with tags that are missing or in the wrong place', () => {
    const tags = 'div div div span span p table table tr td td tbody ul li h1 h2 h3 a b font center form dl dd blockquote br img'.split(' ');
    const top = 'div div span center table tbody tr td body html'.split(' ');
    const styles = [
      'display:none', 'display:none', 'display:none', 'display:none!important', 'display:none;mso-hide:all;color:red', 'display:none;display:block',
      'color:red', 'display:block', 'color:red;&nbsp;display:none', 'display:&nbsp;none', 'display:none\u00a0', 'visibility:hidden',
    ];
    let dropped = 0;
    let further = 0;
    for (let seed = 1; seed <= MAILS; seed++) {
      const next = random(seed);
      const int = (n: number) => Math.floor(next() * n);
      const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
      const chance = (p: number) => next() < p;
      const sheetShows = chance(0.3);
      const sheet = sheetShows ? pick(SHOWS) : chance(0.3) ? pick(SHOWS_NOT) : '';
      const open: string[] = [];
      let word = 0;
      let html = '';
      const start = (tag: string, styled: number, from = styles) =>
        `<${tag}${chance(sheetShows ? 0.7 : 0.2) ? ` class="${pick(['s', 's', 'x'])}"` : ''}${chance(styled) ? ` style="${pick(from)}"` : ''}>`;
      /** A hidden line as it should be, or with a mistake. Also in the middle of a mail. */
      const line = () => {
        if (chance(0.2)) html += `<div style="display:none">w${++word} <${pick(['div', 'span'])}>w${++word} </${pick(['div', 'div', 'span'])}>${chance(0.9) ? '</div>' : ''}`;
        const tag = pick(['div', 'div', 'span', 'p', 'h2']);
        const end = chance(0.85) ? tag : pick(['h1', 'div', 'span', 'p']);
        html += `${start(tag, 0.9, chance(0.6) ? styles.slice(0, 5) : styles)}w${++word} ${chance(0.15) ? `${start(pick(tags), 0.2)}w${++word} ` : ''}${chance(0.95) ? `</${end}>` : ''}`;
      };
      const begin = (tag: string, styled: number) => {
        open.push(tag);
        html += start(tag, styled);
      };
      for (let i = int(4); i > 0; i--) begin(pick(top), 0.1);
      for (let i = int(4); i > 0; i--) line();
      for (let i = 4 + int(18); i > 0; i--) {
        const what = int(11);
        if (what < 4) begin(pick(tags), 0.3);
        else if (what < 7) html += `w${++word} `;
        else if (what === 7) line();
        else if (open.length && chance(0.85)) html += `</${open.pop()}>`;
        else html += `</${pick(tags)}>`;
      }
      // (In front, or at the end where nothing after it can be taken for a part of it.)
      if (sheet) {
        const odd = chance(0.3) ? pick(FALSE_STARTS) : '';
        const whole = `${odd}${chance(0.4) ? pick(ODD_TAGS) : '<style>'}${chance(0.2) ? '@import url(a.css);' : ''}${sheet}</style>`;
        html = chance(0.5) ? whole + html : html + whole;
      }
      const all = words(quotableText({ html, text: null }));
      const kept = words(quote(html));
      const lost = [...shown(html, sheetShows, seed % 50 === 0)].filter((w) => all.has(w) && !kept.has(w));
      expect(lost, `mail ${seed}: ${html}`).toEqual([]);
      const gone = [...all].filter((w) => !kept.has(w)).map((w) => Number(w.slice(1)));
      dropped += gone.length;
      // By design: everything after the first word that stays is still there.
      const first = Math.min(...[...kept].map((w) => Number(w.slice(1))));
      if (gone.some((w) => w > first)) further++;
    }
    expect(dropped).toBeGreaterThan(MAILS / 8); // (it is not careful by doing nothing)
    expect(further).toBe(0);
  }, LIMIT);
});
