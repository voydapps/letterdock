// Pure helpers for the Unsubscribe feature (DESIGN-SPEC 3.13.1). No node / electron imports.
// Reads List-Unsubscribe (RFC 2369), List-Unsubscribe-Post (RFC 8058), List-Id (RFC 2919) and the
// topmost Authentication-Results header (RFC 8601), and decides what the user may do.
import { cleanHost, ownerDomain } from './domains';
import type { UnsubscribeAuth } from './ipc';

/** The headers we keep from a message (raw, unfolded). Stored as JSON next to the body. */
export interface ListHeaders {
  /** List-Unsubscribe */
  lu?: string;
  /** List-Unsubscribe-Post */
  lup?: string;
  /** List-Id */
  lid?: string;
  /**
   * The FIRST (topmost) Authentication-Results header. Lower ones can be forged by the sender. The first one can be
   * forged too when the receiving server adds none, so its server name is checked (authServerTrusted).
   */
  ar?: string;
}

const WANTED = new Map<string, keyof ListHeaders>([
  ['list-unsubscribe', 'lu'],
  ['list-unsubscribe-post', 'lup'],
  ['list-id', 'lid'],
  ['authentication-results', 'ar'],
]);

/**
 * Reads the four headers we need from a raw message (or just its header part). Folded lines are
 * unfolded. For each name only the first occurrence is kept, which for Authentication-Results is the
 * topmost one, the one added by the user's own mail provider.
 */
export function readListHeaders(source: Uint8Array | string): ListHeaders {
  const text = typeof source === 'string' ? source : new TextDecoder('latin1').decode(source);
  let end = text.search(/\r?\n\r?\n/);
  if (end < 0) end = text.length;
  const lines = text.slice(0, end).split(/\r?\n/);
  const out: ListHeaders = {};
  let key: keyof ListHeaders | null = null;
  let cur = '';
  const flush = () => {
    if (key && out[key] === undefined) out[key] = cur.trim();
    key = null;
  };
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      if (key) cur += ' ' + line.trim();
      continue;
    }
    flush();
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    const k = WANTED.get(name);
    if (k) {
      key = k;
      cur = line.slice(i + 1);
    }
  }
  flush();
  return out;
}

export interface ParsedListUnsubscribe {
  /** https URLs, in the order given. */
  https: string[];
  mailto: { address: string; subject: string; body: string }[];
}

/** Every `<...>` item of a List-Unsubscribe value. Only https and mailto are usable. */
export function parseListUnsubscribe(value: string | undefined): ParsedListUnsubscribe {
  const out: ParsedListUnsubscribe = { https: [], mailto: [] };
  if (!value) return out;
  for (const m of value.matchAll(/<([^<>]{1,2000})>/g)) {
    const raw = m[1]!.trim();
    if (/^https:\/\//i.test(raw)) {
      try {
        const u = new URL(raw);
        if (u.protocol === 'https:' && u.hostname && !u.username && !u.password) out.https.push(u.toString());
      } catch {
        /* not a URL: ignore */
      }
    } else if (/^mailto:/i.test(raw)) {
      const mt = parseMailto(raw);
      if (mt) out.mailto.push(mt);
    }
  }
  return out;
}

const SIMPLE_ADDRESS = /^[^\s@<>,;"()]+@[^\s@<>,;"()]+\.[^\s@<>,;"()]+$/;

export function parseMailto(raw: string): { address: string; subject: string; body: string } | null {
  const rest = raw.replace(/^mailto:/i, '');
  const q = rest.indexOf('?');
  const addrPart = q >= 0 ? rest.slice(0, q) : rest;
  let address: string;
  try {
    address = decodeURIComponent(addrPart).trim();
  } catch {
    return null;
  }
  if (!SIMPLE_ADDRESS.test(address)) return null;
  let subject = '';
  let body = '';
  if (q >= 0) {
    for (const part of rest.slice(q + 1).split('&')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const k = part.slice(0, eq).toLowerCase();
      let v: string;
      try {
        v = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' '));
      } catch {
        continue;
      }
      // Header injection and other recipients are not accepted: only subject and body are used.
      if (k === 'subject') subject = v.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
      else if (k === 'body') body = v.slice(0, 2000);
    }
  }
  return { address, subject: subject || 'unsubscribe', body };
}

/** RFC 8058: the sender allows a POST with `List-Unsubscribe=One-Click`. */
export function isOneClick(post: string | undefined): boolean {
  return !!post && /(^|[\s;,])List-Unsubscribe\s*=\s*One-Click\b/i.test(post);
}

export interface ListId {
  /** Lower-case list identifier, for example `news.example.com`. */
  id: string;
  /** The readable phrase before it, if any. */
  name: string | null;
}

export function parseListId(value: string | undefined): ListId | null {
  if (!value) return null;
  const m = /<([^<>]{1,255})>/.exec(value);
  const id = (m ? m[1]! : value).trim().toLowerCase();
  if (!id) return null;
  let name: string | null = null;
  if (m) {
    const phrase = value.slice(0, m.index).trim().replace(/^"(.*)"$/, '$1').trim();
    if (phrase) name = phrase.slice(0, 200);
  }
  return { id, name };
}

type Verdict = 'pass' | 'fail' | 'other';

function verdict(v: string): Verdict {
  const w = v.toLowerCase();
  if (w === 'pass') return 'pass';
  if (w === 'fail') return 'fail';
  return 'other';
}

export interface AuthResults {
  dkim: { verdict: Verdict; domain: string | null }[];
  spf: Verdict[];
  dmarc: Verdict[];
  /** Text of the sender inside the header looks like results. Good results of such a header do not count. */
  suspicious: boolean;
}

/** Results or signing domains written inside a quoted text: no server does that, a sender may try. */
const LOOKS_LIKE_RESULT = /(?:dkim|spf|dmarc|arc|compauth|header\.[a-z]+)\s*=/i;

/**
 * Takes comments and quoted texts out of the header, because the sender chooses part of them (the address in
 * `smtp.mailfrom="a;dkim=pass"@evil.example`, or in a comment). A quoted simple word stays without its quotes. Quotes
 * inside a comment are read as quotes too: a bracket in them could otherwise end the comment early.
 */
function stripFreeText(value: string): { text: string; suspicious: boolean } {
  let text = '';
  let suspicious = false;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === '\\') {
      i++;
      if (depth === 0) text += '_';
    } else if (c === '"') {
      let inner = '';
      for (i++; i < value.length && value[i] !== '"'; i++) {
        if (value[i] === '\\') i++;
        inner += value[i] ?? '';
      }
      if (i >= value.length || LOOKS_LIKE_RESULT.test(inner) || (depth > 0 && /[()]/.test(inner))) suspicious = true;
      if (depth === 0) text += /^[\w.@-]*$/.test(inner) ? inner : '_';
    } else if (c === '(') {
      depth++;
    } else if (c === ')') {
      if (depth === 0) suspicious = true;
      else if (--depth === 0) text += ' ';
    } else if (depth === 0) text += c;
  }
  return { text, suspicious: suspicious || depth > 0 };
}

const STARTS_WITH_RESULT = /^\s*(dkim|spf|dmarc|compauth|arc|auth)\s*=/i;

/** Reads the dkim / spf / dmarc results of ONE Authentication-Results value. */
export function parseAuthResults(value: string | undefined): AuthResults {
  const out: AuthResults = { dkim: [], spf: [], dmarc: [], suspicious: false };
  if (!value) return out;
  const { text, suspicious } = stripFreeText(value);
  out.suspicious = suspicious;
  // The first part (before the first ;) is the server name. Each later part is one method result.
  // Microsoft leaves the server name out and starts with a result.
  const all = text.split(';');
  const parts = STARTS_WITH_RESULT.test(text) ? all : all.slice(1);
  for (const part of parts) {
    const m = /^\s*(dkim|spf|dmarc)\s*=\s*([a-z]+)/i.exec(part);
    if (!m) continue;
    const method = m[1]!.toLowerCase();
    const v = verdict(m[2]!);
    if (method === 'spf') out.spf.push(v);
    else if (method === 'dmarc') out.dmarc.push(v);
    else {
      let domain: string | null = null;
      const d = /(?:^|\s)header\.d\s*=\s*([^\s;]+)/i.exec(part);
      const i = /(?:^|\s)header\.i\s*=\s*([^\s;]+)/i.exec(part);
      const raw = d?.[1] ?? i?.[1];
      if (raw) domain = raw.replace(/^.*@/, '').toLowerCase();
      out.dkim.push({ verdict: v, domain });
    }
  }
  if (suspicious) {
    // An open quote or bracket can swallow the rest of the header. A bad result in there still counts: a sender who
    // writes one himself only harms himself.
    for (const m of value.matchAll(/(?:^|[\s;(")])(dkim|spf|dmarc)\s*=\s*fail\b/gi)) {
      const method = m[1]!.toLowerCase();
      if (method === 'spf') out.spf.push('fail');
      else if (method === 'dmarc') out.dmarc.push('fail');
      else out.dkim.push({ verdict: 'fail', domain: null });
    }
  }
  return out;
}

/** The signing domain is the From domain or one of its parents (`example.com` for `news.example.com`). */
export function domainAligned(signing: string, fromDomain: string): boolean {
  const s = signing.toLowerCase();
  const f = fromDomain.toLowerCase();
  return s === f || f.endsWith('.' + s);
}

/** The name of the server that wrote the header (RFC 8601 "authserv-id"), or null when it is left out. */
export function authServerId(value: string): string | null {
  const { text } = stripFreeText(value);
  if (STARTS_WITH_RESULT.test(text)) return null;
  const id = cleanHost(text.split(';')[0]!.trim().split(/\s+/)[0] ?? '');
  return id || null;
}

const MICROSOFT = ['outlook.com', 'office365.com', 'microsoft.com', 'hotmail.com'];
/**
 * Names that providers write into the header, by the owner of the account's incoming server. Only providers known to
 * put their own header on top of every message belong here. iCloud, GMX, mail.com and Zoho are left out: not confirmed.
 */
const PROVIDER_AUTH_SERVERS: Record<string, string[]> = {
  'gmail.com': ['google.com'],
  'office365.com': MICROSOFT,
  'outlook.com': MICROSOFT,
  'yahoo.com': ['yahoo.com'],
  'aol.com': ['yahoo.com', 'aol.com'],
  'fastmail.com': ['messagingengine.com', 'fastmail.com'],
};

/** The account that received the message. */
export interface ReceivingAccount {
  imap: { host: string };
}

/**
 * Was this header written by the server that received the mail for this account? Only for providers that always
 * put their own header on top. Any other server may add none, or only to some mail; then the topmost header is
 * the sender's own, and the name of the server is easy to guess. Nothing in the message tells the two apart, so the
 * answer for such a server is always no.
 */
export function authServerTrusted(value: string | undefined, account: ReceivingAccount | null | undefined): boolean {
  if (!value || !account) return false;
  const names = PROVIDER_AUTH_SERVERS[ownerDomain(account.imap.host)];
  if (!names) return false;
  const id = authServerId(value);
  if (id === null) return names === MICROSOFT;
  return names.some((n) => id === n || id.endsWith('.' + n));
}

function domainOfAddress(address: string | null | undefined): string {
  return address && address.includes('@') ? address.split('@').pop()!.trim() : '';
}

/**
 * Is it CLEAR that the sender is not who the message says? Stricter than `failed` of evaluateAuth: mail that is signed
 * only by a mailing service is common and not clear. DMARC decides when it is there; without it a broken signature
 * of the sender's own domain, or a server the domain does not allow (spf=fail), is clear.
 */
export function authClearlyFailed(authResults: string | undefined, fromAddress: string | null | undefined): boolean {
  const r = parseAuthResults(authResults);
  if (r.dmarc.includes('fail')) return true;
  if (r.dmarc.includes('pass') && !r.suspicious) return false;
  const from = domainOfAddress(fromAddress);
  const own = r.dkim.filter((x) => x.domain === null || (!!from && domainAligned(x.domain, from)));
  if (!r.suspicious && own.some((x) => x.verdict === 'pass')) return false;
  return own.some((x) => x.verdict === 'fail') || r.spf.includes('fail');
}

/**
 * Sender check for the Unsubscribe button (DESIGN-SPEC 3.13.1):
 *  - failed:   dmarc is `fail`; or dkim or spf is `fail` without dmarc=pass; or dkim passed only for a domain that does
 *              not match the From domain and spf + dmarc do not vouch for the sender.
 *  - verified: dkim pass with a matching signing domain, or spf pass together with dmarc pass.
 *  - unknown:  no header, no dkim / spf result, or a good result that is not surely from the account's own server
 *              (`trusted` = authServerTrusted). A bad result counts from any server: nobody forges that for himself.
 */
export function evaluateAuth(
  authResults: string | undefined,
  fromAddress: string | null | undefined,
  trusted: boolean,
): UnsubscribeAuth {
  const r = parseAuthResults(authResults);
  const verified: UnsubscribeAuth = trusted && !r.suspicious ? 'verified' : 'unknown';
  const hasAny = r.dkim.length > 0 || r.spf.length > 0;
  if (!authResults || !hasAny) return 'unknown';
  if (r.dmarc.includes('fail')) return 'failed';
  // dmarc=pass already means that one good proof belongs to the sender's domain (forwarded mail often has spf=fail).
  const dmarcPass = r.dmarc.includes('pass') && !r.suspicious;
  if (!dmarcPass && (r.dkim.some((x) => x.verdict === 'fail') || r.spf.includes('fail'))) return 'failed';
  const fromDomain = domainOfAddress(fromAddress);
  const dkimPass = r.dkim.filter((x) => x.verdict === 'pass');
  const aligned = !!fromDomain && dkimPass.some((x) => x.domain !== null && domainAligned(x.domain, fromDomain));
  if (aligned) return verified;
  if (r.spf.includes('pass') && r.dmarc.includes('pass')) return verified;
  if (dkimPass.length > 0) return 'failed'; // signed, but not by the sender's own domain
  return 'unknown';
}
