// Settings for the library html-to-text (HTML to plain text for quotes, for the text part of sent mail and for
// printing). By itself it knows only some of the block elements: it glued the text of table cells, of table rows and
// of all other blocks together ("store opensnine daily"). Here every row starts on a new line, and there is one space
// between cells, between other blocks, and between the texts on both sides of a picture. All other text stays as the
// library makes it: a space is only added where there was none.
import type { DomNode, FormatCallback, HtmlToTextOptions, SelectorDefinition } from 'html-to-text';

type Builder = Parameters<FormatCallback>[2];

/** The part of the library's text builder that has no public name. (The tests fail when an update changes it.) */
interface OpenBlock {
  isPre?: boolean;
  rawText: string;
  /** Line breaks to put before the next text, if there is any. */
  stashedLineBreaks: number;
  inlineTextBuilder: { nextLineWords: string[] };
}
const blockOf = (builder: Builder): OpenBlock => (builder as unknown as { _stackItem: OpenBlock })._stackItem;

const ROWS = ['tr', 'thead', 'tbody', 'tfoot', 'caption'];
const CELLS = ['td', 'th'];
/** Blocks that the library does not know, and things that stand between texts like a picture. */
const BLOCKS = [
  ...['li', 'dir', 'menu', 'dl', 'dt', 'dd', 'center', 'address', 'fieldset', 'legend', 'figure', 'figcaption', 'details', 'summary'],
  ...['hgroup', 'search', 'dialog', 'title', 'select', 'optgroup', 'option', 'button', 'textarea'],
  ...['iframe', 'object', 'video', 'audio', 'canvas', 'svg', 'marquee'],
];

/** Text that shows nothing: spaces, fixed spaces, and the invisible characters that fill up empty cells. */
const NOTHING = /^(?:[\s\u00ad\u200b-\u200f\u2060\ufeff]|\u034f)*$/;
/** An empty cell has only a few elements. (The limit keeps nested tables quick: each cell looks at its own first ones.) */
const MAX_LOOK = 30;

/** Is there nothing to read in this element? Looks only at the first few nodes; false when that does not tell. */
function isEmpty(elem: DomNode): boolean {
  const all = elem.children ?? [];
  if (all.length > MAX_LOOK || (all[0]?.type === 'text' && !NOTHING.test(all[0].data ?? ''))) return false;
  const todo = [...all];
  for (let i = 0; i < todo.length; i++) {
    const n = todo[i]!;
    if (n.type === 'text' && !NOTHING.test(n.data ?? '')) return false;
    if (n.type !== 'tag') continue;
    if (n.name === 'hr' || n.name === 'li' || n.attribs?.['href']) return false; // (they add text of their own)
    if (todo.length + (n.children?.length ?? 0) > MAX_LOOK) return false;
    todo.push(...(n.children ?? []));
  }
  return true;
}

const neighbour = (elem: DomNode, side: 'prev' | 'next'): DomNode | null | undefined =>
  (elem as unknown as Record<'prev' | 'next', DomNode | null | undefined>)[side];

const LETTER_TAG = /^(?:a|b|i|u|s|em|strong|span|font|code|small|big|sub|sup)$/;
/** In <pre> every space counts. The length of the text when words were last known to be apart. */
const apartAt = new WeakMap<OpenBlock, number>();

function apartInPre(block: OpenBlock, elem: DomNode, side: 'prev' | 'next', mark: string): void {
  if (apartAt.get(block) === block.rawText.length) return;
  let at = elem;
  for (let i = 0; i < MAX_LOOK && !neighbour(at, side) && LETTER_TAG.test(at.parent?.name ?? ''); i++) at = at.parent!;
  const near = neighbour(at, side);
  // At the edge of another block, that block takes care of it.
  const touches = !!near && (near.type !== 'text' || !(side === 'prev' ? /\s$/ : /^\s/).test(near.data ?? ''));
  if (touches && block.rawText.length > 0) block.rawText += mark;
  if (side === 'prev' || touches) apartAt.set(block, block.rawText.length);
}

/** The length of the text after the last text that was added: the library does not count it as the end of a block. */
const textEnd = new WeakMap<OpenBlock, number>();
const watched = new WeakSet<Builder>();

/** In <pre> the library glues text to the block before it ("<div>a</div>b"). */
function watchTextInPre(builder: Builder): void {
  if (watched.has(builder)) return;
  watched.add(builder);
  const add = builder.addInline;
  builder.addInline = function (text, options) {
    const block = blockOf(builder);
    if (block.isPre && text) {
      const at = block.rawText.length;
      if (block.stashedLineBreaks && at > 0 && textEnd.get(block) !== at && apartAt.get(block) !== at && /^\S/.test(text)) block.rawText += '\n';
      textEnd.set(block, block.rawText.length + text.length);
    }
    return add.call(builder, text, options);
  };
}

/** The next text does not touch the text before it. */
function space(builder: Builder, elem: DomNode, side: 'prev' | 'next'): void {
  const block = blockOf(builder);
  if (block.isPre) apartInPre(block, elem, side, ' ');
  else builder.addInline(' '); // (kept until a word follows: never two, and none at the start or end of a line)
}

/** The next text starts on a new line (`breaks` = 2: after an empty line). Never more, also when called again. */
function line(builder: Builder, elem: DomNode, side: 'prev' | 'next', breaks = 1): void {
  const block = blockOf(builder);
  if (block.isPre) apartInPre(block, elem, side, '\n');
  else if (block.stashedLineBreaks || block.inlineTextBuilder.nextLineWords.length) block.stashedLineBreaks = Math.max(block.stashedLineBreaks, breaks);
}

const row: FormatCallback = (elem, walk, builder) => {
  line(builder, elem, 'prev');
  walk(elem.children, builder);
  line(builder, elem, 'next');
};

/** Tables that only make space: one empty line, not some for each of them. */
const table: FormatCallback = (elem, walk, builder, options) => {
  if (isEmpty(elem)) line(builder, elem, 'prev', 2);
  else (builder.options.formatters!['table'] as FormatCallback)(elem, walk, builder, options);
};

const spaced: FormatCallback = (elem, walk, builder) => {
  // The library puts the items of a list on their own lines.
  if (elem.name === 'li' && /^[ou]l$/.test(elem.parent?.name ?? '')) return walk(elem.children, builder);
  space(builder, elem, 'prev');
  walk(elem.children, builder);
  space(builder, elem, 'next');
};

const cell: FormatCallback = (elem, walk, builder) => {
  space(builder, elem, 'prev');
  if (!isEmpty(elem)) walk(elem.children, builder);
  space(builder, elem, 'next');
};

/** A picture has no text. "word<img>, word" stays as it is. */
const picture: FormatCallback = (elem, _walk, builder) => {
  const next = neighbour(elem, 'next');
  if (next?.type === 'text' && /^[^\p{L}\p{N}]/u.test(next.data ?? '')) return;
  space(builder, elem, 'prev');
  space(builder, elem, 'next');
};

const SHOWN_AS_BLOCK = /(?:^|;)\s*display\s*:\s*(?:block|table|flex|grid|list-item)/i;
const isBlock = (elem: DomNode): boolean => SHOWN_AS_BLOCK.test(elem.attribs?.['style'] ?? '');

const BY_NAME = new Map<string | undefined, FormatCallback>([
  ...ROWS.map((name) => [name, row] as const),
  ...CELLS.map((name) => [name, cell] as const),
  ...BLOCKS.map((name) => [name, spaced] as const),
]);

/** Every element without a selector of its own. (One selector for each name would make the library a lot slower.) */
const other: FormatCallback = (elem, walk, builder, options) => {
  const format = BY_NAME.get(elem.name) ?? (isBlock(elem) ? spaced : null);
  if (format) format(elem, walk, builder, options);
  else walk(elem.children, builder);
};

/** A link without text (a picture) is written as its address, which must not touch the words around it. */
const link: FormatCallback = (elem, walk, builder, options) => {
  const apart = isBlock(elem) || (!!elem.attribs?.['href'] && isEmpty(elem));
  if (apart) space(builder, elem, 'prev');
  (builder.options.formatters!['anchor'] as FormatCallback)(elem, walk, builder, options);
  if (apart) space(builder, elem, 'next');
};

const pre: FormatCallback = (elem, walk, builder, options) => {
  watchTextInPre(builder);
  (builder.options.formatters!['pre'] as FormatCallback)(elem, walk, builder, options);
};

const NO_WIDTH = '(?:\\u200b|&(?:#0*8203|#x0*200b|ZeroWidthSpace);)+';
const INSIDE_WORD = new RegExp(`(?<=[\\p{L}\\p{N}])${NO_WIDTH}(?=[\\p{L}\\p{N}])`, 'giu');

/** A space without a width inside a word shows nothing (a line may break there). The library makes a real space of it. */
export function joinNoWidth(html: string): string {
  return html.replace(INSIDE_WORD, '');
}

/** For the option `formatters`. */
export const APART_FORMATTERS: NonNullable<HtmlToTextOptions['formatters']> = {
  apartTable: table,
  apartPicture: picture,
  apartOther: other,
  apartLink: link,
  apartPre: pre,
};

/** For the option `selectors`, first in the list. Pictures are left out: no address and no alt text. */
export const APART_SELECTORS: SelectorDefinition[] = [
  { selector: '*', format: 'apartOther' },
  { selector: 'a', format: 'apartLink' },
  { selector: 'img', format: 'apartPicture' },
  { selector: 'pre', format: 'apartPre' },
  { selector: 'table', format: 'apartTable' },
];
