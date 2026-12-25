// A simple text version of a message, for mail that the real parser cannot read (or not in time).
// It looks for the first plain-text part, then the first HTML part; if there is none it shows the start
// of the source. One pass per nesting level, with limits on size, levels and parts, so it is always quick.
import { stripHtml } from './bodyUtils';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_LEVELS = 10;
const MAX_PARTS = 200;
const MAX_HEADER_CHARS = 64 * 1024;
const MAX_HTML_CHARS = 1024 * 1024;
/** The text is cut here (the whole message is under View source). */
export const FALLBACK_TEXT_CHARS = 200 * 1024;

/** HTML to text that keeps the line breaks of paragraphs, rows and <br>. Linear, any nesting. */
export function htmlToLines(html: string): string {
  const marked = html.slice(0, MAX_HTML_CHARS).replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6]|table|blockquote)\s*>/gi, '\u0001');
  return stripHtml(marked)
    .split('\u0001')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface Part {
  type: string;
  charset: string;
  encoding: string;
  boundary: string;
  /** The mail parser gives it as a file, not as text. */
  attached: boolean;
  body: string;
}

/** A parameter of a Content-Type value (charset, boundary). */
function param(value: string, name: string): string {
  const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]{0,200})"|([^\\s;"]{1,200}))`, 'i').exec(value.slice(0, 2000));
  return m ? (m[1] ?? m[2] ?? '') : '';
}

function readPart(raw: string): Part {
  let start = 0;
  while (raw.startsWith('\r\n', start) || raw[start] === '\n') start += raw[start] === '\n' ? 1 : 2;
  const blank = [raw.indexOf('\n\r\n', start), raw.indexOf('\n\n', start)].filter((i) => i >= 0);
  const end = blank.length > 0 ? Math.min(...blank) : -1;
  const head = end < 0 ? '' : raw.slice(start, Math.min(end, start + MAX_HEADER_CHARS));
  const headers = new Map<string, string>();
  let name = '';
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      if (name && headers.get(name)!.length < 4000) headers.set(name, `${headers.get(name)} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(':');
    name = colon > 0 ? line.slice(0, colon).trim().toLowerCase() : '';
    if (name && headers.has(name)) name = '';
    if (name) headers.set(name, line.slice(colon + 1).trim());
  }
  const type = headers.get('content-type') ?? '';
  return {
    type: (/^[^\s;]+/.exec(type)?.[0] ?? 'text/plain').toLowerCase(),
    charset: param(type, 'charset'),
    boundary: param(type, 'boundary'),
    attached: !/^(?:inline)?(?:;|$)/i.test((headers.get('content-disposition') ?? '').replace(/\s/g, '')),
    encoding: (headers.get('content-transfer-encoding') ?? '').trim().toLowerCase(),
    body: end < 0 ? raw.slice(start) : raw.slice(raw[end + 1] === '\n' ? end + 2 : end + 3),
  };
}

function children(p: Part): string[] {
  if (!p.boundary) return [];
  const mark = `--${p.boundary}`;
  const out: string[] = [];
  let at = p.body.startsWith(mark) ? 0 : p.body.indexOf(`\n${mark}`) + 1;
  if (at === 0 && !p.body.startsWith(mark)) return [];
  while (out.length < MAX_PARTS) {
    const from = at + mark.length;
    if (p.body.startsWith('--', from)) break; // the end mark
    const next = p.body.indexOf(`\n${mark}`, from);
    const line = p.body.indexOf('\n', from);
    if (line < 0) break;
    if (next < 0) {
      out.push(p.body.slice(line + 1));
      break;
    }
    if (line < next) out.push(p.body.slice(line + 1, next));
    at = next + 1;
  }
  return out;
}

function decode(p: Part): string {
  let bytes: Buffer;
  if (p.encoding === 'base64') bytes = Buffer.from(p.body, 'base64');
  else if (p.encoding === 'quoted-printable') {
    bytes = Buffer.from(
      p.body
        .replace(/=\r?\n/g, '')
        .replace(/=([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
      'latin1',
    );
  } else bytes = Buffer.from(p.body, 'latin1');
  for (const label of [p.charset, 'utf-8']) {
    if (!label) continue;
    try {
      return new TextDecoder(label, { fatal: label !== p.charset }).decode(bytes);
    } catch {
      /* unknown name, or not UTF-8: try the next one */
    }
  }
  return bytes.toString('latin1');
}

/** Readable text from the raw source. Never throws. */
export function fallbackText(source: Uint8Array): string {
  const raw = Buffer.from(source.buffer, source.byteOffset, Math.min(source.byteLength, MAX_SOURCE_BYTES)).toString('latin1');
  try {
    let html: Part | null = null;
    let level: Part[] = [readPart(raw)];
    for (let depth = 0; depth < MAX_LEVELS && level.length > 0; depth++) {
      const next: Part[] = [];
      for (const p of level) {
        if (p.type.startsWith('multipart/')) {
          for (const c of children(p)) if (next.length < MAX_PARTS) next.push(readPart(c));
        } else if (p.type === 'text/plain') {
          const text = decode(p).trim();
          if (text) return text.slice(0, FALLBACK_TEXT_CHARS);
        } else if (p.type === 'text/html') html ??= p;
      }
      level = next;
    }
    const text = html ? htmlToLines(decode(html)) : '';
    if (text) return text.slice(0, FALLBACK_TEXT_CHARS);
  } catch {
    /* show the source */
  }
  return raw.slice(0, FALLBACK_TEXT_CHARS);
}

const MAX_START_CHARS = 256 * 1024;

/**
 * The start of the first part with text that the mail has of its own (not a file, and not empty). Null: it has none.
 * Undefined: that can not be told.
 */
export function ownTextPart(source: Uint8Array): string | null | undefined {
  try {
    // In the order of the mail: the last one here is the next one to look at.
    const todo = [{ raw: Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString('latin1'), depth: 0 }];
    for (let next = todo.pop(); next; next = todo.pop()) {
      const { raw, depth } = next;
      const p = readPart(depth > 0 && /^\r?\n/.test(raw) ? `X:\n${raw}` : raw); // (a part can have no headers at all)
      if (p.type.startsWith('multipart/')) {
        const inside = children(p);
        if (depth >= MAX_LEVELS || inside.length === 0 || inside.length + todo.length >= MAX_PARTS) return undefined;
        for (const c of inside.reverse()) todo.push({ raw: c, depth: depth + 1 });
      } else if (!p.attached && (p.type === 'text/plain' || !p.type.includes('/'))) {
        const text = decode({ ...p, body: p.body.slice(0, MAX_START_CHARS) });
        if (text.trim()) return text;
      }
    }
    return null;
  } catch {
    /* (not told) */
  }
  return undefined;
}
