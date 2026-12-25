// Names and addresses of other people, for the screen (list, header, dialogs, notifications, print). A name in a mail is
// text from a stranger: marks that turn text around ("\u202E") make it read as another name, and also turn what the app
// writes after it. They are taken out as in file names (`displayFileName`). Letters of every script stay, and a Hebrew
// or Arabic name needs no marks: its letters know their direction. Only for showing: search, rules, copying an address
// and sending use what the mail says.
import { displayFileName as clean } from './fileName';

export interface Person {
  name?: string | null | undefined;
  address: string;
}

export const personAddress = (address: string): string => clean(address);

/** The name, or the address when there is no name (or nothing that can be seen). */
export function personName(p: Person): string {
  return clean(p.name ?? '') || personAddress(p.address);
}

/** "Jane Cooper <jane@example.com>", or only the address. */
export function personLine(p: Person): string {
  const [name, address] = [personName(p), personAddress(p.address)];
  return name === address ? address : `${name} <${address}>`;
}
