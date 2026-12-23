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

  it('a good result counts only from a trusted server; a bad one counts from anybody', () => {
    const from = 'a@example.com';
    expect(evaluateAuth(ar('dkim=pass header.d=example.com; spf=pass; dmarc=pass'), from, false)).toBe('unknown');
    expect(evaluateAuth(ar('dkim=fail header.d=example.com'), from, false)).toBe('failed');
    expect(evaluateAuth(ar('dkim=pass header.d=evil.test'), from, false)).toBe('failed');
  });

  it('trusts the header only for providers that always write their own on top', () => {
    const acc = (imap: string) => ({ imap: { host: imap } });
    const gmail = acc('imap.gmail.com'); // also a company address on Google Workspace
    const yes = (h: string, imap: string) => expect(authServerTrusted(`${h}; dkim=pass`, acc(imap)), h).toBe(true);
    const no = (h: string, imap: string) => expect(authServerTrusted(`${h}; dkim=pass`, acc(imap)), h).toBe(false);
    yes('mx.google.com', 'imap.gmail.com');
    yes(' MX.Google.com 1', 'imap.gmail.com');
    yes('mx.google.com (a (nested) note; x)', 'imap.gmail.com');
    no('gmail.com', 'imap.gmail.com');
    no('mx.google.com.evil.example', 'imap.gmail.com');
    no('notgoogle.com', 'imap.gmail.com');
    no('(mx.google.com) evil.example', 'imap.gmail.com');
    yes('atlas-production.v2-mail-prod1-ir2.omega.yahoo.com', 'imap.mail.yahoo.com');
    yes('phl-mx-04.messagingengine.com', 'imap.fastmail.com');
    no('gmx.net', 'imap.gmx.com'); // not confirmed that these are always there and on top
    no('dkim-verifier.icloud.com', 'imap.mail.me.com');
    // Any other server may add no header at all: then this one is the sender's, and its name is easy to guess.
    no('mail.example.it', 'mail.example.it');
    no('example.it', 'mail.example.it');
    no('mx.google.com', 'mail.example.it');
    // Microsoft leaves the name out
    const ms = 'spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=shop.com; dkim=pass (signature was verified) header.d=shop.com;dmarc=pass action=none header.from=shop.com;compauth=pass reason=100';
    expect(authServerId(ms)).toBeNull();
    expect(authServerTrusted(ms, acc('outlook.office365.com'))).toBe(true);
    expect(authServerTrusted(ms, acc('mail.example.it'))).toBe(false);
    expect(authServerTrusted(ms, gmail)).toBe(false);
    expect(parseAuthResults(ms).spf).toEqual(['pass']);
    expect(evaluateAuth(ms, 'a@shop.com', true)).toBe('verified');
    expect(authServerTrusted(undefined, gmail)).toBe(false);
    expect(authServerTrusted(ar('dkim=pass'), null)).toBe(false);
  });

  it('text that the sender put into quotes or comments is never a result', () => {
    const inject = 'a;dkim=pass header.d=bank.it;spf=pass;dmarc=pass;';
    for (const h of [
      `spf=pass smtp.mailfrom="${inject}"@evil.example`,
      `spf=pass (google.com: domain of "${inject}"@evil.example designates 1.2.3.4) smtp.mailfrom=x`,
      `spf=pass (domain of "x) ;dkim=pass header.d=bank.it;dmarc=pass ("@evil.example) smtp.mailfrom=x`,
      `spf=pass (a (b;${inject}) c;${inject}) smtp.mailfrom=x`,
      `spf=pass smtp.mailfrom="x\\";${inject}"@evil.example`,
      `spf=pass (note \\) ;${inject}) smtp.mailfrom=x`,
      `spf=pass smtp.mailfrom="open;${inject}`,
      `spf=pass (open;${inject}`,
      `spf=pass x) ;${inject}`,
      'dkim=pass header.d=evil.example header.i="x header.d=bank.it"',
      'dkim=pass header.s=xheader.d=bank.it header.d=evil.example',
    ]) {
      expect(check(ar(h), 'info@bank.it'), h).not.toBe('verified');
      expect(authClearlyFailed(ar(`${h}; dmarc=fail`), 'info@bank.it'), h).toBe(true);
      expect(check(ar(`${h}; dmarc=fail`), 'info@bank.it'), h).toBe('failed');
    }
    // An injected good result does not hide a real bad one.
    expect(authClearlyFailed(ar(`spf=fail smtp.mailfrom="${inject}"@evil.example`), 'info@bank.it')).toBe(true);
    // Ordinary notes and quotes of real servers change nothing.
    for (const h of [
      'dkim=pass header.i=@bank.it header.s=s1 header.b="ab/c="; spf=pass (google.com: domain of b@bank.it designates 1.2.3.4 as permitted sender) smtp.mailfrom=b@bank.it; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=bank.it',
      'dkim=pass reason="2048-bit key; unprotected key" header.d=bank.it',
      'dkim=pass (2048-bit key; unprotected) header.d="bank.it"',
    ])
      expect(check(ar(h), 'info@bank.it'), h).toBe('verified');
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
