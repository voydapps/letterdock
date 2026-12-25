// The editor keeps no tables from a paste. A row becomes a line, and its cells are apart by a space (as in a quote).

const hasText = (el: Node): boolean => /[^\s\u00a0\u200b\ufeff]/.test(el.textContent ?? '');
const BLOCKS = new Set('p div ul ol li blockquote h1 h2 h3 h4 h5 h6 pre table'.split(' '));
const PART = 'caption|colgroup|col|thead|tbody|tfoot|tr|td|th';

/** Moves what is in `from` to the end of `to`. (One by one: a call can not have 100,000 arguments.) */
function move(from: Node, to: Node): void {
  while (from.firstChild) to.appendChild(from.firstChild);
}

/** Word puts the text of each cell in its own paragraph: one that is alone in the cell would break the line. */
function insideOf(cell: Element): Element {
  let only: Element | null = null;
  for (const n of cell.childNodes) {
    if (n.nodeType === 8 || !n.textContent!.trim()) continue;
    if (only || (n.nodeName !== 'P' && n.nodeName !== 'DIV')) return cell;
    only = n as Element;
  }
  if (!only) return cell;
  for (const e of only.getElementsByTagName('*')) if (BLOCKS.has(e.localName)) return cell;
  return only;
}

/** Rows without a table would lose their tags in the parser. A table around each group of them; other text stays outside. */
function withTables(html: string): string {
  let out = '';
  let inTable = false;
  let inCell = false;
  for (const piece of html.split(new RegExp(`(</?(?:${PART})(?=[\\s>/])[^>]*(?:>|$))`, 'i'))) {
    const tag = /^<(\/?)([a-z]+)/i.exec(piece);
    if (tag && new RegExp(`^(?:${PART})$`, 'i').test(tag[2]!)) {
      if (!inTable && !tag[1]) {
        out += '<table>';
        inTable = true;
      }
      inCell = !tag[1] && /^(?:td|th|caption)$/i.test(tag[2]!);
    } else if (inTable && !inCell && piece.trim()) {
      out += '</table>';
      inTable = false;
    }
    out += piece;
  }
  return out;
}

/** Pasted HTML without its tables. The result is not safe yet: clean it after this. */
export function tablesToLines(html: string): string {
  if (!/<t[drh][\s>/]/i.test(html)) return html;
  // (An inert document: nothing is loaded or run.)
  const { body } = new DOMParser().parseFromString(/<table[\s>/]/i.test(html) ? html : withTables(html), 'text/html');
  const doc = body.ownerDocument;
  // Their text is no text of the page.
  for (const e of [...body.querySelectorAll('style, script, template, noscript')]) e.remove();
  // Only cells and the title of a table have text. The parser puts most other things before the table.
  const lines = new Set<Element>();
  // From the last to the first: a table in a cell comes before the row around it.
  for (const row of [...body.querySelectorAll('tr')].reverse()) {
    const line = doc.createElement('div');
    for (const cell of [...row.children]) {
      if ((cell.localName !== 'td' && cell.localName !== 'th') || !hasText(cell)) continue;
      if (line.firstChild) line.appendChild(doc.createTextNode(' '));
      move(insideOf(cell), line);
    }
    if (line.firstChild) {
      row.replaceWith(line);
      lines.add(line);
    } else row.remove();
  }
  for (const table of [...body.querySelectorAll('table')].reverse()) {
    const all = doc.createDocumentFragment();
    for (const part of [...table.children]) {
      if (part.localName === 'caption') move(part, all.appendChild(doc.createElement('div')));
      else for (const line of [...part.children]) if (lines.has(line)) all.appendChild(line);
    }
    table.replaceWith(all);
  }
  return body.innerHTML;
}
