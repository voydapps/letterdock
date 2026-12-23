import { describe, expect, it } from 'vitest';
import {
  authClearlyFailed,
  authServerId,
  authServerTrusted,
  domainAligned,
  evaluateAuth,
  isOneClick,
  parseAuthResults,
  parseListId,
  parseListUnsubscribe,
  parseMailto,
  readListHeaders,
} from '../../src/shared/listUnsubscribe';

describe('readListHeaders', () => {
  const raw = [
    'Authentication-Results: mx.provider.com; dkim=pass header.d=example.com; spf=pass; dmarc=pass',
    'Received: from somewhere',
    'Authentication-Results: forged.example; dkim=fail',
    'From: News <news@example.com>',
    'List-Unsubscribe: <https://example.com/u/1>,',
    '  <mailto:unsub@example.com?subject=remove>',
    'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    'List-Id: "Example News" <news.example.com>',
    'Subject: Hello',
    '',
    'List-Id: <in-the-body.example>',
    '',
  ].join('\r\n');

  it('takes the topmost Authentication-Results and unfolds long values', () => {
    const h = readListHeaders(raw);
    expect(h.ar).toContain('dkim=pass');
    expect(h.ar).not.toContain('forged');
    expect(h.lu).toBe('<https://example.com/u/1>, <mailto:unsub@example.com?subject=remove>');
    expect(h.lup).toBe('List-Unsubscribe=One-Click');
    expect(h.lid).toBe('"Example News" <news.example.com>');
  });

  it('works on bytes and on a message with no list headers', () => {
    expect(readListHeaders(new TextEncoder().encode('Subject: x\r\n\r\nbody'))).toEqual({});
  });
});

describe('parseListUnsubscribe', () => {
  it('reads https and mailto items and ignores everything else', () => {
    const p = parseListUnsubscribe(
      '<http://insecure.example/u>, <https://example.com/u?id=1>, <mailto:a@example.com?subject=Unsubscribe%20me&body=Please>, <javascript:alert(1)>, <ftp://x>',
    );
    expect(p.https).toEqual(['https://example.com/u?id=1']);
    expect(p.mailto).toEqual([{ address: 'a@example.com', subject: 'Unsubscribe me', body: 'Please' }]);
  });

  it('refuses https links with a user name and mailto links with a bad address', () => {
    const p = parseListUnsubscribe('<https://user:pw@example.com/u>, <mailto:not an address>');
    expect(p.https).toEqual([]);
    expect(p.mailto).toEqual([]);
    expect(parseListUnsubscribe(undefined)).toEqual({ https: [], mailto: [] });
  });

  it('uses "unsubscribe" when the mailto link has no subject and drops header injection', () => {
    expect(parseMailto('mailto:a@example.com')?.subject).toBe('unsubscribe');
    const m = parseMailto('mailto:a@example.com?subject=x%0D%0ABcc:%20evil@example.com&cc=evil@example.com');
    expect(m?.subject).toBe('x Bcc: evil@example.com');
    expect(m?.address).toBe('a@example.com');
  });
});

describe('isOneClick / parseListId', () => {
  it('recognizes the RFC 8058 value', () => {
    expect(isOneClick('List-Unsubscribe=One-Click')).toBe(true);
    expect(isOneClick('list-unsubscribe=one-click')).toBe(true);
    expect(isOneClick('something=else')).toBe(false);
    expect(isOneClick(undefined)).toBe(false);
  });

  it('reads the list id and the readable name', () => {
    expect(parseListId('"Example News" <News.Example.com>')).toEqual({ id: 'news.example.com', name: 'Example News' });
    expect(parseListId('<x.example>')).toEqual({ id: 'x.example', name: null });
    expect(parseListId('')).toBeNull();
  });
});

describe('sender check (Authentication-Results)', () => {
  const ar = (s: string) => `mx.google.com; ${s}`;
  /** The header comes from the account's own server. */
  const check = (header: string | undefined, from: string) => evaluateAuth(header, from, true);

  it('is verified with a matching dkim domain, or spf together with dmarc', () => {
    expect(check(ar('dkim=pass header.d=example.com'), 'news@example.com')).toBe('verified');
    // a parent domain of the From domain counts
    expect(check(ar('dkim=pass header.i=@example.com'), 'news@mail.example.com')).toBe('verified');
    expect(check(ar('spf=pass smtp.mailfrom=bounce.esp.net; dmarc=pass header.from=brand.com'), 'a@brand.com')).toBe('verified');
    // one of two signatures matches
    expect(
      check(ar('dkim=pass header.d=esp.net; dkim=pass header.d=brand.com'), 'a@brand.com'),
    ).toBe('verified');
  });

  it('is unknown without a header or without dkim / spf results', () => {
    expect(check(undefined, 'a@b.com')).toBe('unknown');
    expect(check('', 'a@b.com')).toBe('unknown');
    expect(check('mx.example; none', 'a@b.com')).toBe('unknown');
    expect(check(ar('dmarc=pass'), 'a@b.com')).toBe('unknown');
    expect(check(ar('dkim=none; spf=neutral'), 'a@b.com')).toBe('unknown');
  });

  it('is failed on a fail result or a signing domain that is not the sender', () => {
    expect(check(ar('dkim=fail header.d=example.com'), 'a@example.com')).toBe('failed');
    expect(check(ar('dkim=pass header.d=example.com; spf=fail'), 'a@example.com')).toBe('failed');
    expect(check(ar('spf=pass; dmarc=fail'), 'a@example.com')).toBe('failed');
    expect(check(ar('dkim=pass header.d=example.com; spf=pass; dmarc=fail'), 'a@example.com')).toBe('failed');
    // forwarded mail: spf fails, but dmarc says the signature is the sender's
    expect(check(ar('dkim=pass header.d=example.com; spf=fail; dmarc=pass'), 'a@example.com')).toBe('verified');
    // signed by somebody else, nothing else vouches for the sender
    expect(check(ar('dkim=pass header.d=evil.test'), 'a@example.com')).toBe('failed');
    // a child domain cannot sign for its parent
    expect(check(ar('dkim=pass header.d=mail.example.com'), 'a@example.com')).toBe('failed');
  });

  it('parses several results and domains', () => {
    const r = parseAuthResults(ar('dkim=pass header.d=A.com; dkim=fail header.i=@b.com; spf=softfail; dmarc=pass'));
    expect(r.dkim).toEqual([
      { verdict: 'pass', domain: 'a.com' },
      { verdict: 'fail', domain: 'b.com' },
    ]);
    expect(r.spf).toEqual(['other']);
    expect(r.dmarc).toEqual(['pass']);
    expect(domainAligned('example.com', 'news.example.com')).toBe(true);
    expect(domainAligned('xample.com', 'news.example.com')).toBe(false);
  });

  it('a good result counts only from the server of the account; a bad one counts from anybody', () => {
    const from = 'a@example.com';
    expect(evaluateAuth(ar('dkim=pass header.d=example.com; spf=pass; dmarc=pass'), from, false)).toBe('unknown');
    expect(evaluateAuth(ar('dkim=fail header.d=example.com'), from, false)).toBe('failed');
    expect(evaluateAuth(ar('dkim=pass header.d=evil.test'), from, false)).toBe('failed');
  });

  it('knows which server writes the header for an account', () => {
    const acc = (email: string, imap: string, smtp = imap) => ({ email, imap: { host: imap }, smtp: { host: smtp } });
    const gmail = acc('me@gmail.com', 'imap.gmail.com', 'smtp.gmail.com');
    const workspace = acc('me@mycompany.it', 'imap.gmail.com', 'smtp.gmail.com');
    const outlook = acc('me@outlook.com', 'outlook.office365.com');
    const own = acc('me@example.it', 'mail.example.it', 'smtp.example.it');
    const hosted = acc('me@example.it', 'imap.hoster.net', 'smtp.hoster.net');
    const yes = (h: string, a: typeof own) => expect(authServerTrusted(`${h}; dkim=pass`, a), h).toBe(true);
    const no = (h: string, a: typeof own) => expect(authServerTrusted(`${h}; dkim=pass`, a), h).toBe(false);
    yes('mx.google.com', gmail);
    yes(' MX.Google.com 1', gmail);
    yes('mx.google.com', workspace);
    no('mx.google.com', own);
    no('gmail.com', gmail);
    no('mx.google.com.evil.example', gmail);
    no('notgoogle.com', gmail);
    no('mycompany.it', workspace); // the mail is received by Google, not by the company's own server
    yes('mail.example.it', own);
    yes('mx2.example.it (amavisd)', own);
    yes('example.it', own);
    no('mail.other.it', own);
    no('vps1234', own);
    yes('mx7.hoster.net', hosted);
    yes('atlas-production.v2-mail-prod1-ir2.omega.yahoo.com', acc('me@yahoo.it', 'imap.mail.yahoo.com'));
    yes('phl-mx-04.messagingengine.com', acc('me@fastmail.com', 'imap.fastmail.com'));
    yes('gmx.net', acc('me@gmx.de', 'imap.gmx.com'));
    yes('dkim-verifier.icloud.com', acc('me@icloud.com', 'imap.mail.me.com'));
    // Microsoft leaves the name out
    const ms = 'spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=shop.com; dkim=pass (signature was verified) header.d=shop.com;dmarc=pass action=none header.from=shop.com;compauth=pass reason=100';
    expect(authServerId(ms)).toBeNull();
    expect(authServerTrusted(ms, outlook)).toBe(true);
    expect(authServerTrusted(ms, own)).toBe(false);
    expect(parseAuthResults(ms).spf).toEqual(['pass']);
    expect(evaluateAuth(ms, 'a@shop.com', true)).toBe('verified');
    expect(authServerTrusted(undefined, gmail)).toBe(false);
    expect(authServerTrusted(ar('dkim=pass'), null)).toBe(false);
  });

  it('is clear about a wrong sender only when the results are clear', () => {
    const bad = (s: string) => authClearlyFailed(ar(s), 'a@example.com');
    expect(bad('dkim=pass header.d=example.com; spf=pass; dmarc=fail')).toBe(true);
    expect(bad('dkim=fail header.d=example.com; spf=pass')).toBe(true);
    expect(bad('spf=fail')).toBe(true);
    expect(bad('spf=fail; dkim=pass header.d=example.com')).toBe(false);
    expect(bad('spf=fail; dkim=fail; dmarc=pass')).toBe(false);
    expect(bad('dkim=pass header.d=mailer.test; spf=pass')).toBe(false); // a mailing service: common, not clear
    expect(bad('dkim=fail header.d=list.test; spf=pass')).toBe(false);
    expect(bad('spf=softfail; dkim=none')).toBe(false);
    expect(authClearlyFailed(undefined, 'a@example.com')).toBe(false);
  });
});
