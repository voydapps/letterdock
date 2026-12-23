// @vitest-environment jsdom
// CSS that we write back into a <style> element must never close that element. A CSS escape such as "\3c" stands for
// "<", and the CSS printer writes it out as the real character.
import { describe, expect, it } from 'vitest';
import { buildSrcdoc, sanitizeEmailHtml } from '../../src/renderer/src/lib/sanitize';
import { planBody, transformDesigned, transformSimple } from '../../src/renderer/src/lib/emailTheme';
import { foldQuotedHtml } from '../../src/renderer/src/lib/quotes';
import { WORD_MAIL } from './wordMail';

const END = '\\3c/style\\3e\\3cimg src=x onerror=alert(1) id=evil\\3e\\3cmeta http-equiv=refresh content=0\\3e';
const CSS: Record<string, string> = {
  'string value': `p::before{content:"${END}"}`,
  'single quotes': `p::before{content:'${END}'}`,
  'font name': `p{font-family:"${END}"}`,
  'attribute selector': `p[title="${END}"]{color:#111}`,
  'class name': `.\\3c\\/style\\3e\\3cimg\\20src\\3dx\\20onerror\\3d\\61lert\\28 1\\29\\20id\\3d evil\\3e{color:#111}`,
  'custom property': `p{--x:"${END}";color:#111}`,
  'url in a data picture': `p{background:url("data:image/png,${END}")}`,
  'media query': `@media (min-width:1px){p::before{content:"${END}";color:#111}}`,
  'long escape': `p::before{content:"\\00003c/style\\00003e\\00003cimg id=evil\\00003e"}`,
  'color next to it (rewritten in dark mode)': `body{height:10px;background:#fff;color:#111}p::before{content:"${END}";color:#123456;background:#fafafa}`,
};

function checkFrame(srcdoc: string, label: string): void {
  const doc = new DOMParser().parseFromString(srcdoc, 'text/html');
  expect(doc.querySelector('#evil, img, [onerror], body meta'), label).toBeNull();
  for (const st of doc.querySelectorAll('style')) expect(st.textContent, label).not.toContain('<');
  expect(doc.body.textContent, label).toContain('Hello');
}

describe('CSS written back into the message', () => {
  for (const [label, css] of Object.entries(CSS)) {
    it(`cannot leave its style element: ${label}`, () => {
      const out = sanitizeEmailHtml(`<style>${css}</style><p>Hello</p><blockquote type="cite">old</blockquote>`);
      for (const html of [out.blocked, out.allowed]) {
        expect(html.match(/<\/style/gi)?.length ?? 0).toBeLessThanOrEqual(1);
        for (const dark of [false, true])
          for (const override of [null, 'dark', 'original'] as const)
            for (const darkAware of [false, true]) {
              const plan = planBody({ html, kind: out.classification.kind, darkAware }, { dark, setting: 'auto', override, autoFallback: false });
              checkFrame(
                buildSrcdoc(foldQuotedHtml(plan.html).html, true, { css: plan.css, scheme: plan.scheme, bodyPadding: 0 }),
                `${label} ${dark} ${override} ${darkAware}`,
              );
            }
      }
    });
  }

  it('the dark-mode rewrite is safe on its own (it prints the CSS again)', () => {
    for (const [label, css] of Object.entries(CSS)) {
      const html = `<style>${css}</style><p style='font-family:"${END}";color:#111'>Hello</p>`;
      const designed = transformDesigned(html, { force: true });
      expect(designed.ok).toBe(true);
      for (const h of [transformSimple(html), designed.ok ? designed.html : '']) {
        const box = new DOMParser().parseFromString(`<body>${h}</body>`, 'text/html');
        expect(box.querySelector('#evil, img, meta'), label).toBeNull();
        expect(box.querySelector('p')!.getAttribute('style')).not.toContain('<');
      }
    }
  });

  it('keeps the meaning of ordinary CSS, also in an Outlook <!-- --> wrapper', () => {
    const out = sanitizeEmailHtml('<style>\n p{color:red}\n@media (max-width:600px){p{color:blue}}</style><p>Hello</p>');
    expect(out.blocked).toContain('p{color:red}');
    expect(out.blocked).toContain('@media (max-width:600px){p{color:blue}}');
    // The escape stays an escape: the text of the rule still shows "<".
    expect(sanitizeEmailHtml('<style>p::before{content:"a \\3c b"}</style><p>x</p>').blocked).toMatch(/content:"a \\3c {1,2}b"/);
  });
});

describe('style sheets that hold a "<"', () => {
  const sheet = (css: string) => {
    const d = new DOMParser().parseFromString(sanitizeEmailHtml(`<style>${css}</style><p title="a<b">Hello</p>`).allowed, 'text/html');
    return d.querySelector('style')?.textContent ?? null;
  };
  it('a Word mail keeps its style sheet, in every way of showing it', () => {
    const out = sanitizeEmailHtml(WORD_MAIL);
    expect(out.classification.kind).toBe('simple');
    for (const [dark, override] of [[false, null], [true, null], [true, 'dark'], [true, 'original']] as const) {
      const plan = planBody({ html: out.blocked, kind: out.classification.kind, darkAware: out.darkAware }, { dark, setting: 'auto', override, autoFallback: false });
      const srcdoc = buildSrcdoc(foldQuotedHtml(plan.html).html, false, { css: plan.css, scheme: plan.scheme, bodyPadding: 0 });
      const doc = new DOMParser().parseFromString(srcdoc, 'text/html');
      const css = [...doc.body.querySelectorAll('style')].map((s) => s.textContent).join('');
      const label = `${dark} ${override}`;
      expect(css, label).toMatch(/p\.MsoNormal,li\.MsoNormal,div\.MsoNormal\{margin:0cm;font-size:11\.0?pt/);
      expect(css, label).not.toMatch(/<|-->|behavior|@page|page:/);
      expect(doc.querySelector('#one')!.textContent).toContain('Good morning');
    }
  });
  it('the wrapper, comments, texts and selectors do not cost the whole sheet', () => {
    expect(sheet('<!-- p{margin:0} -->')).toBe('p{margin:0}');
    expect(sheet('\n<!--\np{margin:0}\n-->\n')).toBe('p{margin:0}');
    expect(sheet('/* <b> */p{margin:0}')).toBe('p{margin:0}');
    expect(sheet('p[title="a<b"]{margin:0}')).toBe('p[title="a\\3c b"]{margin:0}');
    expect(sheet('p::before{content:"<b>"}')).toBe('p::before{content:"\\3c b>"}');
  });
  it('none of these opens the way out again', () => {
    for (const css of [
      `<!-- p::before{content:"${END}"} -->`,
      `<!-- --> <!-- p{x:"${END}"}`,
      `/* <b> ${END} */p{color:#111}`,
      `/*! ${END} */p{color:#111}`,
      `p[title="a<b${END}"]{color:#111}`,
      `<!--<img id=evil>-->p{color:#111}`,
      `@media (width<${END}){p{color:#111}}`,
    ]) {
      const out = sanitizeEmailHtml(`<style>${css}</style><p>Hello</p>`);
      for (const dark of [false, true]) {
        const plan = planBody({ html: out.allowed, kind: 'simple', darkAware: false }, { dark, setting: 'auto', override: null, autoFallback: false });
        checkFrame(buildSrcdoc(foldQuotedHtml(plan.html).html, true, { css: plan.css, scheme: plan.scheme, bodyPadding: 0 }), css);
      }
    }
  });
  it('size conditions with "<" are turned round and mean the same', () => {
    const media = (q: string) => /^@media (.*?)\{p/.exec(sheet(`@media ${q}{p{color:red}}`)!)![1]!.replace(/\s/g, '');
    expect(media('(width < 600px)')).toBe('(600px>width)');
    expect(media('(width<=600px)')).toBe('(600px>=width)');
    expect(media('(600px < width)')).toBe('(width>600px)');
    expect(media('(400px <= width < 700px)')).toBe('(700px>width>=400px)');
    expect(media('(width > 600px)')).toBe('(width>600px)');
    expect(media('screen and (width < 600px)')).toBe('screenand(600px>width)');
    expect(media('(max-width:600px)')).toBe('(max-width:600px)');
  });
  it('pictures named in such a sheet stay blocked until the user loads them', () => {
    const out = sanitizeEmailHtml('<style><!-- p{background:url(https://a.example/x.png)} --></style><p>Hello</p>');
    expect(out.hasRemote).toBe(true);
    expect(out.blocked).not.toContain('a.example');
    expect(out.allowed).toContain('letterdock-img://');
  });
});

describe('the last check before the message is shown', () => {
  it('cleans a body that still holds something it must not', () => {
    for (const bad of [
      '<style>p{color:red}</style><img src=x onerror=alert(1) id=evil><p>Hello</p>',
      '<p>Hello</p><meta http-equiv=refresh content="0;url=https://evil.example">',
      '<p>Hello</p><iframe src="https://evil.example"></iframe>',
      '<p>Hello</p><a href="file://evil.example/share">x</a>',
      '<p>Hello</p><svg onload=alert(1)></svg>',
      '<style>p{content:"<"}</style><p>Hello</p>',
      '<p>Hello</p><form action="https://evil.example"><input></form>',
    ]) {
      const doc = new DOMParser().parseFromString(buildSrcdoc(bad, true), 'text/html');
      expect(doc.querySelector('[onerror],[onload],body meta,iframe,svg,form,input,a[href^="file"]'), bad).toBeNull();
      for (const st of doc.querySelectorAll('style')) expect(st.textContent).not.toContain('<');
      expect(doc.body.textContent).toContain('Hello');
    }
  });
  it('never cleans a sanitized message a second time (that would drop its CSS)', () => {
    const tags =
      'a abbr address area article aside b bdi bdo big blink blockquote br center cite code col colgroup content data datalist dd del details dfn dialog dir div dl dt element em fieldset figcaption figure font footer h1 header hgroup hr i img ins kbd label legend li main map mark marquee menu menuitem meter nav nobr noscript ol optgroup option output p picture portal pre progress q rp rt ruby s samp search section shadow slot small spacer span strike strong style sub summary sup table tbody td template tfoot th thead time title tr tt u ul var wbr xmp noembed noframes body html head';
    for (const t of tags.split(' ')) {
      const html = `<style>p{color:red}</style><p style="color:red">Hello</p><${t} href="x.html" title="1<2">text</${t}>`;
      const out = sanitizeEmailHtml(html);
      for (const h of [out.allowed, transformSimple(out.allowed)]) {
        const body = foldQuotedHtml(h).html;
        expect(buildSrcdoc(body, true), t).toContain(`<body>${body}</body>`);
      }
    }
  });

  it('leaves a clean body exactly as it is', () => {
    const body = foldQuotedHtml('<style>p{color:red}</style><p>Hello <a href="https://a.example">x</a></p><blockquote type="cite">old</blockquote>').html;
    expect(body).toContain('data-ld-toggle');
    expect(buildSrcdoc(body, true)).toContain(`<body>${body}</body>`);
  });
});
