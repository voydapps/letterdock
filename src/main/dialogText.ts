// Text from a mail in a dialog of Windows. Windows cuts a line that is too long and writes "..." (measured with the real
// dialog: the big text has room for 26 letters "w", the small text for 42 letters "W"). It breaks lines only at spaces,
// so a name or an address could hide its end that way: the real type of a file, or whose website it is. So such a text
// stands on lines of its own, and every one is short enough by itself.
import { displayFileName } from '../shared/fileName';

/** Room in one line, counted in letters like "d" (see `widthOf`). */
export const BIG_LINE = 30;
export const SMALL_LINE = 60;
/** This much of the end of a file name always stays: more than the longest type that Windows knows. */
const NAME_END = 21;

/** How wide a character is in the font of the dialog. Rather too much than too little. */
export function widthOf(char: string): number {
  if (char > '\uFFFF') return 2.5;
  if (char > '\u024F') return 1.8;
  if (/[MW@]/.test(char)) return 1.65;
  if (/[mw%&]/.test(char)) return 1.5;
  return /[A-Z+=~<>#^\u00C0-\u00DE]/.test(char) ? 1.3 : 1;
}

export const width = (text: string): number => [...text].reduce((sum, c) => sum + widthOf(c), 0);

export function toLines(text: string, room: number): string[] {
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

/** Letters that are written from right to left (Hebrew, Arabic and others). */
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
/** They would pull the type of the file to their left side ("name.7z"). With this mark in front it stays the end. */
const typeAtTheEnd = (name: string) => (RTL.test(name) ? name.replace(/\.(?=[^.]*$)/, '\u200E.') : name);

/** The name of a file from a mail, in quotes, for a line of its own: cut in the middle, the real end is always there. */
export function nameLine(filename: string, room: number): string {
  // (stacked accents would be drawn over the lines above)
  const chars = [...displayFileName(filename).replace(/"/g, "'").replace(/(\p{M}{2})\p{M}+/gu, '$1')];
  const free = room - 2; // the quotes
  if (width(chars.join('')) <= free) return `"${typeAtTheEnd(chars.join(''))}"`;
  const take = (from: string[], most: number) => {
    let n = 0;
    for (let used = 0; n < from.length && (used += widthOf(from[n]!)) <= most; ) n++;
    return n;
  };
  const end = chars.slice(chars.length - take(chars.toReversed(), NAME_END)).join('');
  return `"${typeAtTheEnd(`${chars.slice(0, take(chars, free - width(end) - widthOf('…'))).join('')}…${end}`)}"`;
}
