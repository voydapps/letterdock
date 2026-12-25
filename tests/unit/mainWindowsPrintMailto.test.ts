// Pure parts of: message window, printing, mailto: handling, and the new IPC channels.
import { describe, expect, it } from 'vitest';
import { mayRegisterWithWindows, computeMailtoStatus, DEFAULT_APPS_URI, findMailtoArg } from '../../src/main/mailto';
import {
  buildPrintDocument,
  printScale,
  softBreakText,
  fmtDate,
  fmtSize,
  PRINT_CSP,
  stripDangerousTags,
} from '../../src/main/print/printDocument';
import { printText } from '../../src/main/print/printText';
import { schemas } from '../../src/main/ipcSchemas';
import { viewerHash } from '../../src/main/viewerState';
import { isMainChannel } from '../../src/shared/channels';

describe('findMailtoArg', () => {
  it('finds the link among normal arguments', () => {
    expect(findMailtoArg(['Letterdock.exe', '--flag', 'mailto:bob@x.com?subject=Hi'])).toBe(
      'mailto:bob@x.com?subject=Hi',
    );
    expect(findMailtoArg(['MAILTO:Bob@x.com'])).toBe('MAILTO:Bob@x.com');
  });
  it('ignores everything else', () => {
    expect(findMailtoArg(['a', 'https://x.com', 'file:///c:/x', 'mailto'])).toBeNull();
    expect(findMailtoArg([])).toBeNull();
  });
  it('rejects control characters and huge values', () => {
    expect(findMailtoArg(['mailto:a@b.com\r\nBcc: evil@x.com'])).toBeNull();
    expect(findMailtoArg([`mailto:${'a'.repeat(9000)}@b.com`])).toBeNull();
  });
});

describe('mayRegisterWithWindows', () => {
  it('only an installed Letterdock with its normal data folder', () => {
    expect(mayRegisterWithWindows({ isPackaged: true, dataDirOverride: undefined })).toBe(true);
    expect(mayRegisterWithWindows({ isPackaged: true, dataDirOverride: 'C:\\Temp\\test' })).toBe(false);
    expect(mayRegisterWithWindows({ isPackaged: false, dataDirOverride: undefined })).toBe(false);
  });
});

describe('computeMailtoStatus', () => {
  const base = { registeredCommand: true, currentHandlerName: 'Letterdock', appName: 'Letterdock' };
  it('is never registered in dev runs', () => {
    expect(computeMailtoStatus({ ...base, isPackaged: false })).toEqual({ registered: false });
  });
  it('reports registration and default', () => {
    expect(computeMailtoStatus({ ...base, isPackaged: true })).toEqual({
      registered: true,
      isDefault: true,
    });
    expect(
      computeMailtoStatus({ ...base, isPackaged: true, currentHandlerName: 'Outlook' }),
    ).toEqual({ registered: true, isDefault: false });
    expect(computeMailtoStatus({ ...base, isPackaged: true, currentHandlerName: '' })).toEqual({
      registered: true,
      isDefault: false,
    });
  });
  it('uses a fixed settings address', () => {
    expect(DEFAULT_APPS_URI).toBe('ms-settings:defaultapps');
  });
});

describe('message window helpers', () => {
  it('builds the hash', () => {
    expect(viewerHash(42)).toBe('msg=42');
  });
});

describe('print scale for wide emails', () => {
  it('scales a fixed 1000 px statement down to the page', () => {
    expect(printScale('<table width="1000" style="width:1000px"><tr><td>x</td></tr></table>')).toBe(0.64);
  });
  it('leaves normal emails alone', () => {
    expect(printScale('<table width="600"><tr><td>x</td></tr></table>')).toBe(1);
    expect(printScale('<table width="100%" style="width:100%"></table>')).toBe(1);
    expect(printScale('<p>Hello</p>')).toBe(1);
    expect(printScale('<div style="max-width:1000px"><p>x</p></div>')).toBe(1);
    expect(printScale('<div style="min-width:900px"></div>')).toBe(1);
    expect(printScale('<img src="x" width="1200">')).toBe(1);
  });
  it('writes the zoom into the printed body only when needed', () => {
    const base = { subject: 's', from: null, to: [], cc: [], date: 0, text: '' };
    expect(buildPrintDocument({ ...base, bodyHtml: '<table width="1200"></table>' })).toContain('style="zoom:0.53"');
    expect(buildPrintDocument({ ...base, bodyHtml: '<p>Hi</p>' })).not.toContain('zoom:');
  });
});

describe('printText', () => {
  it('takes the text part, else the words of the HTML, with cells apart', () => {
    expect(printText({ text: 'a', html: '<p>b</p>' })).toBe('a');
    expect(printText({ text: null, html: null })).toBe('');
    expect(printText({ text: null, html: '<table><tr><td>store opens</td><td>nine</td></tr><tr><td>auto&#8203;mobile</td></tr></table>' })).toBe('store opens nine\nautomobile');
  });
  it('mail with endless nesting: the part before it, a note, and no long wait', () => {
    const t = performance.now();
    const text = printText({ text: null, html: `<p>First line</p>${'<li><td>'.repeat(131_072)}` });
    expect(performance.now() - t).toBeLessThan(3000);
    expect(text).toMatch(/^First line[\s\S]*\[The rest of this message can not be printed\.\]$/);
  });
  it('mail that the library can not convert: all words, without the numbers of a list', () => {
    expect(printText({ text: null, html: '<p>Caf&eacute;</p><ol type=I start=10000><li>one<li>two</ol><p>end</p>' })).toMatch(/^Café\s+\* one\s+\* two\s+end$/);
    expect(printText({ text: null, html: '<style>p{}</style><p>a<b>b</b></p><constructor x="1">c</constructor><table><tr><td>d</td><td>e</td></table>' })).toMatch(/^ab\s+c\s+d e$/);
    const t = performance.now();
    for (const piece of ['<constructor ', '<constructor>x', '<dl <', '</x']) printText({ text: null, html: `<constructor>x</constructor>${piece.repeat(80_000)}` });
    expect(performance.now() - t).toBeLessThan(4000);
  });
  it.each([
    ['a tag in a comment', '<!-- <foo -->kept end', 'kept end'],
    ['a comment that never ends', 'kept<!-- <b>x', 'kept'],
    ['an empty comment', '<!-->kept', 'kept'],
    ['a comment in a word', 'ke<!-- > -->pt', 'kept'],
    ['the start of a comment in an attribute', '<a title="<!--">kept</a> end', 'kept end'],
    ['the start of a comment in a style', '<style>/* <!-- <foo */</style>kept', 'kept'],
    ['a > in an attribute', '<foo a="a>b">kept</foo> end', 'kept end'],
    ['quotes that never end', '<foo a="x>kept', 'kept'],
  ])('mail that the library can not convert, with %s', (_name, html, want) => {
    expect(printText({ text: null, html: `<ol type=i start=10000><li>one</ol>${html}` }).split(/\s+/).join(' ')).toBe(` * one ${want}`);
  });
  it('the same, with 2 MB of things that never end', () => {
    for (const piece of ['<!--', '<foo ', '<foo a="', "<foo a='x' ", '<foo a=', '<foo a= "x"', '<style', '<style>', '<script></script', '<b a="<!--', '<a ']) {
      const html = `<constructor>x</constructor>${piece.repeat(Math.ceil((2 * 1024 * 1024) / piece.length))}`;
      const t = performance.now();
      expect(printText({ text: null, html }), piece).toMatch(/^\s*x/);
      expect(performance.now() - t, piece).toBeLessThan(2500);
    }
  });
  it('very long HTML: the first 2 MB and a note', () => {
    const text = printText({ text: null, html: `<p>First line</p>${'<p>Some more words.</p>'.repeat(130_000)}` });
    expect(text).toMatch(/^First line[\s\S]*\[The rest of this message can not be printed\.\]$/);
    expect(text.length).toBeLessThan(2 * 1024 * 1024);
    expect(printText({ text: null, html: `<constructor>x</constructor>${'<p>Some more words.</p>'.repeat(130_000)}` })).toMatch(/can not be printed\.\]$/);
    expect(printText({ text: null, html: `<p>${'word '.repeat(300_000)}</p>` })).not.toContain('can not be printed');
  });
});

describe('softBreakText (print)', () => {
  const url = 'https://example.com/' + 'a'.repeat(60);
  it('adds break points into long unbroken text, keeps the text the same', () => {
    const out = softBreakText('<p>' + url + '</p>');
    expect(out).toContain('<wbr>');
    expect(out.replace(/<wbr>/g, '')).toBe('<p>' + url + '</p>');
  });
  it('leaves short words, style, pre and tags alone, and never splits an entity', () => {
    expect(softBreakText('<p>short words only</p>')).toBe('<p>short words only</p>');
    const css = '<style>a{color:red;margin:0;padding:0;border:1px solid #000}</style>';
    expect(softBreakText(css)).toBe(css);
    const pre = '<pre>' + 'x'.repeat(80) + '</pre>';
    expect(softBreakText(pre)).toBe(pre);
    const amp = softBreakText('<p>' + 'a&amp;b'.repeat(12) + '</p>');
    expect(amp).not.toMatch(/&[^;<]*<wbr>/);
  });
});

describe('print document', () => {
  const input = {
    subject: 'Hello <b>there</b>',
    from: { name: 'Eve "<script>"', address: 'eve@x.com' },
    to: [{ address: 'me@x.com' }],
    cc: [],
    date: Date.UTC(2026, 9, 8, 12, 0),
    bodyHtml: null,
    text: 'Line 1 <img src=x onerror=alert(1)>\nLine 2',
  };
  it('escapes header values and text bodies', () => {
    const doc = buildPrintDocument(input);
    expect(doc).not.toMatch(/<b>there/);
    expect(doc).toContain('Hello &lt;b&gt;there&lt;/b&gt;');
    expect(doc).toContain('Eve &quot;&lt;script&gt;&quot; &lt;eve@x.com&gt;');
    expect(doc).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(doc).not.toMatch(/<img/);
  });
  it('carries a strict CSP first, no script, light colors', () => {
    const doc = buildPrintDocument({ ...input, bodyHtml: '<p>Hi</p>' });
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<body>'));
    expect(PRINT_CSP).toContain("default-src 'none'");
    expect(PRINT_CSP).toContain("script-src 'none'");
    expect(PRINT_CSP).toContain('img-src data: letterdock-img:');
    expect(PRINT_CSP).not.toMatch(/https?:/);
    expect(doc).toContain('color-scheme:light');
    expect(doc).toContain('background:#fff!important');
    expect(doc).not.toMatch(/<script/i);
  });
  it('strips tags that must never print, even from "sanitized" input', () => {
    const dirty =
      '<p>ok</p><script>alert(1)</script><iframe src="https://evil"></iframe><meta http-equiv="refresh" content="0;url=https://evil"><base href="https://evil/"><link rel="stylesheet" href="https://evil/x.css"><SCRIPT >x</SCRIPT ><form action="x"><input></form>';
    const clean = stripDangerousTags(dirty);
    expect(clean).toContain('<p>ok</p>');
    expect(clean).not.toMatch(/script|iframe|meta|base|link|form/i);
    const doc = buildPrintDocument({ ...input, bodyHtml: dirty });
    expect(doc).not.toMatch(/evil/);
  });
  it('prints Bcc only when known, and lists attachments as text', () => {
    const none = buildPrintDocument({ ...input, bodyHtml: '<p>x</p>' });
    expect(none).not.toContain('Bcc');
    expect(none).not.toContain('Attachments');
    const doc = buildPrintDocument({
      ...input,
      bodyHtml: '<p>x</p>',
      bcc: [{ name: 'Sec', address: 'sec@x.com' }],
      attachments: [
        { filename: 'budget <q4>.pdf', size: 245_760 },
        { filename: null, size: 900 },
      ],
    });
    expect(doc).toContain('<th>Bcc</th><td>Sec &lt;sec@x.com&gt;</td>');
    expect(doc).toContain('<b>Attachments (2):</b> budget &lt;q4&gt;.pdf (240 KB), (no name) (900 B)');
  });
  it('formats the date and sizes the way the design says', () => {
    const d = new Date(2026, 9, 5, 10, 42).getTime(); // local time
    expect(fmtDate(d)).toBe('Monday, 5 October 2026, 10:42');
    expect(fmtSize(18 * 1024)).toBe('18 KB');
    expect(fmtSize(2.5 * 1024 * 1024)).toBe('2.5 MB');
  });
  it('keeps letterdock-img images', () => {
    const doc = buildPrintDocument({
      ...input,
      bodyHtml: '<img src="letterdock-img://i/aHR0cHM6Ly94">',
    });
    expect(doc).toContain('letterdock-img://i/aHR0cHM6Ly94');
  });
});

describe('new IPC channels', () => {
  it('validates their payloads', () => {
    expect(schemas['message.openWindow'].safeParse({ messageId: 5 }).success).toBe(true);
    expect(schemas['message.openWindow'].safeParse({ messageId: -1 }).success).toBe(false);
    expect(schemas['message.print'].safeParse({ messageId: 5, bodyHtml: '<p>x</p>' }).success).toBe(true);
    expect(schemas['message.print'].safeParse({ messageId: 5, bodyHtml: 5 }).success).toBe(false);
    expect(schemas['contacts.suggest'].safeParse({ query: 'an', limit: 8 }).success).toBe(true);
    expect(schemas['contacts.suggest'].safeParse({ query: 'an', limit: 500 }).success).toBe(false);
    expect(schemas['contacts.suggest'].safeParse({ limit: 5 }).success).toBe(false);
    expect(schemas['contacts.forget'].safeParse({ address: 'a@b.com' }).success).toBe(true);
    expect(schemas['contacts.forget'].safeParse({ address: '' }).success).toBe(false);
    expect(schemas['app.mailtoStatus'].safeParse(undefined).success).toBe(true);
    expect(schemas['app.openDefaultAppsSettings'].safeParse(undefined).success).toBe(true);
  });
  it('routes them to the right process', () => {
    for (const c of ['message.openWindow', 'message.print', 'app.mailtoStatus', 'app.openDefaultAppsSettings']) {
      expect(isMainChannel(c), c).toBe(true);
    }
    for (const c of ['contacts.suggest', 'contacts.forget']) expect(isMainChannel(c), c).toBe(false);
  });
});
