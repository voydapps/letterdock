// A copy of what is being written, kept outside React: if the compose window's screen breaks, the
// text is still here to save and to copy.
import type { Address, SendReq } from '../../../shared/ipc';

export interface ComposeRescue {
  req: SendReq;
  /** Text typed in a recipient box that is not an address yet. */
  typed: { to: string; cc: string; bcc: string };
  /** False for an untouched new message: there is nothing to store. */
  worthSaving: boolean;
  /** Resolves when the save that was running has ended. */
  idle: () => Promise<unknown>;
}

let record: ComposeRescue | null = null;

export function keepForRescue(r: ComposeRescue): void {
  record = r;
}

export function rescuedCompose(): ComposeRescue | null {
  return record;
}

/** Readable text of the editor's HTML (works on a string, no layout needed). */
export function htmlToPlainText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const BLOCK = /^(ADDRESS|BLOCKQUOTE|DIV|H[1-6]|HR|LI|OL|P|PRE|TABLE|TR|UL)$/;
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === 3) out += node.textContent ?? '';
    if (node.nodeType !== 1) return;
    const tag = (node as Element).tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT') return;
    if (tag === 'BR') {
      out += '\n';
      return;
    }
    const block = BLOCK.test(tag);
    if (block && out && !out.endsWith('\n')) out += '\n';
    node.childNodes.forEach(walk);
    if (block && !out.endsWith('\n')) out += '\n';
  };
  walk(doc.body);
  return out
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const line = (label: string, list: Address[], typed: string): string => {
  const all = list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address));
  const rest = typed.trim();
  if (rest && !list.some((a) => a.address === rest)) all.push(rest);
  return all.length > 0 ? `${label}: ${all.join(', ')}\n` : '';
};

/** Recipients, subject and body as one text for the clipboard. */
export function rescueText({ req, typed }: ComposeRescue): string {
  const head =
    line('To', req.to, typed.to) + line('Cc', req.cc, typed.cc) + line('Bcc', req.bcc, typed.bcc);
  return `${head}Subject: ${req.subject}\n\n${htmlToPlainText(req.html)}`;
}
