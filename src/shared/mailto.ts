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

/** Stands for a "+" of the link until it is known what it is (half a character: no decoded text has it). */
const PLUS = '\uD800';

/** Without the spaces around it; a "+" there is one too ("ann@x.com,+bob@y.com"). Inside an address it is a plus sign. */
function trimmed(s: string): string {
  const spaces = s.replaceAll(PLUS, ' ');
  return s.slice(spaces.length - spaces.trimStart().length, spaces.trimEnd().length).replaceAll(PLUS, '+');
}

function parseAddressList(raw: string): Address[] {
  return (raw.match(/(?:"[^"]*"|[^,;"])+/g) ?? [])
    .map((s) => /^[^<>]*<([^<>]*)>$/.exec(s.replaceAll(PLUS, ' ').trim()) ? s.slice(s.indexOf('<') + 1, s.lastIndexOf('>')) : s)
    .map(trimmed)
    .filter((s) => isValidEmail(s) && !/[<>]/.test(s))
    .map((address) => ({ address }));
}

/** The same address one time only, whatever its capital letters. */
export function eachOnce(list: Address[]): Address[] {
  const seen = new Set<string>();
  return list.filter(({ address }) => !seen.has(address.toLowerCase()) && seen.add(address.toLowerCase()));
}

/**
 * Parse a mailto: URL (RFC 6068). Anything unparseable gives empty fields. A plus sign in an address is a plus sign
 * (jane+news@x.com). Elsewhere many websites write a space that way, so there it is a space. Of "Jane <jane@x.com>" only
 * the address is taken: a name from a link could look like another address.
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
  const people = (s: string) => parseAddressList(dec(s.replaceAll('+', PLUS)));
  const out: MailtoFields = { ...empty, to: people(q < 0 ? rest : rest.slice(0, q)) };
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split('&')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const k = pair.slice(0, eq).toLowerCase();
      const v = pair.slice(eq + 1);
      if (k === 'to' || k === 'cc' || k === 'bcc') out[k].push(...people(v));
      else if (k === 'subject') out.subject = dec(v.replaceAll('+', ' ')).slice(0, 500);
      else if (k === 'body') out.body = dec(v.replaceAll('+', ' ')).slice(0, 20_000);
    }
  }
  out.to = eachOnce(out.to);
  return out;
}
