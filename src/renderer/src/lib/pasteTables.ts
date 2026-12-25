// The editor keeps no tables from a paste. A row becomes a line, and its cells are apart by a space (as in a quote).

const hasText = (el: Element): boolean => /[^\s\u00a0\u200b\ufeff]/.test(el.textContent ?? '');
const BLOCKS = new Set('p div ul ol li blockquote h1 h2 h3 h4 h5 h6 pre table'.split(' '));

/** Word puts the text of each cell in its own paragraph: one that is alone in the cell would break the line. */
function openParagraph(cell: Element): void {
  const parts = [...cell.childNodes].filter((n) => n.textContent!.trim());
  const only = parts[0] as Element | undefined;
  if (parts.length !== 1 || (only!.nodeName !== 'P' && only!.nodeName !== 'DIV')) return;
  for (const e of only!.getElementsByTagName('*')) if (BLOCKS.has(e.localName)) return;
  cell.replaceChildren(...only!.childNodes);
}

/** Pasted HTML without its tables. The result is not safe yet: clean it after this. */
export function tablesToLines(html: string): string {
  if (!/<t[drh][\s>/]/i.test(html)) return html;
  // (An inert document: nothing is loaded or run. Rows without a table would lose their tags in it.)
  const { body } = new DOMParser().parseFromString(/<table[\s>/]/i.test(html) ? html : `<table>${html}</table>`, 'text/html');
  const doc = body.ownerDocument;
  // From the last to the first: a table in a cell comes before the row around it.
  for (const row of [...body.querySelectorAll('tr')].reverse()) {
    const line = doc.createElement('div');
    for (const cell of [...row.children]) {
      if (!hasText(cell)) continue;
      openParagraph(cell);
      if (line.hasChildNodes()) line.append(' ');
      line.append(...cell.childNodes);
    }
    if (line.hasChildNodes()) row.replaceWith(line);
    else row.remove();
  }
  for (const table of [...body.querySelectorAll('table')].reverse()) {
    const lines: Node[] = [];
    for (const part of table.children) {
      if (part.localName === 'caption') {
        const line = doc.createElement('div');
        line.append(...part.childNodes);
        lines.push(line);
      } else if (part.localName !== 'colgroup') lines.push(...part.children);
    }
    table.replaceWith(...lines);
  }
  return body.innerHTML;
}
