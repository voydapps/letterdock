// Messages opened from .eml files (DESIGN-SPEC 3.14). Main reads the bytes and hands them over under
// an opaque token; this service parses them (mailparser, 10 s limit) and answers in the same shape as
// mailbox mail, so the message window shows them with the same code. Nothing is written to a mailbox,
// the database or the search index. A message lives until its window closes (`close`).
import type { EmailAddress } from 'mailparser';
import type { Address, AttachmentInfo, EmlComposeMode, EmlMessage, MessageBody, MessageHeader } from '../../shared/ipc';
import { EML_ERROR_TEXT, EML_MAX_BYTES, EML_MAX_OPEN, hasMsgMagic, type EmlErrorCode } from '../../shared/emlErrors';
import { AppException } from '../../shared/errors';
import { displayFileName } from '../../shared/fileName';
import type { PreviewList } from '../../shared/internal';
import type { EngineContext } from '../context';
import { hasRemoteImages, isPictureInText, makeSnippet } from './bodyUtils';
import { fallbackText, htmlToLines } from './fallbackBody';
import { MailReader, ParseFailure } from './mailReader';
import { parseSource, type ParsedSource } from './parseSource';
import { headerPart } from './unsubscribeService';

/** Same display cap as mailbox mail (see MessageService). */
const MAX_DISPLAY_BYTES = 25 * 1024 * 1024;
const MAX_CID_BYTES = 2 * 1024 * 1024;
const PARSE_TIMEOUT_MS = 10_000;
const MAX_ADDRESSES = 500;
const MAX_SUBJECT_CHARS = 2000;
/** Stand-in ids of a message that is not in a mailbox. Real ids are never negative. */
export const EML_HEADER_ID = -1;

/** The first bytes may carry a UTF-8 byte order mark. */
const BOM = [0xef, 0xbb, 0xbf];
const HEAD_BYTES = 64 * 1024;
const KNOWN_HEADERS = new Set([
  'from', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id', 'mime-version', 'content-type', 'content-transfer-encoding',
  'received', 'return-path', 'delivered-to', 'reply-to', 'sender', 'in-reply-to', 'references', 'x-mailer', 'user-agent',
  'authentication-results', 'list-id', 'x-original-to', 'resent-from', 'importance', 'priority', 'thread-topic',
]);

/**
 * Does the start of the file look like the header block of an email? mailparser accepts any bytes
 * (a text file simply becomes a body), so "not an email" needs its own check: the file must start
 * with `Name: value` header lines, at least one of them a well-known mail header, and no binary
 * bytes. An mbox "From " line in front is allowed.
 */
export function looksLikeEmail(buf: Uint8Array): boolean {
  let start = 0;
  if (buf.length >= 3 && BOM.every((b, i) => buf[i] === b)) start = 3;
  const head = Buffer.from(buf.buffer, buf.byteOffset + start, Math.min(buf.length - start, HEAD_BYTES)).toString('latin1');
  const lines = head.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  if (i < lines.length && /^From \S/.test(lines[i]!)) i++; // mbox separator
  let sawKnown = false;
  let sawHeader = false;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === '') break; // end of the header block
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0e-\x1f]/.test(line)) return false;
    if (/^[ \t]/.test(line)) {
      if (!sawHeader) return false;
      continue; // folded header line
    }
    const m = /^([A-Za-z][A-Za-z0-9-]*):/.exec(line);
    if (!m) return false;
    sawHeader = true;
    if (KNOWN_HEADERS.has(m[1]!.toLowerCase()) || /^x-/i.test(m[1]!)) sawKnown = true;
  }
  return sawHeader && sawKnown;
}

function isBlank(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) {
    const c = buf[i]!;
    if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return false;
  }
  return buf.length <= 4096;
}

function fail(code: EmlErrorCode): AppException {
  return new AppException('INVALID_INPUT', EML_ERROR_TEXT[code], { details: code });
}

function toAddresses(v: EmailAddress[] | undefined): Address[] {
  const out: Address[] = [];
  const add = (e: { name?: string; address?: string; group?: unknown[] }): void => {
    if (out.length >= MAX_ADDRESSES) return;
    if (e.group) {
      for (const g of e.group as { name?: string; address?: string }[]) add(g);
      return;
    }
    const address = e.address?.trim();
    if (!address) return;
    const a: Address = { address: address.slice(0, 320) };
    const name = e.name?.trim();
    if (name) a.name = name.slice(0, 200);
    out.push(a);
  };
  for (const e of v ?? []) add(e);
  return out;
}

interface FileAttachment {
  info: AttachmentInfo;
  content: Uint8Array;
}

interface Entry {
  token: string;
  fileName: string;
  filePath: string;
  raw: Buffer;
  message: EmlMessage;
  attachments: FileAttachment[];
}

const MAX_HEADER_BYTES = 256 * 1024;

/** The message could not be read: its subject, people and date, and a simple text version. */
async function headersOnly(raw: Buffer): Promise<ParsedSource> {
  const head = Buffer.concat([headerPart(raw).subarray(0, MAX_HEADER_BYTES), Buffer.from('\r\n\r\n')])
    .toString('latin1')
    // Without its type the parser does not look for parts that are not there.
    .replace(/^content-type:/gim, 'X-Content-Type:');
  const p = await parseSource(Buffer.from(head, 'latin1')).catch(() => {
    throw fail('unreadable');
  });
  return { ...p, html: null, text: fallbackText(raw), attachments: [] };
}

export type EmlComposeHook = (
  src: MessageBody,
  mode: EmlComposeMode,
  files: { filename: string; contentType: string; data: Uint8Array }[],
) => Promise<{ draftId: string }>;

export class EmlService {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly ctx: Pick<EngineContext, 'log'>,
    private readonly compose: EmlComposeHook,
    private readonly reader: MailReader = new MailReader(null, ctx.log),
  ) {}

  /** Number of messages kept in memory (tests). */
  get size(): number {
    return this.entries.size;
  }

  async open(req: { token: string; data: Uint8Array; fileName: string; filePath: string; mtimeMs: number }): Promise<{ subject: string }> {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(req.token) || this.entries.has(req.token)) {
      throw new AppException('INVALID_INPUT', 'The request was not valid.');
    }
    if (!(req.data instanceof Uint8Array)) throw fail('unreadable');
    if (this.entries.size >= EML_MAX_OPEN) throw fail('tooManyOpen');
    if (req.data.byteLength > EML_MAX_BYTES) throw fail('tooLarge');
    if (hasMsgMagic(req.data)) throw fail('msgUnsupported');
    const raw = Buffer.from(req.data.buffer, req.data.byteOffset, req.data.byteLength);
    // An empty file is an empty message, not an error (3.14.4).
    const empty = isBlank(raw);
    if (!empty && !looksLikeEmail(raw)) throw fail('notEmail');

    let parsed: ParsedSource | null = null;
    let incomplete = false;
    if (!empty) {
      try {
        parsed = await this.reader.read(raw, { limitMs: PARSE_TIMEOUT_MS });
        if (parsed.tooDeep) {
          incomplete = true;
          parsed = { ...parsed, html: null, text: parsed.text?.trim() ? parsed.text : htmlToLines(parsed.html ?? '') };
        }
      } catch (e) {
        if (e instanceof ParseFailure && e.reason === 'stopped') throw fail('unreadable');
        this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not parse an .eml file; showing its text');
        incomplete = true;
        parsed = await headersOnly(raw);
      }
    }
    const entry = await this.build(req, raw, parsed, incomplete);
    this.entries.set(req.token, entry);
    return { subject: entry.message.header.subject };
  }

  private async build(
    req: { token: string; fileName: string; filePath: string; mtimeMs: number },
    raw: Buffer,
    parsed: ParsedSource | null,
    incomplete: boolean,
  ): Promise<Entry> {
    const html = parsed?.html ?? null;
    const text = parsed?.text ?? null;
    const atts: FileAttachment[] = [];
    let index = 0;
    let named = 0;
    for (const a of parsed?.attachments ?? []) {
      index++;
      const cid = a.cid ?? null;
      const inline = !!cid && !!html && html.includes(`cid:${cid}`);
      let filename = a.filename ?? null;
      const contentType = a.contentType || 'application/octet-stream';
      // A nested message is an attachment (never opened inside this one): give it a useful name.
      if (!filename && /^message\/rfc822$/i.test(contentType)) {
        // Only the first 20 are named from their subject, so many nested parts cannot stretch the 10 s limit.
        filename = ++named <= 20 ? await this.nestedName(a.content) : 'message.eml';
      }
      filename = filename === null ? null : displayFileName(filename) || null;
      atts.push({
        info: { id: index, filename, contentType, size: a.size, contentId: cid, inline },
        content: a.content,
      });
    }
    const tooBig = raw.length > MAX_DISPLAY_BYTES;
    const date = parsed?.date ?? req.mtimeMs;
    const messageId = parsed?.messageId ?? null;
    const header: MessageHeader = {
      id: EML_HEADER_ID,
      accountId: '',
      folderId: -1,
      uid: 0,
      messageIdHeader: messageId,
      subject: (parsed?.subject ?? '').slice(0, MAX_SUBJECT_CHARS),
      from: toAddresses(parsed?.from)[0] ?? null,
      to: toAddresses(parsed?.to),
      cc: toAddresses(parsed?.cc),
      date,
      snippet: tooBig ? '' : makeSnippet(text, html),
      seen: true,
      flagged: false,
      answered: false,
      draft: false,
      // (A file that could not be read: its text tells that there are some. Forward then says so.)
      hasAttachments: atts.some((a) => !a.info.inline) || (incomplete && atts.length === 0 && /^content-disposition:[ \t]*attachment/im.test(raw.toString('latin1'))),
      size: raw.length,
      bodyCached: true,
    };
    const body: MessageBody = {
      id: EML_HEADER_ID,
      header,
      bcc: toAddresses(parsed?.bcc),
      replyTo: toAddresses(parsed?.replyTo),
      inReplyTo: parsed?.inReplyTo ?? null,
      references: parsed?.references ?? null,
      html: tooBig ? null : html,
      text: tooBig ? null : text,
      attachments: atts.map((a) => a.info),
      hasRemoteImages: tooBig ? false : hasRemoteImages(html),
      senderImagesAllowed: false, // "Always load" is for mailbox senders; a file only has "Load images"
      truncated: tooBig,
      ...(incomplete ? { notice: 'incomplete' as const } : {}),
    };
    return {
      token: req.token,
      fileName: req.fileName,
      filePath: req.filePath,
      raw,
      message: { token: req.token, fileName: req.fileName, filePath: req.filePath, header, body },
      attachments: atts,
    };
  }

  /** Name for a nested message (message/rfc822) that has none: its Subject, else "message". */
  private async nestedName(content: Uint8Array): Promise<string> {
    try {
      const p = await this.reader.read(content.subarray(0, 16 * 1024), { limitMs: 2000 });
      const s = (p.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
      return `${s || 'message'}.eml`;
    } catch {
      return 'message.eml';
    }
  }

  private require(token: string): Entry {
    const e = this.entries.get(token);
    if (!e) throw new AppException('NOT_FOUND', 'This message is no longer available. Open the file again.');
    return e;
  }

  get(token: string): EmlMessage {
    return this.require(token).message;
  }

  close(token: string): void {
    this.entries.delete(token);
  }

  closeAll(): void {
    this.entries.clear();
  }

  cidData(token: string, contentId: string): { contentType: string; data: Uint8Array } | null {
    const a = this.require(token).attachments.find((x) => x.info.contentId === contentId);
    if (!a || a.content.length > MAX_CID_BYTES) return null;
    return { contentType: a.info.contentType, data: new Uint8Array(a.content) };
  }

  rawSource(token: string): { source: string } {
    return { source: this.require(token).raw.toString('utf8') };
  }

  attachment(token: string, attachmentId: number): { filename: string; contentType: string; data: Uint8Array } {
    const a = this.require(token).attachments.find((x) => x.info.id === attachmentId);
    if (!a) throw new AppException('NOT_FOUND', 'The attachment is no longer in the message.');
    return {
      filename: a.info.filename ?? `attachment-${a.info.id}`,
      contentType: a.info.contentType,
      data: new Uint8Array(a.content),
    };
  }

  /** The files of the message, in the order of the window (DESIGN-SPEC 3.17). */
  previewList(token: string, attachmentId: number): PreviewList {
    const files = this.require(token).attachments.filter((a) => !a.info.inline);
    if (!files.some((a) => a.info.id === attachmentId)) throw new AppException('NOT_FOUND', 'The attachment is no longer in the message.');
    return { messageId: null, accountId: null, folderId: null, files: files.map((a) => ({ id: a.info.id, filename: a.info.filename, size: a.info.size })) };
  }

  attachments(token: string): { filename: string; contentType: string; data: Uint8Array }[] {
    return this.require(token)
      .attachments.filter((a) => !a.info.inline)
      .map((a) => ({
        filename: a.info.filename ?? `attachment-${a.info.id}`,
        contentType: a.info.contentType,
        data: new Uint8Array(a.content),
      }));
  }

  /** Reply / Reply all / Forward: the draft is built now, so compose never needs the token. */
  async composeFrom(token: string, mode: EmlComposeMode): Promise<{ draftId: string }> {
    const e = this.require(token);
    const files =
      mode === 'forward'
        ? e.attachments
            .filter((a) => !isPictureInText(a.info))
            .map((a) => ({
              filename: a.info.filename ?? `attachment-${a.info.id}`,
              contentType: a.info.contentType,
              data: a.content,
            }))
        : [];
    return this.compose(e.message.body, mode, files);
  }
}
