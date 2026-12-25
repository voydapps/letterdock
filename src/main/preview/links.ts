// A link in a PDF (DESIGN-SPEC 3.17.3). The text of a link proves nothing, so the user sees where it goes, in a dialog
// of Windows that the preview page cannot draw over, and nothing opens without a click there.
//
// Windows cuts a line that is too long and writes "..." (measured with the real dialog: the big text has room for 26
// letters "w", the small text for 42 letters "W"). A link could hide its real website that way. So every line here is
// short enough by itself, and the website stands alone in the big text.
import { displayFileName } from '../../shared/fileName';
import { replaceControlChars, stripInvisible } from '../../shared/safety';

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

/** Room in one line, counted in letters like "d" (see `widthOf`). */
export const BIG_LINE = 30;
export const SMALL_LINE = 60;
const MAX_SHOWN = 500;
const MAX_NAME = 56;

/** How wide a character is in the font of the dialog. Rather too much than too little. */
export function widthOf(char: string): number {
  if (char > '\uFFFF') return 2.5;
  if (char > '\u024F') return 1.8;
  if (/[MW@]/.test(char)) return 1.65;
  if (/[mw%&]/.test(char)) return 1.5;
  return /[A-Z+=~<>#^\u00C0-\u00DE]/.test(char) ? 1.3 : 1;
}

const width = (text: string): number => [...text].reduce((sum, c) => sum + widthOf(c), 0);

function toLines(text: string, room: number): string[] {
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const c of text) {
    const w = widthOf(c);
    if (used + w > room) {
      lines.push(line);
      line = '';
      used = 0;
    }
    line += c;
    used += w;
  }
  return line ? [...lines, line] : lines;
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
  const lines = toLines(last, BIG_LINE);
  for (; shown < 3 && parts.length > 0; shown++) lines.unshift(...toLines(`${parts.pop()!}.`, BIG_LINE));
  return lines;
}

function whereTo(u: URL): string {
  if (u.protocol !== 'mailto:')
    return width(u.host) <= BIG_LINE
      ? `This link goes to\n${u.host}`
      : ['This link goes to a website with a very long name. The name ends with', ...endOf(u.host)].join('\n');
  let to = u.pathname;
  try {
    to = decodeURIComponent(to);
  } catch {
    /* shown as it is */
  }
  to = clean(to);
  return /^[^\s,;@]+@[^\s,;@]+$/.test(to) && width(to) <= 2 * BIG_LINE ? ['This link writes an email to', ...toLines(to, BIG_LINE)].join('\n') : 'This link writes an email';
}

const clean = (text: string) => replaceControlChars(stripInvisible(text), ' ');

/** The name comes from the mail: one short line of its own, and the real ending is always there. */
function shownName(filename: string): string {
  const chars = [...displayFileName(filename).replace(/"/g, "'").replace(/(\p{M}{2})\p{M}+/gu, '$1')];
  let [start, end] = [chars.length, 0];
  const now = () => (end === 0 ? chars.join('') : `${chars.slice(0, start).join('')}…${chars.slice(-end).join('')}`);
  while (start > 0 && width(now()) > MAX_NAME) [start, end] = end === 0 ? [Math.min(start - 1, MAX_NAME), 16] : [start - 1, end];
  return now();
}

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
    `"${shownName(filename)}"`,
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
