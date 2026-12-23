// @vitest-environment jsdom
// Links in a message: which addresses survive, what the line at the bottom shows, and when the app asks first.
import { afterEach, describe, expect, it } from 'vitest';
import { ownerDomain, sameOwner } from '../../src/shared/domains';
import { decodePunycode, displayHost, hostInText, isLinkMismatch, linkTargetText, safeHref } from '../../src/renderer/src/lib/links';
import { hideLinkTarget, showLinkTarget, watchLinks } from '../../src/renderer/src/lib/linkLine';
import { sanitizeEmailHtml } from '../../src/renderer/src/lib/sanitize';

/** The technical (xn--) form, as the browser makes it. */
const ascii = (host: string): string => new URL(`https://${host}/`).hostname;

describe('addresses that may stay in a message', () => {
  it('keeps web and email addresses, and completes only //host', () => {
    expect(safeHref(' https://a.example/x?y=1#z ')).toBe('https://a.example/x?y=1#z');
    expect(safeHref('HTTP://A.example')).toBe('HTTP://A.example');
    expect(safeHref('mailto:a@b.co?subject=x')).toBe('mailto:a@b.co?subject=x');
    expect(safeHref('//cdn.example/x')).toBe('https://cdn.example/x');
    expect(safeHref('\\\\server\\share')).toBe('https://server\\share'); // never a Windows network path
    expect(safeHref('ht\ntps://a.example/')).toBe('https://a.example/');
    expect(safeHref('www.shop.it')).toBe('https://www.shop.it');
    expect(safeHref(' WWW.Shop.it/a?b=1 ')).toBe('https://WWW.Shop.it/a?b=1');
  });
  it('drops everything else', () => {
    for (const bad of [
      'file:///C:/x.txt',
      'file://other.example/share',
      'FILE:\\\\other.example\\share',
      'fi\tle://other.example/x',
      'javascript:x()',
      ' java\nscript:x()',
      'data:text/html,x',
      'smb://other.example/x',
      'some-app:/id',
      'letterdock-img://i/x',
      'tel:+39',
      'ftp://a.example',
      'x.html',
      '/x',
      '../x',
      'www.html',
      'www/x.html',
      'www..it',
      'www.a:b@c.it',
      'shop.it',
      '?a=b',
      '#top',
      '',
      null,
      undefined,
      'https://',
      '//',
    ])
      expect(safeHref(bad), String(bad)).toBeNull();
  });
  it('image maps: a and area get the same treatment', () => {
    const out = sanitizeEmailHtml(
      '<img src="https://a.example/m.png" usemap="#m"><map name="m">' +
        '<area shape="rect" coords="0,0,9,9" href="https://shop.example/sale" alt="Sale">' +
        '<area shape="rect" coords="9,9,18,18" href="file://other.example/share">' +
        '<area shape="default" href="relative/page.html"></map><a href="relative.html">r</a><a href="//cdn.example/x">c</a><p href="x">p</p>',
    );
    for (const html of [out.blocked, out.allowed]) {
      const d = new DOMParser().parseFromString(html, 'text/html');
      expect([...d.querySelectorAll('[href]')].map((e) => [e.tagName, e.getAttribute('href')])).toEqual([
        ['AREA', 'https://shop.example/sale'],
        ['A', 'https://cdn.example/x'],
      ]);
      expect(d.querySelector('area')!.getAttribute('target')).toBe('_blank');
      expect(d.querySelector('img')!.getAttribute('usemap')).toBe('#m');
      expect(d.querySelector('map')!.getAttribute('name')).toBe('m');
    }
  });
});

describe('who owns a host', () => {
  it('knows country endings and services that give every customer a name', () => {
    expect(ownerDomain('click.news.shop.com')).toBe('shop.com');
    expect(ownerDomain('www.shop.co.uk.')).toBe('shop.co.uk');
    expect(ownerDomain('192.168.1.20')).toBe('192.168.1.20');
    expect(sameOwner('mail.comune.it', 'www.comune.it')).toBe(true);
    expect(sameOwner('a.co.uk', 'b.co.uk')).toBe(false);
    expect(sameOwner('anna.github.io', 'bob.github.io')).toBe(false);
    expect(sameOwner('x.blob.core.windows.net', 'y.blob.core.windows.net')).toBe(false);
    expect(sameOwner('', '')).toBe(false);
  });
});

describe('host names in other alphabets', () => {
  it('decodes the technical form like the browser', () => {
    for (const s of ['bücher', 'münchen', '例え', 'правда', 'ελλάδα', '한국어', 'mañana', '點看']) expect(decodePunycode(ascii(s).slice(4))).toBe(s);
    for (const bad of ['!!!', 'a-', '99999999999999', '']) expect(() => decodePunycode(bad)).not.toThrow();
  });
  it('shows a mixed name only in its technical form', () => {
    const fake = ascii('p\u0430ypal.com'); // Cyrillic a
    expect(fake).toMatch(/^xn--/);
    expect(displayHost(fake)).toBe(fake);
    expect(linkTargetText(`https://${fake}/login`)).toBe(`https://${fake}/login`);
    expect(displayHost(ascii('bücher.example'))).toBe('bücher.example (xn--bcher-kva.example)');
    expect(displayHost(ascii('правда.рф'))).toContain('правда.рф (xn--');
    expect(displayHost('example.com')).toBe('example.com');
  });
});

describe('the text of the target line', () => {
  it('shows the whole host, shortens the rest in the middle, and leaves out a fake user name', () => {
    expect(linkTargetText('https://a.example/')).toBe('https://a.example');
    expect(linkTargetText('https://paypal.com@other.example/x')).toBe('https://other.example/x');
    expect(linkTargetText('https://a.example:8443/x')).toBe('https://a.example:8443/x');
    const long = linkTargetText(`https://t.example/${'a'.repeat(300)}END`);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long).toMatch(/^https:\/\/t\.example\/a+…a+END$/);
    const host = `${'sub.'.repeat(40)}other.example`;
    expect(linkTargetText(`https://${host}/${'a'.repeat(100)}`)).toContain(host);
    expect(linkTargetText('mailto:a%40b@c.example?subject=x')).toBe('Email to a@b@c.example');
    expect(linkTargetText('nonsense')).toBe('');
  });
});

describe('text that names another address', () => {
  it('finds addresses, also bare domains, but not file names or product names', () => {
    for (const t of ['paypal.com', 'PayPal.com', ' (paypal.com) ', 'paypal.com/signin', 'pay\u200Bpal.com', '“paypal.com”.', '→ paypal.com'])
      expect(hostInText(t), t).toEqual({ host: 'paypal.com', full: false });
    expect(hostInText('www.bank.co.uk')?.host).toBe('www.bank.co.uk');
    expect(hostInText('https://bank.example/a b c')).toEqual({ host: 'bank.example', full: true });
    for (const t of ['report.pdf', 'Node.js', 'README.md', 'setup.sh', 'ASP.NET', 'e.g.', 'v1.2.3', '10.30', 'Click here', 'anna@paypal.com', 'See paypal.com today', 'St.Gallen', ''])
      expect(hostInText(t), t).toBeNull();
  });
  it('asks when the owner is another one, and not for a tracking host of the same owner', () => {
    expect(isLinkMismatch('paypal.com', 'https://other.example/paypal.com')).toBe(true);
    expect(isLinkMismatch('paypal.com', 'https://paypal.com.other.example/')).toBe(true);
    expect(isLinkMismatch('paypal.com', 'https://paypal.com@other.example/')).toBe(true);
    expect(isLinkMismatch('paypal.com', `https://${ascii('p\u0430ypal.com')}/`)).toBe(true);
    expect(isLinkMismatch('paypal.com', 'mailto:x@other.example')).toBe(true);
    expect(isLinkMismatch('https://paypal.com', 'https://1.2.3.4/')).toBe(true);
    expect(isLinkMismatch('anna.github.io', 'https://bob.github.io/')).toBe(true);
    for (const h of ['https://www.paypal.com/x', 'https://click.e.paypal.com/t?x=1', 'mailto:help@paypal.com']) expect(isLinkMismatch('paypal.com', h), h).toBe(false);
    expect(isLinkMismatch('https://www.shop.co.uk', 'https://news.shop.co.uk/c/1')).toBe(false);
    expect(isLinkMismatch('Click here', 'https://other.example')).toBe(false);
  });
  it('looks behind the link checkers of Microsoft 365 and Google', () => {
    const safe = (u: string) => `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(u)}&data=x`;
    expect(isLinkMismatch('paypal.com', safe('https://www.paypal.com/x'))).toBe(false);
    expect(isLinkMismatch('paypal.com', safe('https://other.example/x'))).toBe(true);
    expect(isLinkMismatch('paypal.com', 'https://www.google.com/url?q=https://paypal.com/&sa=D')).toBe(false);
    expect(isLinkMismatch('paypal.com', 'https://www.google.com/url?q=https://other.example/')).toBe(true);
  });
  it("a confirmed sender may write its own bare name over a link of its mailing service, and nobody else's", () => {
    const esp = 'https://click.mailer.example/abc';
    expect(isLinkMismatch('shop.com', esp, 'news.shop.com')).toBe(false);
    expect(isLinkMismatch('shop.com', esp, null)).toBe(true);
    expect(isLinkMismatch('paypal.com', esp, 'news.shop.com')).toBe(true);
    expect(isLinkMismatch('https://shop.com', esp, 'news.shop.com')).toBe(true);
  });
});

describe('the line at the bottom left', () => {
  const line = () => document.querySelector<HTMLElement>('.linkline');
  afterEach(() => {
    hideLinkTarget();
    document.body.innerHTML = '';
  });
  it('follows the mouse and the keyboard focus over links and picture parts', () => {
    document.body.innerHTML = '<div id="r"><a href="https://a.example/x"><b>t</b></a><map name="m"><area href="https://b.example/"></map><i>no</i></div>';
    const r = document.getElementById('r')!;
    watchLinks(r, () => r);
    const fire = (sel: string, type: string, init: MouseEventInit = {}) => r.querySelector(sel)!.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init }));
    fire('b', 'mouseover');
    expect(line()!.hidden).toBe(false);
    expect(line()!.textContent).toBe('https://a.example/x');
    fire('area', 'mouseover');
    expect(line()!.textContent).toBe('https://b.example');
    fire('i', 'mouseover');
    expect(line()!.hidden).toBe(true);
    fire('b', 'mouseover');
    fire('b', 'mouseout', { relatedTarget: null }); // the mouse left the frame
    expect(line()!.hidden).toBe(true);
    const a = r.querySelector('a')!;
    const focusedBy = (keyboard: boolean) => ((a as { matches: unknown }).matches = (s: string) => keyboard && s === ':focus-visible');
    focusedBy(true);
    a.focus();
    expect(line()!.hidden).toBe(false);
    a.blur();
    expect(line()!.hidden).toBe(true);
    focusedBy(false); // a mouse click
    a.focus();
    expect(line()!.hidden).toBe(true);
  });
  it('an old message that goes away does not hide the line of the new one', () => {
    document.body.innerHTML = '<a id="1" href="https://a.example/"></a><a id="2" href="https://b.example/"></a>';
    const [a, b] = [...document.querySelectorAll('a')];
    showLinkTarget(a!, a!.href, null);
    showLinkTarget(b!, b!.href, null);
    hideLinkTarget(a);
    expect(line()!.hidden).toBe(false);
    hideLinkTarget(b);
    expect(line()!.hidden).toBe(true);
  });
});
