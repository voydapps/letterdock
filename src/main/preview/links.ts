// A link in a PDF (DESIGN-SPEC 3.17.3). The text of a link proves nothing, so the whole address is always shown, in a
// dialog of Windows that the preview page cannot draw over, and nothing opens without a click there.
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

const MAX_SHOWN = 2000;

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
  const clean = replaceControlChars(stripInvisible(href));
  return {
    href,
    mail,
    title: 'Open this link?',
    message: clean.length <= MAX_SHOWN ? clean : `${clean.slice(0, MAX_SHOWN)}… (${clean.length - MAX_SHOWN} more characters)`,
    detail: `This link is in ${filename}.`,
    buttons: [mail ? 'Write an email' : 'Open in browser', 'Copy address', 'Cancel'],
    choices: ['open', 'copy', 'cancel'],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
  };
}
