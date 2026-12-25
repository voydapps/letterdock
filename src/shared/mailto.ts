// What a mailto: link says. One place for it: the question for a link in a PDF (main) must name the same receivers as the
// compose window that opens after it (engine).
import type { Address } from './ipc';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(email: string): boolean {
  return EMAIL_RE.test(email.trim());
}

export interface MailtoFields {
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  body: string;
}

function parseAddressList(raw: string): Address[] {
  return raw
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter((s) => isValidEmail(s))
    .map((address) => ({ address }));
}

/** The same address one time only, whatever its capital letters. */
export function eachOnce(list: Address[]): Address[] {
  const seen = new Set<string>();
  return list.filter(({ address }) => !seen.has(address.toLowerCase()) && seen.add(address.toLowerCase()));
}

/**
 * Parse a mailto: URL (RFC 6068). Anything unparseable gives empty fields. A plus sign in an address is a plus sign
 * (jane+news@x.com). In a subject or text many websites write a space that way, so there it is a space.
 */
export function parseMailto(url: string): MailtoFields {
  const empty: MailtoFields = { to: [], cc: [], bcc: [], subject: '', body: '' };
  if (!/^mailto:/i.test(url)) return empty;
  const rest = url.slice('mailto:'.length);
  const q = rest.indexOf('?');
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const out: MailtoFields = { ...empty, to: parseAddressList(dec(q < 0 ? rest : rest.slice(0, q))) };
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split('&')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const k = pair.slice(0, eq).toLowerCase();
      const raw = pair.slice(eq + 1);
      const v = dec(k === 'subject' || k === 'body' ? raw.replace(/\+/g, ' ') : raw);
      if (k === 'to') out.to.push(...parseAddressList(v));
      else if (k === 'cc') out.cc.push(...parseAddressList(v));
      else if (k === 'bcc') out.bcc.push(...parseAddressList(v));
      else if (k === 'subject') out.subject = v.slice(0, 500);
      else if (k === 'body') out.body = v.slice(0, 20_000);
    }
  }
  out.to = eachOnce(out.to);
  return out;
}
