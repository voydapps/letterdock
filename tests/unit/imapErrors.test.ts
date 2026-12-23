// What a failed login or connection means: try later, ask for the password, or no connection.
import { describe, expect, it } from 'vitest';
import { AppException } from '../../src/shared/errors';
import { classifyLoginError, isTransientRefusal, mapNetworkError } from '../../src/engine/imap/errors';

/** A refused login as imapflow 2.2 reports it. */
const refused = (text: string, code?: string) =>
  Object.assign(new Error('Command failed'), {
    authenticationFailed: true,
    responseStatus: 'NO',
    responseText: text,
    response: `A3 NO ${code ? `[${code}] ` : ''}${text}`,
    ...(code ? { serverResponseCode: code } : {}),
  });
const withCode = (code: string, message = 'x') => Object.assign(new Error(message), { code });

describe('refused logins', () => {
  it.each([
    ['Too many simultaneous connections. (Failure)', 'ALERT'],
    ['Lookup failed 5b1f17b1804b1-4a182b3daa6mb674013855', undefined],
    ['Temporary authentication failure. [host:2026-11-20 10:00:00]', 'UNAVAILABLE'],
    ['Account exceeded command or bandwidth limits. (Failure)', 'ALERT'],
    ['Server busy', 'INUSE'],
    ['LOGIN failed: temporary problem', 'AUTHENTICATIONFAILED'],
    ['System Error (Failure)', undefined],
    ['Please try again later', undefined],
    ['Maximum number of connections from user+IP exceeded (mail_max_userip_connections=10)', 'LIMIT'],
  ])('%s: try later, not a wrong password', (text, code) => {
    const e = refused(text, code);
    expect(classifyLoginError(e)?.kind).toBe('busy');
    expect(mapNetworkError(e)).toMatchObject({ code: 'SERVER_REJECTED', retryable: true });
  });

  it.each([
    ['Invalid credentials (Failure)', 'AUTHENTICATIONFAILED'],
    ['auth: invalid credentials', undefined],
    ['LOGIN failed.', undefined],
    ['Incorrect username or password. Please try again.', undefined],
    ['Login failed, please try again', 'AUTHENTICATIONFAILED'],
    ['Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)', 'ALERT'],
    ['Please log in via your web browser: https://support.google.com/mail/accounts/answer/78754 (Failure)', 'ALERT'],
    ['IMAP access is disabled for your domain. Please contact your domain administrator', 'ALERT'],
  ])('%s: a real refusal', (text, code) => {
    const e = refused(text, code);
    expect(classifyLoginError(e)).toEqual({ kind: 'refused' });
    expect(mapNetworkError(e).code).toBe('AUTH_FAILED');
  });

  it('too many failed logins: stay away for a long time', () => {
    for (const t of ['Too many failed login attempts', 'Too many login attempts, please try again later', 'Too many invalid logins']) {
      expect(classifyLoginError(refused(t))).toEqual({ kind: 'busy', locked: true, waitMs: 15 * 60_000 });
    }
  });

  it.each([
    ['imapflow 2.2', { authenticationFailed: true }],
    ['imapflow 2.3 and newer', {}],
  ])('a throttled Microsoft login (%s) is temporary and keeps the wait the server asked for', (_n, extra) => {
    const e = Object.assign(new Error('Command failed'), {
      code: 'ETHROTTLE',
      responseStatus: 'BAD',
      responseText: 'Request is throttled. Suggested Backoff Time: 92415 milliseconds',
      throttleReset: 92415,
      ...extra,
    });
    expect(classifyLoginError(e)).toEqual({ kind: 'busy', waitMs: 92415 });
    expect(mapNetworkError(e)).toMatchObject({ code: 'SERVER_REJECTED', retryable: true });
  });

  it('a goodbye before the login counts, a lost connection does not', () => {
    const bye = Object.assign(withCode('ClosedAfterConnectTLS', 'Unexpected close'), { reason: 'Too many connections' });
    expect(classifyLoginError(bye)?.kind).toBe('busy');
    expect(mapNetworkError(bye).retryable).toBe(true);
    expect(classifyLoginError(withCode('NoConnection'))).toBeNull();
    const local = Object.assign(new Error('Already logged out'), { authenticationFailed: true });
    expect(classifyLoginError(local)).toBeNull();
    expect(mapNetworkError(local).code).toBe('HOST_UNREACHABLE');
  });

  it('errors that main sends keep their meaning', () => {
    expect(classifyLoginError(new AppException('AUTH_FAILED', 'x'))).toEqual({ kind: 'refused' });
    expect(classifyLoginError(new AppException('OAUTH_REAUTH_REQUIRED', 'x'))).toBeNull();
  });

  it('SMTP: a 4xx answer to the login is temporary, 535 is not', () => {
    const smtp = (responseCode: number, message: string) => Object.assign(new Error(message), { code: 'EAUTH', responseCode, response: message });
    expect(mapNetworkError(smtp(454, 'Invalid login: 454 4.7.0 Temporary authentication failure'), 'smtp').retryable).toBe(true);
    expect(mapNetworkError(smtp(421, 'Invalid login: 421 closing'), 'smtp').retryable).toBe(true);
    expect(mapNetworkError(smtp(535, 'Invalid login: 535 5.7.8 Username and Password not accepted'), 'smtp').code).toBe('AUTH_FAILED');
    expect(
      mapNetworkError(smtp(535, 'Invalid login: 535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant'), 'smtp').code,
    ).toBe('SMTP_AUTH_DISABLED');
  });
});

describe('connection problems', () => {
  it.each([
    ['CONNECT_TIMEOUT', 'Failed to establish connection in required time', 'TIMEOUT'],
    ['GREETING_TIMEOUT', 'Failed to receive greeting from server in required time. Maybe should use TLS?', 'TIMEOUT'],
    ['UPGRADE_TIMEOUT', 'Failed to upgrade connection in required time', 'TIMEOUT'],
    ['ClosedAfterConnectTLS', 'Unexpected close', 'HOST_UNREACHABLE'],
    ['ClosedAfterConnectText', 'Unexpected close', 'HOST_UNREACHABLE'],
    ['EConnectionClosed', 'Connection closed', 'HOST_UNREACHABLE'],
    ['NoConnection', 'pool closed', 'HOST_UNREACHABLE'],
    ['ENOTFOUND', 'getaddrinfo ENOTFOUND imap.example.com', 'HOST_UNREACHABLE'],
  ])('%s is a connection problem, never "something went wrong"', (code, message, want) => {
    expect(mapNetworkError(withCode(code, message))).toMatchObject({ code: want, retryable: true });
  });

  it('certificate problems stay certificate problems', () => {
    expect(mapNetworkError(withCode('CERT_HAS_EXPIRED', 'certificate has expired')).code).toBe('TLS_ERROR');
    expect(mapNetworkError(Object.assign(withCode('ECONNRESET'), { tlsFailed: true })).code).toBe('TLS_ERROR');
  });

  it('refused commands: the known "try later" answers', () => {
    expect(isTransientRefusal({ code: 'UNAVAILABLE' })).toBe(true);
    expect(isTransientRefusal({ text: 'System Error (Failure)' })).toBe(true);
    expect(isTransientRefusal({ text: 'Permission denied' })).toBe(false);
    expect(isTransientRefusal(undefined)).toBe(false);
  });

  it.each([
    'User is authenticated but not connected.', 'Mailbox is locked by another session', 'Unable to lock the mailbox', 'I/O error', 'Input/output error',
    'Temporary problem', 'Please try again later', 'Server busy', 'Internal error occurred', 'Internal server error', 'Operation timed out', 'Backend timeout', 'Request time-out',
  ])('"%s" passes', (text) => {
    expect(isTransientRefusal({ text })).toBe(true);
  });

  it.each(['Account is locked', 'NO FETCH failed', 'Mailbox does not exist', 'Quota exceeded', 'Message blocked by policy', 'You are not connected to this shared folder'])('"%s" does not say so', (text) => {
    expect(isTransientRefusal({ text })).toBe(false);
  });

  it('the code counts more than the text', () => {
    for (const code of ['UNAVAILABLE', 'INUSE', 'SERVERBUG', 'LIMIT', 'THROTTLED', 'inuse']) expect(isTransientRefusal({ code, text: 'Permission denied' })).toBe(true);
    for (const code of ['NOPERM', 'NONEXISTENT', 'TRYCREATE', 'CANNOT', 'ALREADYEXISTS']) expect(isTransientRefusal({ code, text: 'Not now, try again' })).toBe(false);
    expect(isTransientRefusal({ code: 'X-OTHER', text: 'try again' })).toBe(true);
  });
});
