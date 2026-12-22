// Finds web addresses in plain text. Punctuation that ends a sentence is not part of the address.

export type TextPart = string | { url: string };

const count = (s: string, c: string): number => s.split(c).length - 1;

/** Cuts trailing . , ; : ! ? and any ")" that has no "(" inside the address. */
export function trimUrl(url: string): string {
  let end = url.length;
  let extra = count(url, ')') - count(url, '(');
  while (end > 0) {
    const c = url[end - 1]!;
    if ('.,;:!?'.includes(c)) end--;
    else if (c === ')' && extra > 0) {
      end--;
      extra--;
    } else break;
  }
  return url.slice(0, end);
}

export function linkify(text: string): TextPart[] {
  const out: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'\]]+/g)) {
    const url = trimUrl(m[0]);
    if (url.endsWith('//')) continue; // nothing left but "https://"
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    out.push({ url });
    last = i + url.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
