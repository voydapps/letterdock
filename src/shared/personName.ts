// Names, addresses and subjects of mail, for the screen (list, header, dialogs, notifications, print) and for the lines
// above a quote. They are text from a stranger: marks that turn text around ("\u202E") make it read as something else, and
// also turn what the app writes after it. They are taken out, with everything else that shows nothing and does nothing.
// Letters of every script stay, and the joiners that a Persian or Indian name or an emoji needs (`stripHidden`). Only for
// showing: search, rules, copying an address and sending use what the mail says.
import { displayFileName } from './fileName';
import { replaceControlChars, stripHidden } from './safety';

export interface Person {
  name?: string | null | undefined;
  address: string;
}

/** One line of text from a mail, to be read. */
export const displayLine = (text: string): string => replaceControlChars(stripHidden(text), ' ').replace(/\s+/g, ' ').trim();

/** An address has no letters that need a joiner: as strict as a file name. */
export const personAddress = (address: string): string => displayFileName(address);

/** The name, or the address when there is no name (or nothing that can be seen). */
export function personName(p: Person): string {
  return displayLine(p.name ?? '') || personAddress(p.address);
}

/** "Jane Cooper <jane@example.com>", or only the address. */
export function personLine(p: Person): string {
  const [name, address] = [personName(p), personAddress(p.address)];
  return name === address ? address : `${name} <${address}>`;
}

/** On the screen put it in <bdi>: without its marks a Hebrew or Arabic subject gets its direction from its first letter. */
export function subjectLine(subject: string | null | undefined, none = '(no subject)'): string {
  return displayLine(subject ?? '') || none;
}
