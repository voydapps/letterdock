// Turns the raw bytes of a message into its parts (mailparser). This file is used in two ways:
//   - imported by mailReader.ts, which reads small mail right here in the engine;
//   - started as a worker thread (its own entry in electron.vite.config.ts) for big or unusual mail,
//     so a message that takes too long can really be stopped.
// It must not import other files of the app: the worker is started from this file alone.
import { parentPort, workerData } from 'node:worker_threads';
import { simpleParser, type AddressObject, type EmailAddress } from 'mailparser';

export const PARSE_WORKER_ROLE = 'letterdock-parse-mail';

/**
 * Elements nested deeper than this are not shown as HTML. Browsers flatten everything below 512
 * levels anyway, and long reply chains stay far below it.
 */
export const MAX_HTML_DEPTH = 1000;

export interface ParsedAttachment {
  cid: string | null;
  filename: string | null;
  contentType: string | null;
  size: number;
  content: Uint8Array;
}

export interface ParsedSource {
  messageId: string | null;
  subject: string | null;
  inReplyTo: string | null;
  references: string | null;
  date: number | null;
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  replyTo: EmailAddress[];
  html: string | null;
  /** The real text/plain part(s) of the mail. Null when it only has HTML: never text made from the HTML. */
  text: string | null;
  /** The HTML is nested deeper than MAX_HTML_DEPTH: show text instead. */
  tooDeep: boolean;
  attachments: ParsedAttachment[];
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
// Closed by the next one of their kind, so a long list of unclosed ones is not deep.
const IMPLIED_END = new Set(['p', 'li', 'dt', 'dd', 'option', 'optgroup', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot', 'rt', 'rp']);

/** Are more than `max` elements open at the same time? One pass over the text. */
export function isDeeperThan(html: string, max: number): boolean {
  const tag = /<!--|<(\/?)([a-z][a-z0-9:_-]*)/gi;
  const open: string[] = [];
  const count = new Map<string, number>();
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    if (m[2] === undefined) {
      const end = html.indexOf('-->', tag.lastIndex);
      if (end < 0) return false;
      tag.lastIndex = end + 3;
      continue;
    }
    const name = m[2].toLowerCase();
    const end = html.indexOf('>', tag.lastIndex);
    if (end < 0) return false;
    tag.lastIndex = end + 1;
    if (VOID.has(name) || IMPLIED_END.has(name)) continue;
    if (!m[1]) {
      open.push(name);
      count.set(name, (count.get(name) ?? 0) + 1);
      if (open.length > max) return true;
    } else if (count.get(name)) {
      for (;;) {
        const last = open.pop()!;
        count.set(last, count.get(last)! - 1);
        if (last === name) break;
      }
    }
  }
  return false;
}

function people(v: AddressObject | AddressObject[] | undefined): EmailAddress[] {
  if (!v) return [];
  return (Array.isArray(v) ? v : [v]).flatMap((o) => o.value);
}

export async function parseSource(source: Uint8Array): Promise<ParsedSource> {
  const p = await simpleParser(Buffer.from(source.buffer, source.byteOffset, source.byteLength), {
    // Keep `cid:` picture references in the HTML (served via attachments.cidData) instead of letting
    // mailparser put every picture into the HTML as a data: URI.
    skipImageLinks: true,
    // mailparser's own text from HTML has headings in capitals and "[picture address]" marks. Everything
    // that needs text from HTML makes its own (bodyUtils.stripHtml, mime.htmlToPlain).
    skipHtmlToText: true,
  });
  const html = typeof p.html === 'string' ? p.html : null;
  const date = p.date?.getTime();
  return {
    messageId: p.messageId ?? null,
    subject: p.subject ?? null,
    inReplyTo: p.inReplyTo ?? null,
    references: Array.isArray(p.references) ? p.references.join(' ') : (p.references ?? null),
    date: date !== undefined && Number.isFinite(date) ? date : null,
    from: people(p.from),
    to: people(p.to),
    cc: people(p.cc),
    bcc: people(p.bcc),
    replyTo: people(p.replyTo),
    html,
    text: html !== null && !p.text?.trim() ? null : (p.text ?? null),
    tooDeep: html !== null && isDeeperThan(html, MAX_HTML_DEPTH),
    attachments: p.attachments.map((a) => ({
      cid: a.cid ?? null,
      filename: a.filename ?? null,
      contentType: a.contentType || null,
      size: a.size ?? a.content.length,
      content: a.content,
    })),
  };
}

/** Engine to worker: read this message. */
export interface ParseJob {
  id: number;
  source: Uint8Array;
}

/** Worker to engine. */
export type ParseWorkerMessage =
  | { kind: 'started' }
  | { kind: 'done'; id: number; value: ParsedSource }
  | { kind: 'failed'; id: number; message: string };

if (parentPort && (workerData as { role?: string } | null)?.role === PARSE_WORKER_ROLE) {
  const port = parentPort;
  const say = (m: ParseWorkerMessage): void => port.postMessage(m);
  port.on('message', (job: ParseJob) => {
    parseSource(job.source).then(
      (value) => say({ kind: 'done', id: job.id, value }),
      (e: unknown) => say({ kind: 'failed', id: job.id, message: String((e as Error)?.message ?? e).slice(0, 300) }),
    );
  });
  say({ kind: 'started' });
}
