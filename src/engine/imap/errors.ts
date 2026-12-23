import type { AppError } from '../../shared/ipc';
import { AppException, isAppError, makeError } from '../../shared/errors';
import { DISK_FULL_TEXT, isDiskFull, noteDbError } from '../db/dbErrors';

const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_PACKET_LENGTH_TOO_LONG',
  'EPROTO',
  'ETLS',
]);

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'EPIPE',
  'ENETDOWN',
  // imapflow: the connection is gone (or was closed before the login)
  'NoConnection',
  'EConnectionClosed',
  'StateLogout',
  'ClosedAfterConnectText',
  'ClosedAfterConnectTLS',
]);

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ETIMEOUT',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED',
  // imapflow
  'CONNECT_TIMEOUT',
  'GREETING_TIMEOUT',
  'UPGRADE_TIMEOUT',
  'LockTimeout',
]);

interface LooseError {
  message?: string;
  code?: string;
  authenticationFailed?: boolean;
  tlsFailed?: boolean;
  responseText?: string;
  response?: unknown;
  responseCode?: number;
  serverResponseCode?: string;
  oauthError?: unknown;
  /** imapflow: the text of the server's BYE when it closed the connection. */
  reason?: unknown;
  /** imapflow ETHROTTLE: how long the server asks us to wait. */
  throttleReset?: number;
}

/** "Try again later" response codes (RFC 5530 and what providers send). */
const TRANSIENT_CODES =
  /^(UNAVAILABLE|SERVERBUG|THROTTLED|LIMIT|INUSE|EXPUNGEISSUED|TRYAGAIN|CONTACTADMIN)$/i;
/** These say clearly that it does not pass, whatever the text is. */
const LASTING_CODES = /^(NOPERM|NONEXISTENT|TRYCREATE|CANNOT|ALREADYEXISTS)$/i;
// ("Not connected" and "locked": what Exchange says about one mailbox for some minutes. Not about an account.)
const TRANSIENT_TEXT =
  /temporar|try again|throttl|too many|unavailable|rate limit|bandwidth|system error|internal (server )?error|server error|busy|authenticated but not connected|mailbox is (currently )?locked|lock (the |this )?mailbox|\b(i\/o|input\/output) error|\btime[ds]?[ -]?out/i;

/** The server refused a command (not a login) for a passing reason: the change must wait, not be undone. */
export function isTransientRefusal(f: { code?: string; text?: string } | undefined): boolean {
  if (!f) return false;
  if (LASTING_CODES.test(f.code ?? '')) return false;
  return TRANSIENT_CODES.test(f.code ?? '') || TRANSIENT_TEXT.test(f.text ?? '');
}

/** "Not now" because of how much we ask, not because of this one change: then everything waits. */
export function isTooMuch(reason: string | undefined): boolean {
  return /throttl|\[limit\]|too many|rate.?limit|bandwidth/i.test(reason ?? '');
}

/** Why a login did not work, when the server answered at all. */
export interface LoginRefusal {
  /** `busy`: says nothing about the password, try later. `refused`: the sign-in was not accepted. */
  kind: 'busy' | 'refused';
  /** The server wants us to stay away at least this long. */
  waitMs?: number;
  /** The server counts failed sign-ins: more tries can lock the account. */
  locked?: boolean;
}

/** After "too many failed logins" we stay away for this long. */
const LOCKED_WAIT_MS = 15 * 60_000;
const MAX_THROTTLE_WAIT_MS = 60 * 60_000;

const BUSY_LOGIN_CODES = /^(UNAVAILABLE|SERVERBUG|THROTTLED|LIMIT|INUSE|TRYAGAIN)$/i;
const LOCKED_LOGIN =
  /too many (failed|bad|invalid|incorrect|unsuccessful|wrong) |too many (\w+ ){0,2}(attempts?|failures)|(login|authentication) (attempts?|rate) (limit )?exceeded/i;
/** Never part of a "wrong password" answer. */
const BUSY_LOGIN =
  /too many|simultaneous|maximum (number of )?(\w+ )?connections|connection limit|lookup failed|temporar|unavailable|throttl|rate.?limit|bandwidth|limits? (was |is |has been )?(exceeded|reached)|exceeded .*limit|\bbusy\b|overload|(system|server|backend|internal) error/i;
/** A clear "no", even when the text goes on with "please try again". */
const REFUSED_CODES = /^(AUTHENTICATIONFAILED|AUTHORIZATIONFAILED|EXPIRED|PRIVACYREQUIRED|CONTACTADMIN|WEBALERT)$/i;
const REFUSED_LOGIN =
  /invalid|incorrect|wrong|\bbad (user|pass|login|cred)|not (accepted|allowed|enabled|authorized)|disabled|application-specific|app password|web ?(browser|login)/i;
const BUSY_LOGIN_WEAK = /try again|later|timed? ?out/i;

/**
 * Did the server refuse a login, and is that about the password? Works for imapflow 2.2 (a throttled
 * login has `authenticationFailed`) and 2.3+ (it only has the code ETHROTTLE). Null when this is not a
 * refused login: no connection, a timeout, a TLS problem, a local error.
 * Only call it for errors of a connection attempt.
 */
export function classifyLoginError(e: unknown, protocol: 'imap' | 'smtp' = 'imap'): LoginRefusal | null {
  const app = e instanceof AppException ? e.appError : isAppError(e) ? e : null;
  if (app) return app.code === 'AUTH_FAILED' ? { kind: 'refused' } : null;
  const err = (e ?? {}) as LooseError;
  if (err.code === 'ETHROTTLE') {
    const wait = Number(err.throttleReset) || 0;
    return { kind: 'busy', ...(wait > 0 ? { waitMs: Math.min(wait, MAX_THROTTLE_WAIT_MS) } : {}) };
  }
  // The server said goodbye before or during the login, for example "Too many connections".
  const bye = typeof err.reason === 'string' ? err.reason : '';
  const refused = err.authenticationFailed === true || err.code === 'EAUTH';
  if (!refused) {
    if (LOCKED_LOGIN.test(bye)) return { kind: 'busy', waitMs: LOCKED_WAIT_MS, locked: true };
    return BUSY_LOGIN.test(bye) ? { kind: 'busy' } : null;
  }
  // imapflow raises this one itself when the connection was already gone: not a refusal.
  if (/already logged out/i.test(err.message ?? '')) return null;
  const code = err.serverResponseCode ?? '';
  const text = `${err.responseText ?? ''} ${typeof err.response === 'string' ? err.response : ''} ${protocol === 'smtp' ? (err.message ?? '') : ''}`;
  if (LOCKED_LOGIN.test(text)) return { kind: 'busy', waitMs: LOCKED_WAIT_MS, locked: true };
  if (BUSY_LOGIN_CODES.test(code) || BUSY_LOGIN.test(text)) return { kind: 'busy' };
  if (protocol === 'smtp' && err.responseCode !== undefined && err.responseCode >= 400 && err.responseCode < 500) {
    return { kind: 'busy' };
  }
  if (REFUSED_CODES.test(code) || REFUSED_LOGIN.test(text)) return { kind: 'refused' };
  return { kind: BUSY_LOGIN_WEAK.test(text) ? 'busy' : 'refused' };
}

/** Normalise any imapflow / nodemailer / node:net error to an AppError. */
export function mapNetworkError(e: unknown, protocol: 'imap' | 'smtp' = 'imap'): AppError {
  if (e instanceof AppException) return e.appError;
  if (isAppError(e)) return e;
  noteDbError(e);
  if (isDiskFull(e)) return makeError('DB_ERROR', DISK_FULL_TEXT, { retryable: true });
  const err = (e ?? {}) as LooseError;
  const code = err.code ?? '';
  // Server reply first (e.g. "[AUTHENTICATIONFAILED] Invalid credentials (Failure)"). Never holds credentials.
  const serverReply = [err.serverResponseCode ? `[${err.serverResponseCode}]` : '', err.responseText ?? '']
    .filter(Boolean)
    .join(' ');
  const bye = typeof err.reason === 'string' ? err.reason : '';
  const details = [...new Set([serverReply, bye, err.message, code].filter(Boolean))].join(' | ');
  const text = `${err.message ?? ''} ${err.responseText ?? ''}`.toLowerCase();

  // Codes first: some of these messages would match the text patterns below ("Maybe should use TLS?").
  if (TIMEOUT_CODES.has(code)) {
    return makeError('TIMEOUT', 'The server took too long to answer.', { details });
  }
  // The server is up but does not want us now. Not about the password, and never final.
  if (code === 'ETHROTTLE' || classifyLoginError(e, protocol)?.kind === 'busy') {
    return makeError(
      'SERVER_REJECTED',
      'The mail server is busy or limits connections right now. Try again in a few minutes.',
      { details, retryable: true },
    );
  }
  if ((UNREACHABLE_CODES.has(code) && !err.tlsFailed) || /^already logged out$/i.test(err.message ?? '')) {
    return makeError(
      'HOST_UNREACHABLE',
      'Could not reach the mail server. Check the address and your internet connection.',
      { details },
    );
  }

  if (
    err.authenticationFailed ||
    code === 'EAUTH' ||
    /authenticationfailed|invalid credentials/.test(text)
  ) {
    if (
      protocol === 'smtp' &&
      /smtpclientauthentication is disabled|5\.7\.139|5\.7\.3.*disabled/.test(text)
    ) {
      return makeError(
        'SMTP_AUTH_DISABLED',
        'Sending is turned off for this mailbox by your provider or admin.',
        { details },
      );
    }
    return makeError(
      'AUTH_FAILED',
      'The server did not accept the email address or password. If your provider requires an app password, use that instead.',
      { details },
    );
  }
  if (err.tlsFailed || TLS_CODES.has(code) || /certificate|tls|ssl/.test(text)) {
    return makeError(
      'TLS_ERROR',
      'Could not make a secure connection. The server certificate may be invalid.',
      { details },
    );
  }
  if (/timed? ?out/.test(text)) {
    return makeError('TIMEOUT', 'The server took too long to answer.', { details });
  }
  if (/getaddrinfo|connect econn|socket hang up|connection closed/.test(text)) {
    return makeError(
      'HOST_UNREACHABLE',
      'Could not reach the mail server. Check the address and your internet connection.',
      { details },
    );
  }
  if (/quota|over ?quota|mailbox full/.test(text)) {
    return makeError('QUOTA', 'The mailbox is full.', { details });
  }
  if (err.responseText || err.serverResponseCode || code === 'ENOENT') {
    return makeError(
      'SERVER_REJECTED',
      err.responseText
        ? `The server said: ${err.responseText}`
        : 'The server rejected the request.',
      {
        details,
        retryable: false,
      },
    );
  }
  return makeError('INTERNAL', 'Something went wrong while talking to the mail server.', {
    details: details || String(e),
    retryable: true,
  });
}
