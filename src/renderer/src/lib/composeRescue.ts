// A copy of what is being written, kept outside React: if the compose window's screen breaks, the
// text is still here to save and to copy.
import type { Address, SendReq } from '../../../shared/ipc';
import { personLine } from '../../../shared/personName';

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

const BLOCK = new Set(
  (
    'ADDRESS ARTICLE ASIDE BLOCKQUOTE CAPTION CENTER DD DETAILS DIALOG DIR DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM ' +
    'H1 H2 H3 H4 H5 H6 HEADER HGROUP HR LEGEND LI MAIN MENU NAV OL OPTION P PRE SECTION SUMMARY TABLE TR UL'
  ).split(' '),
);
/** Parts of a table that hold no text of their own: only the line breaks of the source. */
const TABLE_PART = /^(?:TABLE|THEAD|TBODY|TFOOT|TR)$/;
const CELL = /^(?:TD|TH|BUTTON)$/;
const SHOWN_AS_BLOCK = /(?:^|;)\s*display\s*:\s*(?:block|table|flex|grid|list-item)/i;

/** Readable text of an element (no layout needed). Words of different blocks and table cells do not touch. */
export function readableText(root: Node): string {
  let out = '';
  /** The last character of `out`. */
  let last = '\n';
  /** A cell, or a picture, stands between `out` and the next text. "word<img>, word" gets no space. */
  let gap: 'cell' | 'picture' | null = null;
  const add = (s: string) => {
    if (!s) return;
    out += s;
    last = s.at(-1)!;
  };
  const newLine = () => {
    if (last !== '\n') add('\n');
  };
  /** What to do when an element begins. False: not with what is in it. */
  const enter = (node: Node): boolean => {
    if (node.nodeType === 3) {
      const text = node.textContent ?? '';
      if (!text || (TABLE_PART.test(node.parentNode?.nodeName ?? '') && !text.trim())) return false;
      if (gap && !/\s/.test(last) && (gap === 'cell' ? /^\S/ : /^[\p{L}\p{N}]/u).test(text)) add(' ');
      gap = null;
      add(text);
      return false;
    }
    if (node.nodeType !== 1) return false;
    const tag = (node as Element).tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT') return false;
    if (tag === 'IMG') gap ??= 'picture';
    if (tag === 'BR') {
      add('\n');
      return false;
    }
    edge(node as Element);
    return true;
  };
  /** The begin or the end of an element. */
  const edge = (el: Element) => {
    if (BLOCK.has(el.tagName) || SHOWN_AS_BLOCK.test(el.getAttribute('style') ?? '')) newLine();
    if (CELL.test(el.tagName)) gap = 'cell';
  };
  // (Not one call for each level: text can be in very many elements.)
  let node: Node | null = root.firstChild;
  while (node) {
    if (enter(node)) {
      if (node.firstChild) {
        node = node.firstChild;
        continue;
      }
      edge(node as Element);
    }
    while (node && !node.nextSibling) {
      node = node.parentNode === root ? null : node.parentNode;
      if (node) edge(node as Element);
    }
    node = node && node.nextSibling;
  }
  return out
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Readable text of the editor's HTML (works on a string, no layout needed). */
export function htmlToPlainText(html: string): string {
  return readableText(new DOMParser().parseFromString(html, 'text/html').body);
}

const line = (label: string, list: Address[], typed: string): string => {
  const all = list.map(personLine);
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
