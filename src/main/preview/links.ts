// A link in a PDF (DESIGN-SPEC 3.17.3). The text of a link proves nothing, so the user sees where it goes, in a dialog
// of Windows that the preview page cannot draw over, and nothing opens without a click there.
//
// Windows cuts long lines (../dialogText.ts), and a link could hide its real website that way: it stands alone in the big
// text.
import { eachOnce, parseMailto } from '../../shared/mailto';
import { replaceControlChars, stripInvisible } from '../../shared/safety';
import { BIG_LINE, nameLine, SMALL_LINE, toLines, width, widthOf } from '../dialogText';

export type LinkChoice = 'open' | 'copy' | 'cancel';

export interface LinkQuestion {
  href: string;
  mail: boolean;
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  choices: LinkChoice[];
  defaultId: number;
  cancelId: number;
  noLink: true;
}

const MAX_SHOWN = 500;
/** So many receivers of an email are named. */
const MAX_NAMED = 3;

/**
 * A text that has no room in one line. A line that begins inside the text starts with a mark: "secure-login-paypal.co.uk"
 * must not show as "paypal.co.uk" on a line of its own.
 */
function broken(text: string): string[] {
  const lines = toLines(text, BIG_LINE);
  if (lines.length < 2) return lines;
  const first = lines[0]!;
  return [first, ...toLines(text.slice(first.length), BIG_LINE - widthOf('…')).map((l) => `…${l}`)];
}

/**
 * Whose website it is stands at the end of a host name. So: as many parts from the end as fit in one line, never broken
 * inside that line. Three parts at least ("name.co.uk"); one that has no room goes into lines above.
 */
function endOf(host: string): string[] {
  const parts = host.split('.');
  let last = parts.pop()!;
  let shown = 1;
  while (parts.length > 0 && width(`${parts.at(-1)!}.${last}`) <= BIG_LINE) {
    last = `${parts.pop()!}.${last}`;
    shown++;
  }
  const lines = broken(last);
  for (; shown < 3 && parts.length > 0; shown++) lines.unshift(...broken(`${parts.pop()!}.`));
  return lines;
}

/** An email address: in one line, or the name in one line (cut at its end) and then where it goes, as for a website. */
function mailLines(address: string): string[] {
  if (width(address) <= BIG_LINE) return [address];
  const at = address.indexOf('@'); // (there is only one)
  const name = address.slice(0, at);
  const [start] = toLines(name, BIG_LINE - widthOf('@') - widthOf('…'));
  return [start === name ? `${name}@` : `${start}…@`, ...endOf(address.slice(at + 1))];
}

function whoGetsIt(link: string): string {
  const { to, cc, bcc } = parseMailto(link); // (the compose window fills its fields with the same)
  const all = eachOnce([...to, ...cc, ...bcc]).map((a) => clean(a.address));
  if (all.length === 0) return 'This link writes an email';
  const more = all.length - MAX_NAMED;
  return [
    all.length === 1 ? 'This link writes an email to' : `This link writes an email to ${all.length} addresses`,
    ...all.slice(0, MAX_NAMED).flatMap(mailLines),
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join('\n');
}

function whereTo(u: URL): string {
  if (u.protocol === 'mailto:') return whoGetsIt(u.href);
  return width(u.host) <= BIG_LINE
    ? `This link goes to\n${u.host}`
    : ['This link goes to a website with a very long name. The name ends with', ...endOf(u.host)].join('\n');
}

const clean = (text: string) => replaceControlChars(stripInvisible(text), ' ');

/** Null: not http, https or mailto, or not an address at all. */
export function linkQuestion(link: string, filename: string): LinkQuestion | null {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  const mail = u.protocol === 'mailto:';
  if (!mail && u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  // What is shown is what is opened: written by the URL parser, so a name with foreign letters shows as xn--.
  const { href } = u;
  const address = clean(href);
  const more = address.length - MAX_SHOWN;
  const detail = [
    ...(u.username || u.password ? ['Careful: there is a user name in front of the website.', 'It can look like another website. The link does not go there.', ''] : []),
    'The full address:',
    ...toLines(address.slice(0, MAX_SHOWN), SMALL_LINE),
    ...(more > 0 ? [`… and ${more} more characters`] : []),
    '',
    'This link is in the file',
    nameLine(filename, SMALL_LINE),
  ];
  return {
    href,
    mail,
    title: 'Open this link?',
    message: whereTo(u),
    detail: detail.join('\n'),
    buttons: [mail ? 'Write an email' : 'Open in browser', 'Copy address', 'Cancel'],
    choices: ['open', 'copy', 'cancel'],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
  };
}
