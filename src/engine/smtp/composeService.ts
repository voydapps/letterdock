// Compose, drafts, send and the outbox (ARCHITECTURE 5.7).
//
// Sending is always queued: compose.send stores the finished message in the outbox and starts the
// real SMTP send after the undo-send delay. outbox.cancel inside that window is "Undo send".
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  Account,
  Address,
  AttachDataReq,
  ComposeDraft,
  ComposeMode,
  DraftAttachment,
  DraftSyncState,
  MessageBody,
  MessageId,
  MissingAttachment,
  OutboxCancelRes,
  OutboxItem,
  PrepareComposeReq,
  SaveDraftRes,
  SendReq,
  SendRes,
} from '../../shared/ipc';
import { isDiskFull, AppException, makeError, toAppError } from '../../shared/errors';
import { displayFileName } from '../../shared/fileName';
import { MISSING_HELP, missingFilesText, stillMissing, withHave } from '../../shared/missingFiles';
import { replaceControlChars } from '../../shared/safety';
import { findProviderByHost } from '../../shared/providers';
import { isValidEmail } from '../accounts/autodiscover';
import type { SendNowResult } from '../../shared/internal';
import type { DraftsApi, EngineContext, SendPoint } from '../context';
import { draftContent, outboxLink, outboxMeta, parseColumn } from '../db/json';
import { ComposeRepo, type DraftStateRow, type MissingFile, type OutboxRow } from '../db/repos/composeRepo';
import type { MessageRow } from '../db/repos/messageRepo';
import { isTransientRefusal, mapNetworkError } from '../imap/errors';
import type { FetchedLike } from '../imap/parse';
import { answered, upsertFetched } from '../imap/syncFolder';
import type { SessionManager } from '../imap/sessionManager';
import { toSequenceSet } from '../imap/syncDiff';
import { deletingFiles, usingFiles } from '../messages/attachmentFiles';
import { isPictureInText, makeSnippet, safeFileName } from '../messages/bodyUtils';
import type { ActionService } from '../messages/actionService';
import { rowKey } from '../messages/identity';
import type { MessageService } from '../messages/messageService';
import {
  addressList,
  buildRaw,
  forwardSubject,
  generateMessageId,
  initialHtml,
  parseMailto,
  quotableText,
  replyRecipients,
  replyReferences,
  replySubject,
  signatureHtml,
  textToHtml,
  withBccHeader,
} from './mime';
import type { Transporter } from 'nodemailer';
import { within } from '../within';
import { REPAIR_LOOSE_KEY } from '../db/essentials';
import { lastWithDate, markUpload, markWord, sortCopies, uidWord } from './draftCopies';
import { SentFolder } from './sentFolder';
import { SentWatch } from './sentWatch';
import { sendOnce } from './smtpSend';
import { createSmtpTransport } from './transport';

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

/** Keep only usable addresses: half-typed text such as "dm" must never be stored or shown as a recipient. */
function validOnly(list: Address[] | undefined): Address[] {
  return (list ?? []).filter((a) => isValidEmail(a.address));
}

/** The saved text of a draft, without recipients that are not real addresses. Null when it is damaged. */
function parseContent(json: string | null): SendReq | null {
  const c = parseColumn(draftContent, json);
  if (!c) return null;
  return { ...c, to: validOnly(c.to), cc: validOnly(c.cc), bcc: validOnly(c.bcc) };
}
/** What could be copied for a new draft, and what not. */
interface Copied {
  attachments: DraftAttachment[];
  missing: MissingAttachment[];
}

const forWindow = ({ filename, reason, original }: MissingAttachment): MissingAttachment => ({ filename, reason, ...(original ? { original } : {}) });

/** The message has files, but nobody knows which: it could not be read or stored, or it is too large. */
function unknownFiles(src: MessageBody): MissingAttachment[] {
  if (src.attachments.length > 0 || !src.header.hasAttachments || !(src.notice || src.truncated)) return [];
  return [{ filename: null, original: true, reason: src.notice === 'diskFull' ? 'diskFull' : src.truncated ? 'tooLarge' : 'unreadable' }];
}

/** The same file? (Its bytes are not compared.) */
const fileKey = (f: { filename: string | null; size: number }): string => `${f.size} ${f.filename ?? ''}`;

const isFile = (path: string): Promise<boolean> => stat(path).then((s) => s.isFile(), () => false);

/** "Send" was refused because a file is missing. Sooner than this, a second one is the same click. */
const SEND_AGAIN_MS = 1000;
/** Edit and Forward wait this long for files that are only on the server; then the window says that they are missing. */
const FILES_WAIT_MS = 10_000;
const RETRY_DELAYS_MS = [10_000, 60_000, 5 * 60_000];
const FILE_KEEP_MS = 14 * 24 * 3600 * 1000;
const DRAFT_PUSH_DELAY_MS = 1500;
const DRAFT_RETRY_MS = 30_000;
/** A message that may have been sent: when to look into the Sent folder (some servers file their copy late). */
const SENT_CHECK_DELAYS_MS = [0, 15_000, 60_000, 5 * 60_000];
/** Such a look could not be done (the connection broke, the server was busy): again after these pauses. */
const SENT_LOOK_RETRY_MS = [2000, 5000, 15_000];
/** The follow-up work of a sent message failed for a passing reason: try again after this. */
const BEING_SENT = 'This message is already being sent. You can find it in the Outbox.';
const PLANNED = 'This message is already scheduled. To change it, choose Cancel send in Scheduled first.';
const FOLLOW_UP_RETRY_MS = 60_000;
type AppendRefusal = Error & { responseStatus?: string; serverResponseCode?: string; responseText?: string };
/** No step of an Outbox row waits longer than this (the longest pause is 5 minutes). */
const MAX_STEP_WAIT_MS = 10 * 60_000;
const PLANNING = 'This message is being scheduled right now. Try again in a moment.';
/** The copy in Sent: give up when an account that is online refuses to take it for this long. */
const COPY_GIVE_UP_MS = 7 * 24 * 3600 * 1000;
/** Draft data that no list shows is looked at when it is older than this. (A window may still use a newer one.) */
const QUIET_DRAFT_MS = 7 * 24 * 3600 * 1000;
/** A file in the outbox folder that no row points to is deleted when it is older than this. */
const ORPHAN_FILE_MS = 24 * 3600 * 1000;

const NOT_CONFIRMED = 'The connection to the mail server was lost before it confirmed the message.';
const NOT_CONFIRMED_CLOSED = 'Letterdock closed before the mail server confirmed the message.';
const NOT_LOOKED = 'Letterdock could not look into your Sent folder, so it was not sent again.';
const DAMAGED = 'This message is damaged and cannot be sent. Delete it and write it again.';

/** The same message? (Addresses and attachments are cleaned the same way on both sides.) */
function sameContent(a: SendReq | null, b: SendReq | null): boolean {
  return a !== null && b !== null && contentKey(a) === contentKey(b);
}

function contentKey(c: SendReq): string {
  const people = (l: Address[]) => l.map((x) => [x.name ?? '', x.address.toLowerCase()]);
  return JSON.stringify([c.accountId, people(c.to), people(c.cc), people(c.bcc), c.subject, c.html, c.attachmentTokens]);
}

const contentHash = (c: SendReq): string => createHash('sha256').update(contentKey(cleaned(c))).digest('hex');

/** As it is stored. */
const cleaned = (r: SendReq): SendReq => ({ ...r, to: validOnly(r.to), cc: validOnly(r.cc), bcc: validOnly(r.bcc) });

export interface OutboxMeta {
  /** Set when the message comes from a scheduled send (DESIGN-SPEC 3.11). */
  scheduledId?: number;
  req: SendReq;
  mode: ComposeMode;
  sourceMessageId: MessageId | null;
  /** Fingerprint of that message: its id may belong to another mail when the send is done. */
  sourceKey?: string | null;
  messageId: string;
  inReplyTo: string | null;
  references: string | null;
}

/** What the server has after an upload. */
interface Uploaded {
  /** The new copy (not known when the server does not tell and cannot search). */
  uid: number | undefined;
  uidvalidity: number;
  /** Copies with the same Message-ID that another PC wrote. */
  others: FetchedLike[];
}

const copyKey = (accountId: string, messageId: string) => `${accountId}\n${messageId}`;

export class ComposeService implements DraftsApi {
  private repo: ComposeRepo;
  private readonly sent: SentFolder;
  private readonly sentWatch: SentWatch;
  /** Outbox rows: the next step of each, and the steps that run now. */
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  private running = new Map<number, Promise<void>>();
  /** Rows whose next step came up while one was running. */
  private again = new Set<number>();
  /** Messages the server took while the app runs: true even when writing that down failed. */
  private accepted = new Set<number>();
  /** How often the Sent folder was searched for a message that may have been sent (`failed`: could not look, in a row). */
  private checks = new Map<number, { looks: number; failed: number }>();
  /**
   * Unclear messages that may be sent again although nobody can look into Sent: the user was told that and chose
   * "Send again" once more, or a look before an earlier try did not find them. Until sent, or failed for good.
   */
  private sendAnyway = new Set<number>();
  /** OAuth sends that were refused once and get one try with a brand-new access token. */
  private forceRefresh = new Set<number>();
  private refreshTried = new Set<number>();
  private inflight = new Set<Promise<void>>();
  private stopped = false;
  /** Draft uploads: timers, running ones, and the upload state of drafts whose server copy is old. */
  /** Orders ("Send", "Send later") that are being carried out, by draft. */
  private readonly orders = new Map<string, { kind: 'send' | 'plan'; req: SendReq; sendAt: number | null; run: Promise<unknown> }>();
  /** What was sent while the app runs, by draft: a hash of it. */
  private readonly sentTexts = new Map<string, string>();
  private pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pushing = new Set<string>();
  /** Uploads that are running, by account and Message-ID (a delete of the server copy waits for them). */
  private pushRuns = new Map<string, Promise<void>>();
  private purging = new Map<string, Promise<void>>();
  private purgeAgain = new Set<string>();
  private syncState = new Map<string, { accountId: string; state: DraftSyncState }>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
    private readonly messages: MessageService,
    private readonly actions: ActionService,
  ) {
    this.repo = new ComposeRepo(ctx.db);
    this.sent = new SentFolder(ctx, sessions);
    this.sentWatch = new SentWatch(ctx, sessions);
    ctx.drafts = this;
  }

  // ---------- lifecycle ----------

  /** Go on with the Outbox where the last run stopped, and tidy old files. */
  start(): void {
    this.stopped = false;
    this.sentWatch.start();
    for (const row of this.repo.listOutbox()) {
      try {
        if (this.running.has(row.id)) continue;
        this.ctx.scheduler?.recover(row.id);
        this.recover(row);
      } catch (e) {
        // For example a full disk. The next step begins with the same.
        this.ctx.log.error({ outboxId: row.id, err: String((e as Error)?.message ?? e) }, 'could not go on with an Outbox row');
        this.schedule(row.id, this.ctx.now() + (this.ctx.outboxRetryMs ?? FOLLOW_UP_RETRY_MS));
      }
    }
    try {
      this.dropEmptyDrafts();
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not tidy the drafts');
    }
    void this.gcFiles().catch(() => undefined);
    // Drafts that were not uploaded before the app closed: show them as waiting, then upload.
    for (const d of this.repo.dirtyDrafts()) {
      try {
        this.restoreDirty(d);
      } catch (e) {
        this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not restore a draft');
        this.schedulePush(d.draft_id, Math.max(0, this.ctx.draftRetryMs ?? DRAFT_RETRY_MS));
      }
    }
  }

  /** What the last run left behind (see "send & outbox" below for the states). */
  private recover(row: OutboxRow): void {
    const now = this.ctx.now();
    if (this.accepted.has(row.id)) return this.schedule(row.id, now);
    switch (row.state) {
      case 'queued':
        this.schedule(row.id, Math.max(row.send_after, now));
        break;
      case 'sending':
        if (row.data_at === null) {
          // The server never got the end of the message, so it cannot have delivered it.
          this.repo.updateOutbox(row.id, { state: 'queued' });
          this.schedule(row.id, now);
        } else {
          this.setUnclear(row, NOT_CONFIRMED_CLOSED);
        }
        break;
      case 'sent':
        // With a note for the user: give the window a moment to be there.
        this.schedule(row.id, row.settled !== 1 && row.last_error ? now + 5000 : now);
        break;
      case 'failed':
        if (row.maybe_sent === 1) this.schedule(row.id, now);
    }
  }

  /** `limitMs`: do not wait longer than this for a send that is running (quit). Default: until it is over. */
  async shutdown(limitMs?: number): Promise<void> {
    this.stopped = true;
    this.sentWatch.stop();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const t of this.pushTimers.values()) clearTimeout(t);
    this.pushTimers.clear();
    if (limitMs !== undefined) {
      await within(Promise.allSettled([...this.running.values()]), limitMs);
      return;
    }
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /** Wait for sends in progress (tests). */
  async drain(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /** The network came back: try queued messages that were waiting for a retry now. */
  onOnline(): void {
    for (const row of this.repo.listOutbox()) {
      if (row.state === 'queued' && row.attempts > 0) this.schedule(row.id, this.ctx.now());
    }
    for (const d of this.repo.dirtyDrafts()) {
      if (this.syncState.get(d.draft_id)?.state !== 'saving') this.schedulePush(d.draft_id, 0);
    }
  }

  private async gcFiles(): Promise<void> {
    const keep = this.repo.referencedTokens();
    for (const f of this.repo.filesOlderThan(this.ctx.now() - FILE_KEEP_MS)) {
      if (keep.has(f.token)) continue; // a draft, an unsent or a scheduled message still needs it
      this.repo.deleteFile(f.token);
      await rm(dirname(f.path), { recursive: true, force: true }).catch(() => undefined);
    }
    // After a repair of the database files without a row can be the only copy of a message: they are moved
    // aside by db/open.ts. As long as that did not work, delete nothing.
    if (this.ctx.db.prepare('SELECT 1 FROM kv WHERE k = ?').get(REPAIR_LOOSE_KEY)) return;
    // A file is written before its row: a crash in between leaves a file (for the compose window: a folder) without one.
    for (const folder of ['outbox', 'scheduled', 'compose'] as const) {
      const dir = join(this.ctx.dataDir, folder);
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const path = join(dir, name);
        const st = await stat(path).catch(() => null);
        if (!st || Date.now() - st.mtimeMs <= ORPHAN_FILE_MS) continue;
        await deletingFiles(path, async () => {
          if (!this.repo.ownedFiles(folder).has(name)) await rm(path, { recursive: true, force: true });
        });
      }
    }
  }

  // ---------- attachments ----------

  private cleanName(name: string): string {
    return replaceControlChars(name).trim().slice(0, 255) || 'attachment';
  }

  /** Copy a file into the data folder and hand out an opaque token (never the path). */
  async registerFile(
    path: string,
    filename: string,
    contentType: string,
  ): Promise<DraftAttachment> {
    const st = await stat(path).catch(() => null);
    if (!st || !st.isFile()) throw new AppException('NOT_FOUND', 'That file could not be found.');
    const name = this.cleanName(filename);
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new AppException('INVALID_INPUT', `"${name}" is larger than 25 MB.`);
    }
    return this.storeFile(name, st.size, contentType, (dest) => copyFile(path, dest));
  }

  async attachData(req: AttachDataReq): Promise<DraftAttachment> {
    if (req.data.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new AppException('INVALID_INPUT', `"${req.filename}" is larger than 25 MB.`);
    }
    const name = this.cleanName(req.filename);
    return this.storeFile(name, req.data.byteLength, req.contentType, (dest) => writeFile(dest, req.data));
  }

  /** The file in its own folder, then its row. Both or nothing. */
  private storeFile(name: string, size: number, contentType: string, write: (dest: string) => Promise<void>): Promise<DraftAttachment> {
    const dir = join(this.ctx.dataDir, 'compose', randomUUID());
    return usingFiles(dir, async () => {
      try {
        await mkdir(dir, { recursive: true });
        const dest = join(dir, safeFileName(name, 'attachment'));
        await write(dest);
        return this.insertFile(dest, name, size, contentType);
      } catch (e) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw e;
      }
    });
  }

  private insertFile(
    path: string,
    filename: string,
    size: number,
    contentType: string,
  ): DraftAttachment {
    const token = `file:${randomUUID()}`;
    const type = contentType.trim() || 'application/octet-stream';
    this.repo.insertFile({
      token,
      path,
      filename,
      size,
      content_type: type,
      created_at: this.ctx.now(),
    });
    return { tokenId: token, filename, size, contentType: type };
  }

  /** The files of a saved draft that can still be attached, and those that are gone. */
  private async filesOf(tokens: string[]): Promise<{ attachments: DraftAttachment[]; lost: MissingFile[] }> {
    const attachments: DraftAttachment[] = [];
    const lost: MissingFile[] = [];
    for (const token of tokens) {
      const f = this.repo.file(token);
      if (f && (await isFile(f.path))) attachments.push(...this.attachmentsFor([token]));
      else lost.push({ filename: f?.filename ?? null, reason: 'gone', have: 0, token });
    }
    return { attachments, lost };
  }

  private get filesWaitMs(): number {
    return this.ctx.filesWaitMs?.compose ?? FILES_WAIT_MS;
  }

  /**
   * The files of a saved draft, and all that is missing. A file that is gone from this PC comes back from the copy of the
   * draft on the server. `onlyThere`: that copy has (or may have) a file that this PC does not have, so it must stay.
   */
  private async savedFiles(d: DraftStateRow, content: SendReq): Promise<{ attachments: DraftAttachment[]; missing: MissingFile[]; onlyThere: boolean }> {
    let { attachments, lost } = await this.filesOf(content.attachmentTokens);
    let onlyThere = false;
    const row = this.localRow(d);
    if (lost.length > 0 && !d.check_mid && (d.server_folder_id !== null || d.known_copies || (row?.uid ?? 0) > 0)) {
      const load = row ? this.messages.filesInMail(row.id).catch(() => undefined) : undefined;
      const there = load && (await within(load, this.filesWaitMs))?.filter((f) => !f.cid);
      if (there) {
        await this.putBack(lost, there);
        ({ attachments, lost } = await this.filesOf(content.attachmentTokens));
      }
      const here = attachments.map(fileKey);
      onlyThere = lost.length > 0 && (!there || there.some((f) => {
        const at = here.indexOf(fileKey(f));
        if (at >= 0) here.splice(at, 1);
        return at < 0;
      }));
    }
    const known = this.stillMissing(d.draft_id, attachments);
    return { attachments, missing: [...known, ...lost.filter((l) => !known.some((k) => k.token === l.token))], onlyThere };
  }

  /** Writes lost files again, to the place where they were. */
  private async putBack(lost: MissingFile[], from: { filename: string | null; size: number; content: Uint8Array }[]): Promise<void> {
    for (const { token } of lost) {
      const f = token === undefined ? null : this.repo.file(token);
      const found = f && from.find((x) => fileKey(x) === fileKey(f));
      if (!f || !found) continue;
      const dir = dirname(f.path);
      await usingFiles(dir, async () => {
        await mkdir(dir, { recursive: true });
        await writeFile(f.path, found.content);
      }).catch(async (e: unknown) => {
        this.ctx.log.warn({ err: toAppError(e).code }, 'could not put a file of a draft back');
        await rm(f.path, { force: true }).catch(() => undefined); // (half a file)
      });
    }
  }

  /** Copies for another draft: the files of a draft go when it is sent or thrown away. */
  private async copiesOf(files: DraftAttachment[]): Promise<Copied> {
    const out: Copied = { attachments: [], missing: [] };
    for (const a of files) {
      try {
        out.attachments.push(await this.registerFile(this.repo.file(a.tokenId)!.path, a.filename, a.contentType));
      } catch (e) {
        out.missing.push(this.notCopied(a, e));
      }
    }
    return out;
  }

  /** Remember what a draft should have and does not have. `told`: "Send" said so already. */
  private noteMissing(draftId: string, attached: { filename: string }[], files: MissingFile[], told: number | null = null): void {
    const note = withHave(files, attached);
    this.repo.setMissing(draftId, note.length > 0 ? { told, files: note } : null);
  }

  /** What is still missing: not what the user has added since. */
  private stillMissing(draftId: string, attached: { filename: string }[]): MissingFile[] {
    return stillMissing(this.repo.missing(draftId)?.files ?? [], attached);
  }

  /**
   * No message leaves without one of its files unnoticed: the first "Send" is refused with their names. When the user sends
   * it again, it goes. (Not at once: the second click of a double click has not read anything.)
   */
  private askMissing(draftId: string, attached: { filename: string }[]): void {
    const files = this.stillMissing(draftId, attached);
    if (files.length === 0) return;
    const now = this.ctx.now();
    const { told, files: noted } = this.repo.missing(draftId)!;
    if (told !== null && now - told >= SEND_AGAIN_MS) return;
    this.repo.setMissing(draftId, { told: now, files: noted });
    throw new AppException('INVALID_INPUT', missingFilesText(files) + MISSING_HELP);
  }

  attachmentsFor(tokens: string[]): DraftAttachment[] {
    const out: DraftAttachment[] = [];
    for (const t of tokens) {
      const f = this.repo.file(t);
      if (f) {
        out.push({ tokenId: f.token, filename: f.filename, size: f.size, contentType: f.content_type });
      }
    }
    return out;
  }

  /** Copies of the files of a message, and those that could not be copied: the user has to know about every one. */
  private async forwardAttachments(src: MessageBody): Promise<Copied> {
    const attachments: DraftAttachment[] = [];
    const missing: MissingAttachment[] = [];
    const copy = (id: number) => this.messages.withAttachment(id, (f) => this.registerFile(f.path, f.filename, f.contentType));
    for (const [place, a] of src.attachments.entries()) {
      if (isPictureInText(a)) continue;
      try {
        attachments.push(
          await copy(a.id).catch(async (e: unknown) => {
            if (toAppError(e).code !== 'NOT_FOUND') throw e;
            // The mail was stored again meanwhile, and this part got another number: find it by its place in the mail.
            const now = (await this.messages.get(src.id)).attachments[place];
            if (!now || now.id === a.id || now.filename !== a.filename || now.size !== a.size || now.contentType !== a.contentType) throw e;
            return copy(now.id);
          }),
        );
      } catch (e) {
        missing.push(this.notCopied(a, e));
      }
    }
    // The row of a draft written here has no list of files: its saved data has it.
    const own = src.attachments.length > 0 ? null : this.repo.draftByRow(src.id);
    const content = parseContent(own?.content_json ?? null);
    if (own && content) {
      const saved = await this.savedFiles(own, content);
      const copied = await this.copiesOf(saved.attachments);
      return { attachments: copied.attachments, missing: [...saved.missing.map(forWindow), ...copied.missing] };
    }
    const unknown = unknownFiles(src);
    if (unknown.length === 0 && (src.filesUnknown || this.ctx.messages.filesUnknown(src.id))) unknown.push({ filename: null, original: true, reason: 'offline' });
    return { attachments, missing: [...missing, ...unknown] };
  }

  private notCopied(a: { filename: string | null; size: number }, e: unknown): MissingAttachment {
    const { code } = toAppError(e);
    this.ctx.log.warn({ err: code }, 'could not copy an attachment for forward');
    const reason =
      a.size > MAX_ATTACHMENT_BYTES ? 'tooLarge' : isDiskFull(e) ? 'diskFull' : code === 'NOT_FOUND' ? 'gone' : code === 'INTERNAL' ? 'unreadable' : 'offline';
    return { filename: a.filename, reason };
  }

  // ---------- prepare ----------

  private requireAccount(id: string): Account {
    const a = this.ctx.accounts.get(id);
    if (!a) throw new AppException('NOT_FOUND', 'Account not found.');
    return a;
  }

  async prepare(req: PrepareComposeReq): Promise<ComposeDraft> {
    if (req.draftId) return this.reopen(req.draftId);
    if (req.draftMessageId !== undefined) {
      // A draft we wrote ourselves opens from the saved text (full formatting, attachments).
      const own = this.repo.draftByRow(req.draftMessageId);
      if (own && parseContent(own.content_json)) return this.reopen(own.draft_id);
      return this.fromServerDraft(req.draftMessageId, own?.draft_id);
    }

    const mode = req.mode;
    const draftId = randomUUID();
    if (mode === 'new') {
      const account = req.accountId
        ? this.requireAccount(req.accountId)
        : (this.ctx.accounts.list().find((a) => a.enabled) ?? this.ctx.accounts.list()[0]);
      if (!account) throw new AppException('INVALID_INPUT', 'Add an account before writing mail.');
      const mt = req.mailto ? parseMailto(req.mailto) : null;
      let html = initialHtml({ mode: 'new', signature: account.signature });
      if (mt?.body) html = `<p>${textToHtml(mt.body)}</p>` + signatureHtml(account.signature);
      return this.createDraft(
        draftId,
        account,
        'new',
        {
          to: mt?.to ?? [],
          cc: mt?.cc ?? [],
          bcc: mt?.bcc ?? [],
          subject: mt?.subject ?? '',
          html,
          attachments: [],
        },
        null,
        null,
        null,
      );
    }

    if (req.sourceMessageId === undefined) {
      throw new AppException('INVALID_INPUT', 'Choose a message to reply to or forward.');
    }
    const row = this.ctx.messages.row(req.sourceMessageId);
    if (!row) throw new AppException('NOT_FOUND', 'The original message is no longer available.');
    const account = this.requireAccount(row.account_id);
    const src = await this.messages.get(row.id, false, this.filesWaitMs);
    const html = initialHtml({ mode, signature: account.signature, source: src, onFail: this.quoteFailed });
    if (mode === 'forward') {
      const files = await this.forwardAttachments(src);
      return this.createDraft(
        draftId,
        account,
        mode,
        {
          to: [],
          cc: [],
          bcc: [],
          subject: forwardSubject(src.header.subject),
          html,
          ...files,
        },
        row.id,
        null,
        null,
      );
    }
    const own = this.ctx.accounts.list().map((a) => a.email);
    const rcpt = replyRecipients(src, own, mode === 'replyAll');
    return this.createDraft(
      draftId,
      account,
      mode,
      {
        to: rcpt.to,
        cc: rcpt.cc,
        bcc: [],
        subject: replySubject(src.header.subject),
        html,
        attachments: [],
      },
      row.id,
      src.header.messageIdHeader,
      replyReferences({ references: src.references, messageId: src.header.messageIdHeader }),
    );
  }

  /**
   * Reply, Reply all or Forward of a message that is not in a mailbox (an opened .eml file, DESIGN-SPEC
   * 3.14). Uses the default account (the first one that is turned on). The draft is saved at once with
   * its body and attachment files, so `compose.prepare({ draftId })` can open it without the file.
   *
   * Note (DESIGN-SPEC 3.16): a file-mode reply has no source row in the database, so there is no `sourceMessageId`
   * and `markReplied` is never called for it. Nothing is marked as replied or forwarded; that is intended.
   */
  async prepareFromParsed(
    src: MessageBody,
    mode: Exclude<ComposeMode, 'new'>,
    files: { filename: string; contentType: string; data: Uint8Array }[],
  ): Promise<{ draftId: string }> {
    const list = this.ctx.accounts.list();
    const account = list.find((a) => a.enabled) ?? list[0];
    if (!account) throw new AppException('INVALID_INPUT', 'Add an account to reply.');
    const draftId = randomUUID();
    const html = initialHtml({ mode, signature: account.signature, source: src, onFail: this.quoteFailed });
    const attachments: DraftAttachment[] = [];
    const missing: MissingAttachment[] = [];
    if (mode === 'forward') {
      for (const f of files) {
        try {
          attachments.push(await this.attachData({ filename: f.filename, contentType: f.contentType, data: f.data }));
        } catch (e) {
          missing.push(this.notCopied({ filename: f.filename, size: f.data.byteLength }, e));
        }
      }
      missing.push(...unknownFiles(src));
    }
    let fields: Pick<ComposeDraft, 'to' | 'cc' | 'bcc' | 'subject'>;
    let inReplyTo: string | null = null;
    let references: string | null = null;
    if (mode === 'forward') {
      fields = { to: [], cc: [], bcc: [], subject: forwardSubject(src.header.subject) };
    } else {
      const rcpt = replyRecipients(src, list.map((a) => a.email), mode === 'replyAll');
      fields = { to: rcpt.to, cc: rcpt.cc, bcc: [], subject: replySubject(src.header.subject) };
      inReplyTo = src.header.messageIdHeader;
      references = replyReferences({ references: src.references, messageId: src.header.messageIdHeader });
    }
    const draft = this.createDraft(draftId, account, mode, { ...fields, html, attachments, missing }, null, inReplyTo, references);
    const row = this.repo.draft(draftId)!;
    const content: SendReq = {
      draftId,
      accountId: account.id,
      to: validOnly(draft.to),
      cc: validOnly(draft.cc),
      bcc: [],
      subject: draft.subject,
      html: draft.html,
      attachmentTokens: attachments.map((a) => a.tokenId),
    };
    // Saved text, but no Drafts-folder row and no upload (server_dirty stays 0): the compose window
    // reads it back once, and an untouched draft is discarded when that window closes.
    this.repo.upsertDraft({ ...row, content_json: JSON.stringify(content) });
    return { draftId };
  }

  private createDraft(
    draftId: string,
    account: Account,
    mode: ComposeMode,
    { missing = [], ...f }: Pick<ComposeDraft, 'to' | 'cc' | 'bcc' | 'subject' | 'html' | 'attachments'> & Partial<Copied>,
    sourcePk: MessageId | null,
    inReplyTo: string | null,
    references: string | null,
    messageId?: string,
  ): ComposeDraft {
    this.repo.upsertDraft({
      draft_id: draftId,
      account_id: account.id,
      mode,
      source_message_pk: sourcePk,
      in_reply_to: inReplyTo,
      references_h: references,
      message_id: messageId ?? generateMessageId(account.email),
      content_json: null,
      server_folder_id: null,
      updated_at: this.ctx.now(),
      local_message_pk: null,
      server_dirty: 0,
      rev: 0,
      source_key: this.keyOf(sourcePk),
    });
    this.noteMissing(draftId, f.attachments, missing.map((m) => ({ ...m, have: 0 })));
    return { draftId, accountId: account.id, mode, inReplyToMessageId: sourcePk, ...f, ...(missing.length > 0 ? { missingAttachments: missing } : {}) };
  }

  private keyOf(messagePk: MessageId | null): string | null {
    const row = messagePk === null ? null : this.ctx.messages.row(messagePk);
    return row ? rowKey(row) : null;
  }

  /** Reopen a draft that was saved or whose send was undone. */
  private async reopen(draftId: string): Promise<ComposeDraft> {
    const d = this.repo.draft(draftId);
    const content = parseContent(d?.content_json ?? null);
    if (!d || !content) {
      throw new AppException('NOT_FOUND', 'This draft is no longer available.');
    }
    const { attachments, missing, onlyThere } = await this.savedFiles(d, content);
    if (onlyThere) {
      // As in fromServerDraft: saving would replace the only copy with the file. This is a draft of its own.
      const copied = await this.copiesOf(attachments);
      const { to, cc, bcc, subject, html } = content;
      const files = { attachments: copied.attachments, missing: [...missing.map(forWindow), ...copied.missing] };
      const draft = this.createDraft(randomUUID(), this.requireAccount(d.account_id), d.mode as ComposeMode, { to, cc, bcc, subject, html, ...files }, d.source_message_pk, d.in_reply_to, d.references_h);
      this.repo.upsertDraft({ ...this.repo.draft(draft.draftId)!, source_key: d.source_key ?? null });
      return draft;
    }
    this.noteMissing(draftId, attachments, missing); // (a new window: it asks again)
    return {
      draftId,
      accountId: d.account_id,
      to: content.to,
      cc: content.cc,
      bcc: content.bcc,
      subject: content.subject,
      html: content.html,
      inReplyToMessageId: d.source_message_pk,
      mode: d.mode as ComposeMode,
      attachments,
      ...(missing.length > 0 ? { missingAttachments: missing.map(forWindow) } : {}),
      pausedSendAt: d.paused_send_at ?? null,
    };
  }

  /** The "scheduling is paused" strip was shown: forget the old time. */
  clearPaused(draftId: string): void {
    this.repo.setPausedSendAt(draftId, null);
  }

  /**
   * Edit a draft message from a Drafts folder. Formatting is reduced to text (safe by design).
   * `opened`: it was opened before and not saved since. It stays that draft, so a window that still shows it is found.
   */
  private async fromServerDraft(messageId: MessageId, opened?: string): Promise<ComposeDraft> {
    const row = this.ctx.messages.row(messageId);
    if (!row) throw new AppException('NOT_FOUND', 'The draft is no longer available.');
    const folder = this.ctx.folders.row(row.folder_id);
    if (folder?.role !== 'drafts') {
      throw new AppException('INVALID_INPUT', 'This message is not a draft.');
    }
    const account = this.requireAccount(row.account_id);
    const src = await this.messages.get(row.id, false, this.filesWaitMs);
    const files = await this.forwardAttachments(src);
    const before = opened === undefined ? null : this.repo.draft(opened);
    if (before && parseContent(before.content_json)) return this.reopen(before.draft_id); // saved meanwhile
    if (files.missing.length > 0) {
      // Saving replaces the copy on the server, and that is the only one with the missing file. So this is a draft of its
      // own, and the other one stays as it is.
      return this.createDraft(
        randomUUID(),
        account,
        'new',
        { to: src.header.to, cc: src.header.cc, bcc: src.bcc, subject: src.header.subject, html: `<div>${textToHtml(quotableText(src))}</div>`, ...files },
        null,
        src.inReplyTo,
        src.references,
      );
    }
    const draftId = before?.draft_id ?? randomUUID();
    const draft = this.createDraft(
      draftId,
      account,
      'new',
      {
        to: src.header.to,
        cc: src.header.cc,
        bcc: src.bcc,
        subject: src.header.subject,
        html: `<div>${textToHtml(quotableText(src))}</div>`,
        attachments: files.attachments,
      },
      null,
      src.inReplyTo,
      src.references,
      before?.message_id ?? src.header.messageIdHeader ?? undefined,
    );
    // This session now owns the draft: older sessions with the same Message-ID are stale.
    const mine = this.repo.draft(draftId)!;
    for (const o of this.repo.draftsByMessageId(account.id, mine.message_id)) {
      if (o.draft_id !== draftId) this.repo.deleteDraft(o.draft_id);
    }
    // A draft without a Message-ID (written elsewhere) gets the one of this session: the row is matched by it.
    // Its copy on the server still has none, so remember where it is: saving replaces it.
    // (Read again: a sync may have changed the row while the body was loaded, and UID and UIDVALIDITY must
    // be from the same moment.)
    const cur = this.ctx.messages.row(row.id);
    if (cur && !cur.message_id && rowKey(cur) === rowKey(row)) {
      const uidvalidity = this.ctx.folders.syncState(cur.folder_id)?.uidvalidity ?? null;
      this.ctx.db.transaction(() => {
        this.ctx.messages.setMessageId(cur.id, mine.message_id);
        if (cur.uid > 0 && uidvalidity !== null) {
          this.repo.noteOldCopy({ account_id: account.id, message_id: mine.message_id, folder_id: cur.folder_id, uid: cur.uid, uidvalidity });
        }
      })();
    }
    // The row holds the text we show, unless a sync put another version there while the body was loaded.
    const same = cur !== null && cur.uid === row.uid && cur.size === row.size && rowKey(cur) === rowKey(row);
    this.repo.upsertDraft({ ...mine, server_folder_id: folder.id, local_message_pk: same ? row.id : null });
    this.repo.addKnownCopies(draftId, [this.uidWordOf(row)].filter((w) => w !== null));
    return draft;
  }

  // ---------- validation & message building ----------

  private async validate(req: SendReq): Promise<{ account: Account; attachments: DraftAttachment[] }> {
    const account = this.requireAccount(req.accountId);
    if (!account.enabled) {
      throw new AppException('INVALID_INPUT', 'This account is turned off.');
    }
    const all = [...req.to, ...req.cc, ...req.bcc];
    if (all.length === 0) throw new AppException('INVALID_INPUT', 'Add at least one recipient.');
    const bad = all.find((a) => !isValidEmail(a.address));
    if (bad) {
      throw new AppException('INVALID_INPUT', `"${bad.address}" is not a valid email address.`);
    }
    const { attachments, lost } = await this.filesOf(req.attachmentTokens);
    if (lost.length > 0) {
      const name = lost.find((l) => l.filename !== null)?.filename;
      throw new AppException('NOT_FOUND', name ? `"${displayFileName(name)}" is no longer available. Remove it and add it again.` : 'An attachment is no longer available. Add it again.');
    }
    if (attachments.reduce((n, a) => n + a.size, 0) > MAX_TOTAL_BYTES) {
      throw new AppException('INVALID_INPUT', 'The attachments are larger than 25 MB in total.');
    }
    return { account, attachments };
  }

  private fromAddress(account: Account): Address {
    const name = account.displayName.trim();
    return name && name.toLowerCase() !== account.email.toLowerCase()
      ? { name, address: account.email }
      : { address: account.email };
  }

  private async build(
    req: SendReq,
    account: Account,
    messageId: string,
    inReplyTo: string | null,
    references: string | null,
  ): Promise<Buffer> {
    const files = req.attachmentTokens.map((t) => {
      const f = this.repo.file(t);
      if (!f) throw new AppException('NOT_FOUND', 'An attachment is no longer available. Add it again.');
      return f;
    });
    return buildRaw({
      from: this.fromAddress(account),
      to: req.to,
      cc: req.cc,
      bcc: req.bcc,
      subject: req.subject,
      html: req.html,
      messageId,
      inReplyTo,
      references,
      attachments: files.map((f) => ({
        filename: f.filename,
        path: f.path,
        // Let nodemailer pick the type from the file name when we only know "generic binary".
        contentType: f.content_type === 'application/octet-stream' ? '' : f.content_type,
      })),
    });
  }

  private savesSentCopy(account: Account): boolean {
    const known = findProviderByHost(account.smtp.host) ?? findProviderByHost(account.imap.host);
    if (known) return known.savesSentCopy;
    return account.provider === 'gmail' || account.provider === 'outlook';
  }

  // ---------- drafts ----------

  /**
   * Save a draft. Everything the user must not lose happens at once and without waiting: the text
   * goes into the database and the draft shows in the local Drafts folder. The copy on the server
   * follows in the background (see pushDraft).
   */
  saveDraft(req: SendReq): Promise<SaveDraftRes> {
    try {
      // A late save, or one from a second window: a draft next to the plan could be sent as well.
      const order = this.orders.get(req.draftId);
      const planned = this.ctx.scheduler?.planOf(req.draftId);
      const plan = planned === undefined && order?.kind === 'plan' ? order.req : planned;
      if (plan !== undefined) {
        if (!sameContent(cleaned(req), plan && cleaned(plan))) throw new AppException('INVALID_INPUT', planned === undefined ? PLANNING : PLANNED);
        // (Not scheduled yet: that can still fail, so it is saved. When it works, the draft goes.)
        if (planned !== undefined) return Promise.resolve({ savedAt: this.ctx.now() });
      }
      // A window that was closed right after "Send" saves the same text once more: that would make it a draft again.
      if (this.isInOutbox(req) || this.sentTexts.get(req.draftId) === contentHash(req)) return Promise.resolve({ savedAt: this.ctx.now() });
      return Promise.resolve(this.saveDraftNow(req));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private saveDraftNow(req: SendReq): SaveDraftRes {
    const account = this.requireAccount(req.accountId);
    const prev = this.repo.draft(req.draftId);
    const messageId = prev && !prev.check_mid ? prev.message_id : generateMessageId(account.email);
    if (prev?.check_mid) {
      // A repair restored it, and the server was not asked yet: an earlier repair may have uploaded it under
      // this Message-ID, and that copy may have been changed since. The text of now is a draft of its own.
      const row = this.localRow(prev);
      if (row) this.ctx.messages.replaceMessageId(row.id, messageId);
    }
    // Missing files must not block autosave: skip tokens we no longer know. The next window says that they are missing.
    const known = req.attachmentTokens.filter((t) => this.repo.file(t));
    const lost = req.attachmentTokens.filter((t) => !known.includes(t));
    const content: SendReq = {
      ...req,
      to: validOnly(req.to),
      cc: validOnly(req.cc),
      bcc: validOnly(req.bcc),
      attachmentTokens: known,
    };
    const now = this.ctx.now();
    const folder = this.ctx.folders.rowByRole(account.id, 'drafts');
    this.repo.upsertDraft({
      draft_id: req.draftId,
      account_id: account.id,
      mode: prev?.mode ?? 'new',
      source_message_pk: prev?.source_message_pk ?? null,
      in_reply_to: prev?.in_reply_to ?? null,
      references_h: prev?.references_h ?? null,
      message_id: messageId,
      content_json: JSON.stringify(content),
      server_folder_id: prev?.server_folder_id ?? null,
      updated_at: now,
      local_message_pk: prev?.local_message_pk ?? null,
      server_dirty: folder ? 1 : (prev?.server_dirty ?? 0),
      rev: (prev?.rev ?? 0) + 1,
      source_key: prev?.source_key ?? null,
    });
    this.repo.clearOrigin(req.draftId); // the user wants this text, wherever it came from
    if (lost.length > 0) {
      const note = this.repo.missing(req.draftId);
      const fresh = lost.filter((t) => !note?.files.some((f) => f.token === t));
      const files = fresh.map((token) => ({ filename: null, reason: 'gone' as const, have: 0, token }));
      if (fresh.length > 0) this.repo.setMissing(req.draftId, { told: null, files: [...(note?.files ?? []), ...files] });
    }
    if (folder) {
      const d = this.repo.draft(req.draftId)!;
      this.showLocal(d, content, account, folder, this.canUpload(account) ? 'saving' : 'queued');
      this.schedulePush(req.draftId, Math.max(0, this.ctx.draftPushDelayMs ?? DRAFT_PUSH_DELAY_MS));
    }
    return { savedAt: now };
  }

  /** Can we talk to the server of this account right now? */
  private canUpload(account: Account): boolean {
    return account.enabled && this.sessions.has(account.id) && this.sessions.get(account.id).isReady();
  }

  /** The row that shows this draft, or null when it is gone (its id may be another mail's by now). */
  private localRow(d: DraftStateRow): MessageRow | null {
    const row = d.local_message_pk === null ? null : this.ctx.messages.row(d.local_message_pk);
    return row && row.message_id === d.message_id ? row : null;
  }

  /** Create or update the row that shows the draft in the local Drafts folder. */
  private showLocal(
    d: DraftStateRow,
    content: SendReq,
    account: Account,
    folder: { id: number },
    sync: DraftSyncState | null,
  ): number {
    let pk = d.local_message_pk;
    const cur = this.localRow(d);
    if (!cur || cur.folder_id !== folder.id) {
      // The server copy may be in the list already (synced earlier): take that row over.
      const known = this.ctx.messages
        .serverRowsByMessageId(folder.id, d.message_id)
        .filter((r) => this.isKnown(this.knownCopies(d), this.ctx.messages.row(r.id)!))
        .sort((a, b) => b.uid - a.uid)[0];
      pk = known?.id ?? null;
    }
    const res = this.ctx.messages.upsertLocalDraft(
      pk,
      {
        accountId: account.id,
        folderId: folder.id,
        messageId: d.message_id,
        inReplyTo: d.in_reply_to,
        references: d.references_h,
        subject: content.subject,
        from: this.fromAddress(account),
        to: content.to,
        cc: content.cc,
        bcc: content.bcc,
        dateMs: this.ctx.now(),
        hasAttachments: content.attachmentTokens.length > 0,
        snippet: makeSnippet(null, content.html),
        html: content.html,
        sync,
      },
      this.ctx.now(),
    );
    if (res.id !== d.local_message_pk) this.repo.setLocalRow(d.draft_id, res.id);
    this.trackSync(d.draft_id, account.id, sync);
    this.ctx.folders.recomputeCounts(folder.id);
    this.ctx.hub.changed({
      folderIds: [folder.id],
      added: res.created ? [res.id] : [],
      updated: res.created ? [] : [res.id],
    });
    return res.id;
  }

  /** Remember the upload state of a draft and tell the UI when the number of waiting uploads changes. */
  private trackSync(draftId: string, accountId: string, state: DraftSyncState | null): void {
    const before = this.queuedCount(accountId);
    if (state === null || state === 'saved') this.syncState.delete(draftId);
    else this.syncState.set(draftId, { accountId, state });
    if (this.queuedCount(accountId) !== before) {
      this.ctx.hub.emit({
        type: 'pending:count',
        accountId,
        count: (this.ctx.pendingOps?.count(accountId) ?? 0) + this.queuedCount(accountId),
      });
      if (this.sessions.has(accountId)) this.sessions.get(accountId).refreshStatus();
    }
  }

  /** Set the upload state of a draft (row, memory and UI). Never a reason to stop the upload (full disk). */
  private setSync(d: DraftStateRow, state: DraftSyncState | null): void {
    this.trackSync(d.draft_id, d.account_id, state);
    const cur = this.repo.draft(d.draft_id);
    const row = cur ? this.localRow(cur) : null;
    if (!row) return;
    const want = state === 'saved' ? null : state;
    if (row.draft_sync === want) return;
    try {
      this.ctx.messages.setDraftSync([row.id], want);
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not store the upload state of a draft');
      return;
    }
    this.ctx.hub.changed({ folderIds: [row.folder_id], updated: [row.id] });
  }

  private restoreDirty(d: DraftStateRow): void {
    const account = this.ctx.accounts.get(d.account_id);
    const folder = this.ctx.folders.rowByRole(d.account_id, 'drafts');
    const content = parseContent(d.content_json);
    if (!account || !folder || !content) return;
    this.showLocal(d, content, account, folder, 'queued');
    this.schedulePush(d.draft_id, 0);
  }

  // ---------- draft upload ----------

  private schedulePush(draftId: string, delay: number): void {
    if (this.stopped) return;
    const old = this.pushTimers.get(draftId);
    if (old) clearTimeout(old);
    const t = setTimeout(() => {
      this.pushTimers.delete(draftId);
      const p: Promise<void> = this.pushDraft(draftId)
        .catch((e) => {
          this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'the upload of a draft broke off; trying again');
          this.schedulePush(draftId, Math.max(0, this.ctx.draftRetryMs ?? DRAFT_RETRY_MS));
        })
        .finally(() => this.inflight.delete(p));
      this.inflight.add(p);
    }, delay);
    this.pushTimers.set(draftId, t);
  }

  /**
   * Put the newest text of a draft on the server (APPEND), replace older copies, and link the local
   * row to the new server copy. Offline: the draft is marked "queued" and goes out when the account
   * is online again. Other failures: marked "failed" and tried again later.
   */
  private pushDraft(draftId: string): Promise<void> {
    const d = this.repo.draft(draftId);
    const p = this.pushDraftNow(draftId);
    if (d) {
      const key = copyKey(d.account_id, d.message_id);
      if (!this.pushRuns.has(key)) {
        this.pushRuns.set(key, p);
        const over = () => {
          if (this.pushRuns.get(key) === p) this.pushRuns.delete(key);
        };
        void p.then(over, over);
      }
    }
    return p;
  }

  private async pushDraftNow(draftId: string): Promise<void> {
    const d = this.repo.draft(draftId);
    if (!d || d.server_dirty !== 1 || !d.content_json || this.pushing.has(draftId) || this.stopped) return;
    const account = this.ctx.accounts.get(d.account_id);
    const folder = this.ctx.folders.rowByRole(d.account_id, 'drafts');
    if (!account || !folder) {
      this.repo.upsertDraft({ ...d, server_dirty: 0 });
      this.trackSync(draftId, d.account_id, null);
      return;
    }
    const session = this.sessions.has(account.id) ? this.sessions.get(account.id) : null;
    if (!session || !this.canUpload(account)) {
      this.setSync(d, 'queued');
      return;
    }
    const content = parseContent(d.content_json);
    if (!content) {
      this.setSync(d, 'failed'); // damaged: there is nothing to upload
      return;
    }
    this.setSync(d, 'saving');
    this.pushing.add(draftId);
    const rev = d.rev;
    try {
      if (d.check_mid && !(await this.stillUnsent(d, d.check_mid))) return;
      const { raw, mark } = markUpload(withBccHeader(
        await this.build(content, account, d.message_id, d.in_reply_to, d.references_h),
        content.bcc,
      ));
      const known = this.knownCopies(d).add(markWord(mark));
      this.repo.addKnownCopies(draftId, known); // before the upload: its answer may get lost
      const up = await session.run('user', async (c): Promise<Uploaded> => {
        const res = await c.append(folder.path, raw, ['\\Draft', '\\Seen'], new Date()).catch((e: AppendRefusal) => {
          const no = c.usable && (e.responseStatus === 'NO' || e.responseStatus === 'BAD');
          const busy = isTransientRefusal({ code: e.serverResponseCode, text: e.responseText });
          if (no) this.repo.uploadRefused(draftId, markWord(mark), !busy);
          throw e;
        });
        let uid = res ? (res as { uid?: number }).uid : undefined;
        const uidvalidity = Number((await c.mailboxOpen(folder.path)).uidValidity);
        const same = (await c.search({ header: { 'message-id': d.message_id } }, { uid: true })) || [];
        const copies = await sortCopies(c, uidvalidity, same.filter((u) => u !== uid), known);
        for (const u of copies.ours) known.add(uidWord(uidvalidity, u));
        // Without UIDPLUS the word tells which copy is the new one. (If the server dropped it: the last copy without
        // a word that has the date of this upload.)
        uid ??= same.find((u) => copies.marks.get(u) === mark) ?? lastWithDate(raw, copies);
        const drop = copies.ours.filter((u) => u !== uid);
        if (drop.length > 0) await c.messageDelete(toSequenceSet(drop), { uid: true });
        return { uid, uidvalidity, others: copies.others.filter((m) => m.uid !== uid) };
      });
      this.finishPush(d, rev, folder.id, up, mark, known);
      void session.syncFolderById(folder.id, 'background').catch(() => undefined);
    } catch (e) {
      const cur = this.repo.draft(draftId);
      const err = mapNetworkError(e);
      this.ctx.log.debug({ code: err.code }, 'draft not saved to server yet (kept locally)');
      if (cur) {
        const ready = session.isReady();
        this.setSync(cur, ready ? 'failed' : 'queued');
        if (ready) {
          this.schedulePush(draftId, Math.max(0, this.ctx.draftRetryMs ?? DRAFT_RETRY_MS));
        }
      }
    } finally {
      this.pushing.delete(draftId);
      const cur = this.repo.draft(draftId);
      // Saved again while the upload was running: upload the newer text too.
      if (cur && cur.server_dirty === 1 && cur.rev !== rev && !this.pushTimers.has(draftId)) {
        this.schedulePush(draftId, 0);
      }
    }
  }

  /**
   * A draft from a backup: was it sent since then, or did an earlier repair from this backup upload it (then
   * it is in Drafts under the Message-ID it has now, see calmDrafts in db/open.ts)? Then it goes, only here:
   * the copy on the server may be newer. False: do not upload it now.
   */
  private async stillUnsent(d: DraftStateRow, oldMid: string): Promise<boolean> {
    for (const [mid, role] of [[oldMid, 'sent'], [d.message_id, 'sent'], [d.message_id, 'drafts']] as const) {
      const found = await this.sent.has(d.account_id, mid, role);
      const cur = this.repo.draft(d.draft_id);
      if (!cur?.check_mid) return false; // saved again by the user meanwhile (that has its own upload), or gone
      if (found === true) {
        this.ctx.log.info({ draftId: d.draft_id, role }, 'a draft from the backup is on the server already; removed here');
        this.dropState(cur);
        return false;
      }
      if (found === null && this.ctx.folders.rowByRole(d.account_id, role)) {
        this.setSync(cur, 'queued'); // could not look: ask again later
        this.schedulePush(d.draft_id, Math.max(0, this.ctx.draftRetryMs ?? DRAFT_RETRY_MS));
        return false;
      }
    }
    this.repo.clearOrigin(d.draft_id);
    return true;
  }

  /** The server has save number `rev`: link the local row to it and clear the "waiting" mark. */
  private finishPush(d: DraftStateRow, rev: number, folderId: number, up: Uploaded, mark: string, known: Set<string>): void {
    const { uid } = up;
    if (uid !== undefined) known.add(uidWord(up.uidvalidity, uid));
    const cur = this.repo.draft(d.draft_id);
    if (!cur || cur.message_id !== d.message_id) {
      // Discarded, sent, or given another Message-ID while the upload ran: take the copy we just made off the
      // server again.
      this.repo.addTombstone(d.account_id, d.message_id, this.ctx.now(), known);
      void this.purgeServerDrafts(d.account_id);
      return;
    }
    if (up.others.length > 0) {
      this.repo.addKnownCopies(d.draft_id, known);
      this.rekeyDraft(this.repo.draft(d.draft_id)!);
      this.listCopies(folderId, up.uidvalidity, up.others);
      return;
    }
    const removed: number[] = [];
    let pk: number | null = null;
    let replaced = false;
    this.ctx.db.transaction(() => {
      // Only with the UID of the new copy is it certain that the server has it.
      if (uid !== undefined) replaced = this.repo.releaseOldCopy(cur.account_id, cur.message_id);
      pk = cur.local_message_pk;
      const row = this.localRow(cur);
      if (!row || row.folder_id !== folderId) {
        const account = this.ctx.accounts.get(cur.account_id);
        const content = parseContent(cur.content_json);
        pk = account && content ? this.showLocal(cur, content, account, { id: folderId }, 'saving') : null;
      }
      if (uid !== undefined && pk !== null) {
        // Older copies of ours are gone from the server now. A row at the new UID (a sync may have added
        // it already) is a second row for the same draft.
        for (const r of this.ctx.messages.serverRowsByMessageId(folderId, cur.message_id)) {
          if (r.id !== pk && this.isKnown(known, this.ctx.messages.row(r.id)!)) {
            this.ctx.messages.deleteById(r.id);
            removed.push(r.id);
          }
        }
        const other = this.ctx.messages.idAt(folderId, uid);
        if (other !== null && other !== pk) {
          this.ctx.messages.deleteById(other);
          removed.push(other);
        }
        this.ctx.messages.relocate(pk, folderId, uid);
      }
      this.repo.setUploadMark(d.draft_id, mark);
      // The older ones are deleted. (Some servers drop the header with the word: then only the UID tells.)
      if (uid !== undefined) this.repo.setKnownCopies(d.draft_id, [markWord(mark), uidWord(up.uidvalidity, uid)]);
      const clean = this.repo.markClean(d.draft_id, rev, folderId);
      if (!clean) this.repo.setServerFolder(d.draft_id, folderId);
      if (pk !== null) {
        this.ctx.messages.setDraftSync([pk], clean ? null : 'saving');
        this.trackSync(d.draft_id, cur.account_id, clean ? null : 'saving');
      }
    })();
    if (pk !== null) {
      this.ctx.folders.recomputeCounts(folderId);
      this.ctx.hub.changed({ folderIds: [folderId], updated: [pk], removed });
    }
    if (replaced) void this.purgeServerDrafts(cur.account_id);
  }

  // ---------- DraftsApi ----------

  queuedCount(accountId: string): number {
    let n = 0;
    for (const v of this.syncState.values()) if (v.accountId === accountId && v.state === 'queued') n++;
    return n;
  }

  /** The account is online: finish its sent mail (copy in Sent), look for unclear mail, upload waiting drafts. */
  async flush(accountId: string): Promise<void> {
    for (const row of this.repo.listOutbox()) {
      if (row.account_id !== accountId) continue;
      if (row.state === 'sent' || (row.state === 'failed' && row.maybe_sent === 1)) {
        this.checks.delete(row.id);
        this.schedule(row.id, this.ctx.now());
      }
    }
    await this.purgeServerDrafts(accountId);
    for (const d of this.repo.dirtyDrafts()) {
      if (d.account_id !== accountId) continue;
      const t = this.pushTimers.get(d.draft_id);
      if (t) clearTimeout(t);
      this.pushTimers.delete(d.draft_id);
      await this.pushDraft(d.draft_id);
    }
    await this.tidyDrafts(accountId);
  }

  // ---------- draft data that no list shows ----------
  //
  // draft_state holds what the editor had, also after its row in the Drafts folder is gone. Left behind are:
  //   - windows that were opened and never written in, when the app ended before they closed;
  //   - drafts that were sent or thrown away on another device (their row went with the next sync);
  //   - text of a taken-back message that was never saved as a draft (0.6 did not show it anywhere).

  /** Every compose window makes a row at once. Without text there is nothing to keep. */
  private dropEmptyDrafts(): void {
    for (const d of this.repo.quietDrafts(this.ctx.now() - QUIET_DRAFT_MS)) {
      if (d.content_json === null) this.repo.deleteDraft(d.draft_id);
    }
  }

  /** Forget a draft on this PC only. The server copy, if there is one, is not touched. */
  private dropState(d: DraftStateRow): void {
    const t = this.pushTimers.get(d.draft_id);
    if (t) clearTimeout(t);
    this.pushTimers.delete(d.draft_id);
    this.repo.deleteDraft(d.draft_id);
    this.trackSync(d.draft_id, d.account_id, null);
    const row = this.localRow(d);
    if (row && row.uid <= 0 && this.ctx.folders.row(row.folder_id)?.role === 'drafts') {
      this.ctx.messages.deleteById(row.id);
      this.ctx.folders.recomputeCounts(row.folder_id);
      this.ctx.hub.changed({ folderIds: [row.folder_id], removed: [row.id] });
    }
  }

  /**
   * Old draft data without a row in a list. The user must not lose text, and must not get back what is
   * sent or deleted:
   *   - never uploaded: only this PC has the text. Show it as a draft.
   *   - uploaded, and not in Drafts on the server any more: it was sent or deleted there. Forget it. For
   *     data left by an older version that is not certain: only when it is in Sent, Trash or Archive;
   *     else it is shown as a draft.
   *   - the server cannot be asked: leave it alone.
   */
  private async tidyDrafts(accountId: string): Promise<void> {
    const inUse = new Set<string>();
    for (const r of this.repo.listOutbox()) {
      const id = parseColumn(outboxMeta, r.meta_json)?.req.draftId;
      if (id) inUse.add(id);
    }
    for (const d of this.repo.quietDrafts(this.ctx.now() - QUIET_DRAFT_MS, accountId)) {
      if (this.stopped) return;
      const content = parseContent(d.content_json);
      const drafts = this.ctx.folders.rowByRole(accountId, 'drafts');
      const row = this.localRow(d);
      if (!content || !drafts || inUse.has(d.draft_id) || row?.folder_id === drafts.id) continue;
      let show = !(d.server_folder_id !== null && d.rev > 0);
      const look = show ? (d.lost === 1 ? ['sent'] : []) : d.lost === 1 ? ['drafts', 'sent', 'trash', 'archive', 'all'] : ['drafts'];
      // Listed in another folder (Trash, Sent): the text is there.
      let found: string | null | undefined = row ? 'elsewhere' : undefined;
      for (const role of row ? [] : look) {
        found = undefined;
        const there = await this.sent.has(accountId, d.message_id, role as 'sent');
        if (there === null && this.ctx.folders.rowByRole(accountId, role as 'sent')) {
          found = null; // could not look
          break;
        }
        if (there === true) {
          found = role;
          break;
        }
      }
      // Changed while the server was asked, not known, or a sync will list it soon.
      const cur = this.repo.draft(d.draft_id);
      if (!cur || cur.rev !== d.rev || cur.server_dirty !== 0 || this.localRow(cur)?.folder_id === drafts.id || found === null || found === 'drafts') continue;
      if (found === undefined && d.lost === 1) show = true;
      if (found !== undefined) show = false;
      this.ctx.log.info({ draftId: d.draft_id, found: found ?? 'nowhere', show }, 'draft data without a row');
      if (show) {
        this.saveDraftNow(content);
      } else {
        this.dropState(cur);
        await this.dropFiles(content.attachmentTokens);
      }
    }
  }

  /** The quote has all text then, also what the sender hid. Only the kind of error and its line and column are logged. */
  private readonly quoteFailed = (e: unknown): void => {
    // The stack begins with the message, which can have words of the mail. When that is not so, nothing of it is used.
    const start = e instanceof Error ? `${e.name}: ${e.message}\n` : '';
    const stack = e instanceof Error && e.stack?.startsWith(start) ? e.stack.slice(start.length) : '';
    const at = /:(\d+:\d+)\)?$/m.exec(stack)?.[1];
    this.ctx.log.warn({ err: e instanceof Error ? e.name : typeof e, at }, 'could not leave the hidden text out of a quote');
  };

  /** The draft that `prepare` opens for this row, when it is one that was opened or saved before. */
  draftIdOfRow(messageId: MessageId): string | null {
    return this.repo.draftByRow(messageId)?.draft_id ?? null;
  }

  /** "Retry" on a draft row. */
  retrySave(messageId: MessageId): void {
    const d = this.repo.draftByRow(messageId);
    if (d && d.server_dirty === 1) this.schedulePush(d.draft_id, 0);
  }

  /** `words`: UID -> the word in the header of a copy that we uploaded (see draftCopies.ts). */
  reconcile(folderId: number, addedIds: number[], words: ReadonlyMap<number, string> = new Map()): number[] {
    const removed: number[] = [];
    for (const id of addedIds) {
      const row = this.ctx.messages.row(id);
      if (row && !row.message_id && this.isReleasedCopy(row)) {
        // The replaced copy of a draft: not shown, and deleted on the server.
        this.ctx.messages.deleteById(id);
        removed.push(id);
        void this.purgeServerDrafts(row.account_id);
        continue;
      }
      if (!row?.message_id) continue;
      const word = words.get(row.uid);
      const order = this.repo.tombstone(row.account_id, row.message_id);
      if (order && (order.known === null || this.isKnown(order.known, row, word))) {
        // A copy of a draft that was sent or thrown away: not shown, and deleted on the server.
        this.ctx.messages.deleteById(id);
        removed.push(id);
        void this.purgeServerDrafts(row.account_id);
        continue;
      }
      const restored = this.repo.draftsByMessageId(row.account_id, row.message_id).find((d) => d.check_mid);
      if (restored) {
        // Restored from a backup, and an earlier repair uploaded it already: that copy may be newer.
        this.dropState(restored);
        continue;
      }
      for (const d of this.repo.draftsByMessageId(row.account_id, row.message_id)) {
        // (`local_message_pk` can be this very id although the row is new: when the row it meant is gone, SQLite
        // gives its id to the next one. So the id proves nothing here; see knownCopies for whose copy it is.)
        const ours = this.isKnown(this.knownCopies(d, id), row, word);
        const shown = this.localRow(d);
        const older = word !== undefined && d.server_mark && d.server_mark !== word && shown !== null && shown.id !== id;
        if (d.server_dirty === 1 && !ours && d.content_json !== null) {
          // Another PC saved it, and our newer text has not reached the server yet: two drafts.
          this.ctx.log.info({ draftId: d.draft_id }, 'a draft was changed on another device and here');
          this.rekeyDraft(d);
        } else if (ours && (d.server_dirty === 1 || older)) {
          // An older version of our text (it goes with the next upload).
          this.ctx.messages.deleteById(id);
          removed.push(id);
        } else {
          // The server copy is the newest: it replaces the row we showed before.
          const oldRow = this.localRow(d);
          if (oldRow && oldRow.folder_id === folderId && oldRow.id !== id) {
            this.ctx.messages.deleteById(oldRow.id);
            this.ctx.hub.changed({ folderIds: [folderId], removed: [oldRow.id] });
          }
          if (ours) {
            this.repo.setLocalRow(d.draft_id, id); // our own upload, listed again
          } else {
            // Another PC saved it: open it from the server from now on. A window that still shows our old
            // text keeps this data under a new Message-ID, so saving there makes a second draft instead of
            // overwriting the newer one.
            this.ctx.log.info({ draftId: d.draft_id }, 'a draft was changed on another device');
            const account = this.ctx.accounts.get(d.account_id);
            this.repo.upsertDraft({
              ...d,
              message_id: generateMessageId(account?.email ?? ''),
              content_json: null,
              server_folder_id: null,
              local_message_pk: null,
              updated_at: this.ctx.now(),
            });
          }
          // Seen on the server: a copy without a Message-ID that it replaces can go.
          if (this.repo.releaseOldCopy(d.account_id, d.message_id)) void this.purgeServerDrafts(d.account_id);
        }
        break;
      }
    }
    if (removed.length > 0) this.ctx.folders.recomputeCounts(folderId);
    return removed;
  }

  // ---------- copies on the server: ours, or of another PC (see draftCopies.ts) ----------

  /** (Without cursors the first sync of the folder runs, and we do not know yet to which numbers the UID belongs.) */
  private uidWordOf(row: MessageRow): string | null {
    const s = this.ctx.folders.syncState(row.folder_id);
    return row.uid > 0 && s && s.uidvalidity !== null && s.uidnext !== null ? uidWord(s.uidvalidity, row.uid) : null;
  }

  /** `word`: the one in the header of this copy, when the caller has it. */
  private isKnown(known: ReadonlySet<string>, row: MessageRow, word?: string): boolean {
    return known.has(this.uidWordOf(row) ?? '') || (word !== undefined && known.has(markWord(word)));
  }

  /** The copies this text replaces. `notRow`: a row that was just added, so our draft cannot be linked to it. */
  private knownCopies(d: DraftStateRow, notRow?: number): Set<string> {
    const cur = this.repo.draft(d.draft_id) ?? d;
    const out = new Set((cur.known_copies ?? '').split(' ').filter(Boolean));
    if (cur.server_mark) out.add(markWord(cur.server_mark));
    const row = this.localRow(d);
    const linked = row && row.id !== notRow ? this.uidWordOf(row) : null;
    if (linked) out.add(linked);
    return out;
  }

  /** Copies another PC wrote: list the ones that a sync does not find by itself (it was there and left them out). */
  private listCopies(folderId: number, uv: number, copies: FetchedLike[]): void {
    const folder = this.ctx.folders.row(folderId);
    if (folder?.uidvalidity !== uv) return; // rebuilt, or not synced yet: the next sync reads all of it
    const missed = copies.filter((m) => m.uid < (folder.uidnext ?? 0) && this.ctx.messages.idAt(folderId, m.uid) === null);
    if (missed.length === 0) return;
    const { added } = upsertFetched(this.ctx, folder, uv, missed);
    this.ctx.folders.recomputeCounts(folderId);
    this.ctx.hub.changed({ folderIds: [folderId], added });
    this.ctx.log.info({ folderId, found: added.length }, 'a draft of another device is listed again');
  }

  private isReleasedCopy(row: MessageRow): boolean {
    const uv = this.ctx.folders.syncState(row.folder_id)?.uidvalidity ?? null;
    return this.repo
      .releasedCopies(row.account_id)
      .some((c) => c.folder_id === row.folder_id && c.uid === row.uid && c.uidvalidity === uv);
  }

  hasSavedText(messageId: number): boolean {
    return parseContent(this.repo.draftByRow(messageId)?.content_json ?? null) !== null;
  }

  isLocalDraft(messageId: number): boolean {
    const row = this.ctx.messages.row(messageId);
    if (!row || row.uid > 0 || this.repo.draftByRow(messageId) === null) return false;
    return this.ctx.folders.row(row.folder_id)?.role === 'drafts';
  }

  async discardRow(messageId: number): Promise<void> {
    const d = this.repo.draftByRow(messageId);
    if (d) await this.discard(d.draft_id);
  }

  /** Forget a draft: local state, picked files and the server copy. */
  async discard(draftId: string): Promise<void> {
    const d = this.repo.draft(draftId);
    if (!d) return;
    const content = parseContent(d.content_json);
    this.forgetLocal(d);
    if (content) await this.dropFiles(content.attachmentTokens);
  }

  /**
   * This draft goes on as a message of its own: the message with its Message-ID was or may have been sent,
   * and mail servers drop a second one with the same ID. The copy on the server is replaced.
   * Also when another PC has saved a newer text of the same draft: that copy keeps the old Message-ID and is a
   * draft of its own. Only our own copies are deleted.
   */
  private rekeyDraft(d: DraftStateRow): void {
    this.ctx.db.transaction(() => this.rekeyInDb(d))()();
  }

  /** The database part of `rekeyDraft`. The caller runs what it returns when that is committed (not before). */
  private rekeyInDb(d: DraftStateRow): () => void {
    const account = this.ctx.accounts.get(d.account_id);
    if (!account) return () => undefined;
    const messageId = generateMessageId(account.email);
    const row = this.localRow(d);
    const folder = this.ctx.folders.rowByRole(d.account_id, 'drafts');
    const known = this.knownCopies(d);
    if (row) {
      this.ctx.messages.replaceMessageId(row.id, messageId);
      // Its copy on the server is deleted: the row has no place there until the upload.
      if (row.uid > 0 && row.folder_id === folder?.id) this.ctx.messages.relocate(row.id, row.folder_id, -row.id);
    }
    this.repo.upsertDraft({ ...d, message_id: messageId, server_folder_id: null, server_dirty: folder ? 1 : 0, rev: d.rev + 1 });
    this.repo.setKnownCopies(d.draft_id, []);
    if (d.server_folder_id !== null || d.rev > 0) this.repo.addTombstone(d.account_id, d.message_id, this.ctx.now(), known);
    this.repo.releaseOldCopy(d.account_id, d.message_id);
    const next = this.repo.draft(d.draft_id)!;
    const content = parseContent(next.content_json);
    if (!folder || !content) return () => undefined;
    this.showLocal(next, content, account, folder, this.canUpload(account) ? 'saving' : 'queued');
    return () => {
      this.schedulePush(d.draft_id, Math.max(0, this.ctx.draftPushDelayMs ?? DRAFT_PUSH_DELAY_MS));
      void this.purgeServerDrafts(d.account_id);
    };
  }

  /** Delete the draft state and its row in the local Drafts folder. */
  private forgetLocal(d: DraftStateRow): void {
    this.ctx.db.transaction(() => this.forgetInDb(d))()();
  }

  /** The database part of `forgetLocal`. The caller runs what it returns when that is committed (not before). */
  private forgetInDb(d: DraftStateRow): () => void {
    // The server may hold a copy (also one that is still being uploaded or not linked yet): write
    // down that it must go, together with forgetting the draft, so a crash cannot separate them.
    // (Restored from a backup and not looked for yet: a copy there is from an earlier repair, and may be newer.)
    // (Never saved but with known copies: it was thrown away or planned while "Send" was building the message.)
    const known = this.knownCopies(d);
    const mayHaveCopy = !d.check_mid && (d.server_folder_id !== null || d.rev > 0 || known.size > 0);
    const row = this.localRow(d);
    this.repo.deleteDraft(d.draft_id);
    if (mayHaveCopy) this.repo.addTombstone(d.account_id, d.message_id, this.ctx.now(), known);
    this.repo.releaseOldCopy(d.account_id, d.message_id);
    if (row) {
      this.ctx.messages.deleteById(row.id);
      this.ctx.folders.recomputeCounts(row.folder_id);
    }
    return () => {
      const t = this.pushTimers.get(d.draft_id);
      if (t) clearTimeout(t);
      this.pushTimers.delete(d.draft_id);
      if (mayHaveCopy) void this.purgeServerDrafts(d.account_id);
      this.trackSync(d.draft_id, d.account_id, null);
      if (row) this.ctx.hub.changed({ folderIds: [row.folder_id], removed: [row.id] });
    };
  }

  /**
   * Delete the server copies of drafts that were sent, scheduled or thrown away (see the table
   * draft_tombstone). It waits for an upload of the same draft that is still running, so a copy that
   * appears late is caught too. What cannot be done now (offline) is done when the account is back.
   */
  purgeServerDrafts(accountId: string): Promise<void> {
    const running = this.purging.get(accountId);
    if (running) {
      this.purgeAgain.add(accountId);
      return running;
    }
    const p: Promise<void> = this.purgeNow(accountId)
      .catch((e) =>
        this.ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'could not delete draft copies yet'),
      )
      .finally(() => {
        this.purging.delete(accountId);
        this.inflight.delete(p);
        if (this.purgeAgain.delete(accountId) && !this.stopped) void this.purgeServerDrafts(accountId);
      });
    this.purging.set(accountId, p);
    this.inflight.add(p);
    return p;
  }

  private async purgeNow(accountId: string): Promise<void> {
    for (const t of this.repo.tombstones(accountId)) {
      if (this.stopped) return;
      const run = this.pushRuns.get(copyKey(accountId, t.message_id));
      if (run) await run.catch(() => undefined);
      if (!this.repo.hasTombstone(accountId, t.message_id)) continue; // saved again meanwhile
      const folder = this.ctx.folders.rowByRole(accountId, 'drafts');
      const session = this.sessions.has(accountId) ? this.sessions.get(accountId) : null;
      if (!folder || !session || !session.isReady()) return; // offline: the next flush does it
      const { gone, others, uidvalidity } = await session.run('user', async (c) => {
        const uidvalidity = Number((await c.mailboxOpen(folder.path)).uidValidity);
        // (No answer is not "nothing there": the order to delete must stay then.)
        const uids = answered(await c.search({ header: { 'message-id': t.message_id } }, { uid: true }));
        const known = this.repo.tombstone(accountId, t.message_id)?.known;
        const copies = known ? await sortCopies(c, uidvalidity, uids, known) : { ours: uids, others: [] };
        if (copies.ours.length > 0 && this.repo.hasTombstone(accountId, t.message_id)) {
          await c.messageDelete(toSequenceSet(copies.ours), { uid: true });
        }
        return { gone: copies.ours.length, others: copies.others, uidvalidity };
      });
      // An upload of a draft with this Message-ID may have started meanwhile (cleared the row).
      if (!this.pushRuns.has(copyKey(accountId, t.message_id))) {
        this.repo.clearTombstone(accountId, t.message_id);
      }
      this.listCopies(folder.id, uidvalidity, others);
      if (gone > 0) void session.syncFolderById(folder.id, 'background').catch(() => undefined);
    }
    await this.purgeOldCopies(accountId);
  }

  /** Delete replaced copies that have no Message-ID, by their exact place (table draft_old_copy). */
  private async purgeOldCopies(accountId: string): Promise<void> {
    for (const old of this.repo.releasedCopies(accountId)) {
      if (this.stopped) return;
      const folder = this.ctx.folders.row(old.folder_id);
      const session = this.sessions.has(accountId) ? this.sessions.get(accountId) : null;
      if (!folder || !session || !session.isReady()) return; // offline: the next flush does it
      const done = await session.run('user', async (c) => {
        const mb = await c.mailboxOpen(folder.path);
        if (Number(mb.uidValidity) !== old.uidvalidity) {
          // The server numbered the folder again: this UID can be any mail now. Leave everything alone.
          this.ctx.log.info({ folder: folder.path }, 'a replaced draft copy cannot be found any more; nothing deleted');
          return true;
        }
        const there = await c.search({ uid: String(old.uid) }, { uid: true });
        if (Array.isArray(there) && there.length === 0) return true; // gone already
        return (await c.messageDelete(String(old.uid), { uid: true })) !== false;
      });
      if (!done) return; // refused: tried again when the account comes online the next time
      this.repo.forgetOldCopy(accountId, old.message_id);
      void session.syncFolderById(folder.id, 'background').catch(() => undefined);
    }
  }

  /** (Two drafts can have the same file: what another draft or message still needs stays.) */
  private async dropFiles(tokens: string[]): Promise<void> {
    if (tokens.length === 0) return;
    const keep = this.repo.referencedTokens();
    for (const t of tokens) {
      const f = keep.has(t) ? null : this.repo.file(t);
      if (!f) continue;
      this.repo.deleteFile(t);
      await rm(dirname(f.path), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // ---------- send & outbox ----------
  //
  // One Outbox row per message. Its states:
  //   queued  : waits (undo delay, a retry). The server does not have it.
  //   sending : an attempt runs. data_at is empty until the whole message is with the server and only its
  //             end mark is missing. A crash before data_at: back to queued. After it: unclear.
  //   sent    : the server said yes (accepted_at). Never sent again, not shown. The follow-up work is done:
  //             first everything on this PC in one transaction (settled = 1), then the copy in Sent.
  //   failed  : refused for good, damaged, or (maybe_sent = 1) UNCLEAR: it may have been sent. An unclear
  //             message leaves this state when it turns up in the Sent folder or when the user decides.
  // The Message-ID is fixed when the message is built and never changes between tries.

  private checkpoint(point: SendPoint): Promise<void> | void {
    return this.ctx.sendCheckpoint?.(point);
  }

  /**
   * The Message-ID for a message of this draft. It is the draft's own, except when a message of the same
   * draft may already have been sent: mail servers drop a second mail with a known Message-ID.
   */
  private newMessageId(d: DraftStateRow | null, account: Account): string {
    const own = d?.message_id;
    if (!own || d.check_mid) return generateMessageId(account.email);
    const unclear = this.repo
      .listOutbox()
      .some((r) => r.maybe_sent === 1 && parseColumn(outboxMeta, r.meta_json)?.messageId === own);
    return unclear ? generateMessageId(account.email) : own;
  }

  /** Same checks for Send and Send later. Freezes From, signature, quote and attachments. */
  async buildForSchedule(req: SendReq): Promise<{ account: Account; raw: Buffer; meta: OutboxMeta }> {
    const { account, attachments } = await this.validate(req);
    this.askMissing(req.draftId, attachments);
    const d = this.repo.draft(req.draftId);
    const messageId = this.newMessageId(d, account);
    const inReplyTo = d?.in_reply_to ?? null;
    const references = d?.references_h ?? null;
    const raw = await this.build(req, account, messageId, inReplyTo, references);
    this.repo.setMissing(req.draftId, null); // the user has decided
    const meta: OutboxMeta = {
      req,
      mode: (d?.mode as ComposeMode) ?? 'new',
      sourceMessageId: d?.source_message_pk ?? null,
      sourceKey: d?.source_key ?? null,
      messageId,
      inReplyTo,
      references,
    };
    return { account, raw, meta };
  }

  /** Write the finished message, then its row (`insert` runs in one transaction). */
  addRow<T>(raw: Buffer, insert: (rawPath: string) => T, folder: 'outbox' | 'scheduled' = 'outbox'): Promise<T> {
    const rawPath = join(this.ctx.dataDir, folder, `${randomUUID()}.eml`);
    return usingFiles(rawPath, () => this.writeRow(rawPath, raw, insert, folder));
  }

  private async writeRow<T>(rawPath: string, raw: Buffer, insert: (rawPath: string) => T, folder: 'outbox' | 'scheduled'): Promise<T> {
    try {
      await mkdir(dirname(rawPath), { recursive: true });
      await writeFile(rawPath, raw, { flush: true });
    } catch (e) {
      await rm(rawPath, { force: true }).catch(() => undefined);
      if (isDiskFull(e)) throw e; // has its own text
      const text = folder === 'outbox' ? 'Could not queue the message.' : 'Could not keep the message for later.';
      throw new AppException('INTERNAL', text, { details: String(e) });
    }
    try {
      return this.ctx.db.transaction(() => insert(rawPath))();
    } catch (e) {
      await rm(rawPath, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  /**
   * "Send" or "Send later" (`sendAt`), once for each draft: two windows can show the same one. The same order at the
   * same moment (a double click) gets the same answer. Another one is refused, so that its window keeps its text.
   * After Undo, Cancel, or when it could not be sent, the draft can be sent again.
   */
  async order<T>(kind: 'send' | 'plan', req: SendReq, sendAt: number | null, run: () => Promise<T>): Promise<T> {
    const now = this.orders.get(req.draftId);
    if (now?.kind === kind && now.sendAt === sendAt && sameContent(now.req, req)) return now.run as Promise<T>;
    if (now?.kind === 'send' || this.leaving(req.draftId)) throw new AppException('INVALID_INPUT', BEING_SENT);
    if (this.ctx.scheduler?.planOf(req.draftId) !== undefined) throw new AppException('INVALID_INPUT', PLANNED);
    if (now) throw new AppException('INVALID_INPUT', PLANNING);
    const order = { kind, req, sendAt, run: run() };
    this.orders.set(req.draftId, order);
    try {
      return await order.run;
    } finally {
      this.orders.delete(req.draftId);
    }
  }

  /** Is a message of this draft on its way? (Not: refused, or perhaps sent. Then the user decides.) */
  private leaving(draftId: string): boolean {
    return this.repo
      .listOutbox()
      .some((r) => r.state !== 'failed' && r.settled !== 1 && parseColumn(outboxMeta, r.meta_json)?.req.draftId === draftId);
  }

  /** Is this very text on its way, or sent? */
  private isInOutbox(req: SendReq): boolean {
    return this.repo.listOutbox().some((r) => {
      const sent = r.state === 'failed' ? null : (parseColumn(outboxMeta, r.meta_json)?.req ?? null);
      return sent?.draftId === req.draftId && sameContent(cleaned(sent), cleaned(req));
    });
  }

  /** `noDelay`: leave at once (system mail such as an unsubscribe request; no undo window). */
  send(req: SendReq, opts: { noDelay?: boolean } = {}): Promise<SendRes> {
    return this.order('send', req, null, () => this.enqueue(req, opts));
  }

  private async enqueue(req: SendReq, opts: { noDelay?: boolean }): Promise<SendRes> {
    const { account, raw, meta } = await this.buildForSchedule(req);
    const delay = opts.noDelay ? 0 : Math.max(0, this.ctx.settings().undoSendDelayMs ?? 0);
    const now = this.ctx.now();
    const sendAt = now + delay;
    const id = await this.addRow(raw, (rawPath) => {
      // Keep the editor content so "Undo send" can bring the draft back. The draft is read again: an
      // upload may have linked it to its server copy while the message was being built.
      const d = this.repo.draft(req.draftId);
      this.repo.upsertDraft({
        draft_id: req.draftId,
        account_id: account.id,
        mode: meta.mode,
        source_message_pk: meta.sourceMessageId,
        in_reply_to: meta.inReplyTo,
        references_h: meta.references,
        message_id: d?.message_id ?? meta.messageId,
        content_json: JSON.stringify(req),
        server_folder_id: d?.server_folder_id ?? null,
        updated_at: now,
        local_message_pk: d?.local_message_pk ?? null,
        server_dirty: d?.server_dirty ?? 0,
        rev: d?.rev ?? 0,
        source_key: meta.sourceKey ?? null,
      });
      return this.repo.insertOutbox({
        accountId: account.id,
        subject: req.subject,
        sendAfter: sendAt,
        metaJson: JSON.stringify(meta),
        createdAt: now,
        rawPath,
      });
    });
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.schedule(id, sendAt);
    return { outboxId: id, state: 'queued', sendAt };
  }

  // ---------- send later (ScheduledService, DESIGN-SPEC 3.11) ----------

  /** The text saved for a compose session (autosave or undo send), if there is one. */
  savedContent(draftId: string): SendReq | null {
    const d = this.repo.draft(draftId);
    return parseContent(d?.content_json ?? null);
  }

  /**
   * Scheduling takes the message out of Drafts (local row and server copy). The picked files stay:
   * the schedule uses them for Edit / Cancel. Call it in the transaction that adds the schedule, and what it
   * returns after that: a message that is planned and still a draft would be sent twice.
   */
  detachDraft(draftId: string): () => void {
    const d = this.repo.draft(draftId);
    return d ? this.forgetInDb(d) : () => undefined;
  }

  /**
   * A cancelled schedule is a normal draft again: shown in Drafts and uploaded in the background. Returns its id: a
   * new one when there is a draft with another text already (versions before 0.9 could leave one). That one stays.
   */
  reattachDraft(meta: OutboxMeta, pausedSendAt: number | null = null): string {
    const there = this.repo.draft(meta.req.draftId);
    const text = parseContent(there?.content_json ?? null);
    const other = text !== null && !sameContent(text, cleaned(meta.req));
    const req = other ? { ...meta.req, draftId: randomUUID() } : meta.req;
    if (there && text && !other) {
      // (A late save did not know that it was a reply.)
      const { mode, sourceMessageId, sourceKey, inReplyTo, references } = meta;
      this.repo.upsertDraft({ ...there, mode, source_message_pk: sourceMessageId, source_key: sourceKey ?? null, in_reply_to: inReplyTo, references_h: references });
      this.repo.setPausedSendAt(req.draftId, pausedSendAt);
      this.saveDraftNow(req);
      return req.draftId;
    }
    this.repo.upsertDraft({
      draft_id: req.draftId,
      account_id: req.accountId,
      mode: meta.mode,
      source_message_pk: meta.sourceMessageId,
      in_reply_to: meta.inReplyTo,
      references_h: meta.references,
      message_id: other ? generateMessageId(this.requireAccount(req.accountId).email) : meta.messageId,
      content_json: JSON.stringify(req),
      server_folder_id: null,
      updated_at: this.ctx.now(),
      local_message_pk: null,
      server_dirty: 0,
      rev: 0,
      source_key: meta.sourceKey ?? null,
    });
    this.repo.setPausedSendAt(req.draftId, pausedSendAt);
    this.saveDraftNow(req);
    return req.draftId;
  }

  /**
   * Hand a scheduled message to the Outbox. It leaves at once (no undo-send delay). `link` runs in the
   * same transaction as the insert, so the schedule and the Outbox never disagree after a crash.
   * `unclear`: do not send it, it may have been sent already; the user decides.
   */
  async enqueueScheduled(a: {
    scheduledId: number;
    accountId: string;
    subject: string;
    meta: OutboxMeta;
    raw: Buffer;
    link: (outboxId: number) => void;
    /** The history of an earlier Outbox row of this message (written by versions before 0.7). */
    attempts?: number;
    lastError?: string | null;
    unclear?: boolean;
  }): Promise<number> {
    const now = this.ctx.now();
    const meta: OutboxMeta = { ...a.meta, scheduledId: a.scheduledId };
    const { id, after } = await this.addRow(a.raw, (rawPath) => {
      const outboxId = this.repo.insertOutbox({
        accountId: a.accountId,
        subject: a.subject,
        sendAfter: now,
        metaJson: JSON.stringify(meta),
        createdAt: now,
        rawPath,
        attempts: a.attempts,
        lastError: a.lastError,
      });
      a.link(outboxId);
      // (In one step: a row that only waits here would be sent.)
      return { id: outboxId, after: a.unclear ? this.unclearInDb(outboxId, a.scheduledId, NOT_CONFIRMED_CLOSED) : null };
    });
    if (after) {
      after();
    } else {
      this.ctx.hub.emit({ type: 'outbox:changed' });
      this.schedule(id, now);
    }
    return id;
  }

  /** The Outbox rows made by scheduled messages, by schedule id. */
  scheduledRows(): Map<number, OutboxRow> {
    const out = new Map<number, OutboxRow>();
    for (const row of this.repo.listOutbox()) {
      const sid = parseColumn(outboxLink, row.meta_json)?.scheduledId;
      if (sid !== undefined) out.set(sid, row);
    }
    return out;
  }

  /** Take a row out of the Outbox that the server certainly does not have. Run what it returns after the commit. */
  dropRow(row: OutboxRow): () => void {
    this.repo.deleteOutbox(row.id);
    return () => {
      const t = this.timers.get(row.id);
      if (t) clearTimeout(t);
      this.timers.delete(row.id);
      void rm(row.raw_path, { force: true }).catch(() => undefined);
    };
  }

  /** `work` takes a message out of the Outbox or the schedule and makes it a draft again: all of it, or nothing. */
  toDraft<T>(work: () => T): T {
    try {
      return this.ctx.db.transaction(work)();
    } catch (e) {
      // (The state of an upload is not in the database.)
      for (const [id, s] of [...this.syncState]) if (!this.repo.draft(id)) this.trackSync(id, s.accountId, null);
      throw e;
    }
  }

  /** Forget picked files (their schedule is gone). */
  async dropPickedFiles(tokens: string[]): Promise<void> {
    await this.dropFiles(tokens);
  }

  list(): OutboxItem[] {
    const out: OutboxItem[] = [];
    for (const r of this.repo.listOutbox()) {
      if (r.state === 'sent') continue; // it left; only its copy in Sent is still on the way
      const unclear = r.state === 'failed' && r.maybe_sent === 1;
      const damaged = r.state === 'failed' && parseColumn(outboxMeta, r.meta_json) === null;
      out.push({
        id: r.id,
        accountId: r.account_id,
        subject: r.subject,
        state: r.state,
        lastError: r.last_error,
        sendAt: r.send_after,
        attempts: r.attempts,
        ...(unclear ? { maybeSent: true as const } : {}),
        ...(damaged ? { damaged: true as const } : {}),
      });
    }
    return out;
  }

  /** "Retry", and "Send again" on a message that may have been sent. */
  retry(id: number): void {
    const row = this.requireOutbox(id);
    if (row.state === 'sending') return;
    if (!parseColumn(outboxMeta, row.meta_json)) throw new AppException('INVALID_INPUT', DAMAGED);
    // maybe_sent stays: the attempt looks into the Sent folder one last time before it sends.
    this.repo.updateOutbox(id, { state: 'queued', attempts: 0, last_error: null, send_after: this.ctx.now(), data_at: null });
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.schedule(id, this.ctx.now());
  }

  /** "It was sent": the user knows that an unclear message arrived. Finish it like any sent message. */
  markSent(id: number): void {
    const row = this.requireOutbox(id);
    if (row.state !== 'failed' || row.maybe_sent !== 1) {
      throw new AppException('INVALID_INPUT', 'This message is not waiting for that answer.');
    }
    this.setAccepted(id, null);
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.schedule(id, this.ctx.now());
  }

  async cancel(id: number): Promise<OutboxCancelRes> {
    const row = this.requireOutbox(id);
    if (row.state === 'sending' || (row.state === 'queued' && this.running.has(id))) {
      throw new AppException('CANCELLED', 'The message is already being sent.');
    }
    const meta = parseColumn(outboxMeta, row.meta_json);
    const res = this.toDraft(() => ({ dropped: this.dropRow(row), ...this.draftOf(row, meta) }));
    res.dropped();
    res.after();
    this.checks.delete(id);
    this.sendAnyway.delete(id);
    this.ctx.hub.emit({ type: 'outbox:changed' });
    return { draftId: res.draftId };
  }

  /** The draft of a message that is taken out of the Outbox. */
  private draftOf(row: OutboxRow, meta: OutboxMeta | null): { draftId: string | null; after: () => void } {
    const scheduledId = meta?.scheduledId ?? parseColumn(outboxLink, row.meta_json)?.scheduledId;
    // A scheduled message that was cancelled on its way: the schedule is over, it is a draft again.
    const plan = scheduledId === undefined ? undefined : this.ctx.scheduler?.onOutboxCancelled(scheduledId);
    let draftId = plan?.draftId ?? null;
    if (!draftId && meta) {
      // A scheduled message that failed has no draft any more: make one, or its text would be lost.
      // (Or there is a draft next to it: see reattachDraft.)
      const d = this.repo.draft(meta.req.draftId);
      if (!d || scheduledId !== undefined) {
        draftId = this.reattachDraft(meta);
      } else {
        draftId = d.draft_id;
        // Show it in Drafts at once: until now only this row holds the text, and the window that opens next
        // may simply be closed again.
        const content = parseContent(d.content_json);
        if (content && this.ctx.accounts.get(d.account_id)) this.saveDraftNow(content);
      }
    }
    // It may have been sent: what the user writes now is another message.
    const again = meta && row.maybe_sent === 1 ? this.repo.draft(meta.req.draftId) : null;
    const own = again && again.message_id === meta?.messageId ? this.rekeyInDb(again) : undefined;
    return {
      draftId,
      after: () => {
        plan?.after();
        own?.();
      },
    };
  }

  private requireOutbox(id: number): OutboxRow {
    const row = this.repo.outbox(id);
    if (!row || row.state === 'sent') throw new AppException('NOT_FOUND', 'That message is no longer in the outbox.');
    return row;
  }

  // ---------- quitting ----------

  private online(accountId: string): boolean {
    return this.sessions.has(accountId) && this.sessions.get(accountId).isReady();
  }

  /** What quitting now would leave unsent. `ready`: can leave right away. `waiting`: no connection. */
  unsent(): { ready: number; waiting: number } {
    let ready = 0;
    let waiting = 0;
    for (const row of this.repo.listOutbox()) {
      if (row.state === 'sending' || (row.state === 'queued' && this.online(row.account_id))) ready++;
      else if (row.state === 'queued') waiting++;
    }
    return { ready, waiting };
  }

  /**
   * Quit: send what still waits (undo delay, a retry) now, if its account is online, and wait for it and
   * for sends that run already, `limitMs` at most.
   */
  async sendNow(limitMs: number): Promise<SendNowResult> {
    const runs: Promise<void>[] = [];
    const tried: number[] = [];
    for (const row of this.repo.listOutbox()) {
      const running = this.running.get(row.id);
      if (running) runs.push(running);
      else if (row.state === 'queued' && this.online(row.account_id)) runs.push(this.run(row.id));
      else continue;
      if (row.state !== 'failed') tried.push(row.id);
    }
    await within(Promise.allSettled(runs), limitMs);
    const left = this.unsent();
    return {
      unsent: left.ready + left.waiting,
      failed: tried.filter((id) => this.repo.outbox(id)?.state === 'failed').length,
    };
  }

  // ---------- the steps of an Outbox row ----------

  /** Do the next step of this row at `at`. */
  private schedule(id: number, at: number): void {
    if (this.stopped) return;
    const old = this.timers.get(id);
    if (old) clearTimeout(old);
    // (Longer than any pause: the clock was set back. And setTimeout runs at once after more than 24 days.)
    const wait = Math.min(Math.max(0, at - this.ctx.now()), MAX_STEP_WAIT_MS);
    this.timers.set(id, setTimeout(() => void this.run(id), wait));
  }

  private run(id: number): Promise<void> {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    const current = this.running.get(id);
    if (current) {
      this.again.add(id);
      return current;
    }
    const p: Promise<void> = this.step(id)
      .catch((e) => {
        // For example a full disk: the state could not be written down. Look again in a while.
        this.ctx.log.error({ outboxId: id, err: String((e as Error)?.message ?? e) }, 'Outbox step failed');
        this.schedule(id, this.ctx.now() + (this.ctx.outboxRetryMs ?? FOLLOW_UP_RETRY_MS));
      })
      .finally(() => {
        this.running.delete(id);
        this.inflight.delete(p);
        if (this.again.delete(id) && !this.timers.has(id)) this.schedule(id, this.ctx.now());
      });
    this.running.set(id, p);
    this.inflight.add(p);
    return p;
  }

  private async step(id: number): Promise<void> {
    this.ctx.scheduler?.recover(id);
    const row = this.repo.outbox(id);
    if (!row) return;
    if (row.state === 'sent' || this.accepted.has(id)) await this.resumeSent(row);
    // No attempt runs (this is the only step of this row): the last one could not write down how it ended.
    else if (row.state === 'sending') this.recover(row);
    else if (row.state === 'queued') await this.attempt(row);
    else if (row.state === 'failed' && row.maybe_sent === 1) await this.lookInSent(row);
  }

  /** Unreadable data: keep the row, visible, and never touch it again by itself. */
  private setAside(row: OutboxRow): void {
    this.ctx.log.error({ outboxId: row.id }, 'an Outbox row is damaged; set aside');
    const scheduledId = parseColumn(outboxLink, row.meta_json)?.scheduledId;
    this.ctx.db.transaction(() => {
      this.repo.updateOutbox(row.id, { state: 'failed', last_error: DAMAGED });
      return this.ctx.scheduler?.onOutboxFinished(row.id, scheduledId, 'failed', makeError('INTERNAL', DAMAGED));
    })()?.();
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.ctx.hub.emit({ type: 'send:result', outboxId: row.id, ok: false, error: makeError('INTERNAL', DAMAGED) });
  }

  private async attempt(row: OutboxRow): Promise<void> {
    const id = row.id;
    const meta = parseColumn(outboxMeta, row.meta_json);
    if (!meta) return this.setAside(row);
    if (row.maybe_sent === 1) {
      const there = await this.sent.has(row.account_id, meta.messageId);
      if (there === true) {
        this.ctx.log.info({ outboxId: id }, 'not sent again: the message is in the Sent folder');
        this.setAccepted(id, null);
        return this.finishSent(id, meta, { note: null, announce: true, lookFirst: true });
      }
      // (Without a Sent folder there is nothing to look into, today or later.)
      if (there === null && !this.sendAnyway.has(id) && this.ctx.folders.rowByRole(row.account_id, 'sent')) {
        this.ctx.log.info({ outboxId: id }, 'not sent again yet: could not look into the Sent folder');
        this.setUnclear(row, NOT_LOOKED);
        this.sendAnyway.add(id);
        return;
      }
      this.sendAnyway.add(id);
    }
    this.repo.updateOutbox(id, { state: 'sending', data_at: null }); // maybe_sent stays until it is accepted
    this.ctx.hub.emit({ type: 'outbox:changed' });

    let transport: Transporter;
    let raw: Buffer;
    let from: string;
    try {
      raw = await readFile(row.raw_path).catch(() => Buffer.alloc(0));
      if (raw.length === 0) throw new AppException('NOT_FOUND', 'The saved message file is missing. Edit the message and send it again.');
      const { account, cred } = await this.ctx.signInGate.read(row.account_id, this.forceRefresh.delete(id));
      await this.checkpoint('beforeConnect');
      transport = createSmtpTransport(account.smtp, account.username, cred, this.ctx);
      from = account.email;
    } catch (e) {
      return this.afterFailure(row, meta, e);
    }
    const outcome = await sendOnce(
      transport,
      { envelope: { from, to: addressList(meta.req.to, meta.req.cc, meta.req.bcc) }, raw },
      async () => {
        this.repo.updateOutboxDurable(id, { data_at: this.ctx.now() });
        await this.checkpoint('handedOver');
      },
    );
    if (outcome.kind === 'refused') return this.afterFailure(row, meta, outcome.error);
    if (outcome.kind === 'unknown') {
      const err = mapNetworkError(outcome.error, 'smtp');
      this.ctx.log.warn({ outboxId: id, code: err.code, details: err.details }, 'the server did not confirm a message');
      return this.setUnclear(row, NOT_CONFIRMED);
    }
    await this.checkpoint('accepted');
    const note =
      outcome.rejected.length > 0 ? `Sent, but the server refused these addresses: ${outcome.rejected.join(', ')}` : null;
    this.setAccepted(id, note);
    await this.checkpoint('marked');
    await this.finishSent(id, meta, { note, announce: true, lookFirst: false });
  }

  /** Write down that the server has the message. If even that fails, the row stays 'sending' and is never sent again. */
  private setAccepted(id: number, note: string | null): void {
    this.accepted.add(id);
    this.sendAnyway.delete(id);
    try {
      this.repo.updateOutboxDurable(id, { state: 'sent', accepted_at: this.ctx.now(), maybe_sent: 0, last_error: note });
    } catch (e) {
      this.ctx.log.error({ outboxId: id, err: String((e as Error)?.message ?? e) }, 'could not write down that a message was sent');
    }
  }

  /** The message may have been sent. Nothing is sent again by itself; the Sent folder is searched a few times. */
  private setUnclear(row: OutboxRow, reason: string): void {
    this.ctx.db.transaction(() => this.unclearInDb(row.id, parseColumn(outboxLink, row.meta_json)?.scheduledId, reason))()();
  }

  /** The database part of `setUnclear`. The caller runs what it returns when that is committed (not before). */
  private unclearInDb(id: number, scheduledId: number | undefined, reason: string): () => void {
    this.repo.updateOutbox(id, { state: 'failed', maybe_sent: 1, last_error: reason });
    const plan = this.ctx.scheduler?.onOutboxFinished(id, scheduledId, 'unclear');
    return () => {
      plan?.();
      this.ctx.hub.emit({ type: 'outbox:changed' });
      this.ctx.hub.emit({
        type: 'send:result',
        outboxId: id,
        ok: false,
        maybeSent: true,
        ...(reason === NOT_LOOKED ? { notLooked: true as const } : {}),
        error: makeError('TIMEOUT', reason),
      });
      this.checks.delete(id);
      this.sendAnyway.delete(id);
      this.schedule(id, this.ctx.now());
    };
  }

  /** Is an unclear message in the Sent folder? Then it was sent. */
  private async lookInSent(row: OutboxRow): Promise<void> {
    const meta = parseColumn(outboxMeta, row.meta_json);
    if (!meta) return;
    const there = await this.sent.has(row.account_id, meta.messageId);
    const cur = this.repo.outbox(row.id);
    if (!cur || cur.state !== 'failed' || cur.maybe_sent !== 1) return; // the user decided meanwhile
    if (there === true) {
      this.ctx.log.info({ outboxId: row.id }, 'an unclear message is in the Sent folder: it was sent');
      this.checks.delete(row.id);
      this.setAccepted(row.id, null);
      return this.finishSent(row.id, meta, { note: null, announce: true, lookFirst: true });
    }
    const c = this.checks.get(row.id) ?? { looks: 0, failed: 0 };
    this.checks.set(row.id, c);
    if (there === null) {
      if (!this.online(row.account_id)) return; // `flush` starts anew when the account is back
      // (It does so too when the server takes logins again after it refused them for a while.)
      // Nobody has looked, so it is not one of the tries. (But when it never works, it must end.)
      const pause = (this.ctx.sentLookRetryMs ?? SENT_LOOK_RETRY_MS)[c.failed];
      if (pause !== undefined) {
        c.failed++;
        return this.schedule(row.id, this.ctx.now() + pause);
      }
    }
    c.failed = 0;
    const next = (this.ctx.sentCheckDelaysMs ?? SENT_CHECK_DELAYS_MS)[++c.looks];
    if (next !== undefined) this.schedule(row.id, this.ctx.now() + next);
  }

  /** A sent message whose follow-up work is not done (the app stopped, or there was no connection). */
  private async resumeSent(row: OutboxRow): Promise<void> {
    const meta = parseColumn(outboxMeta, row.meta_json);
    if (!meta) {
      // It was sent, and nothing is left that could be done with it.
      const scheduledId = parseColumn(outboxLink, row.meta_json)?.scheduledId;
      const after = this.ctx.db.transaction(() => [this.ctx.scheduler?.onOutboxFinished(row.id, scheduledId, 'sent'), this.dropRow(row)])();
      for (const run of after) run?.();
      return;
    }
    // The app stopped before it could say that some addresses were refused: say it now.
    const note = row.settled === 1 || row.state !== 'sent' ? null : row.last_error;
    await this.finishSent(row.id, meta, { note, announce: note !== null, lookFirst: true });
  }

  /** The message this one answers or forwards, if its id still belongs to it. */
  private sourceOf(meta: OutboxMeta): MessageId | null {
    if (meta.sourceMessageId === null || meta.mode === 'new') return null;
    const row = this.ctx.messages.row(meta.sourceMessageId);
    if (!row) return null;
    // Written before 0.7: no fingerprint, but a reply names the message it answers.
    const same = meta.sourceKey ? rowKey(row) === meta.sourceKey : meta.inReplyTo !== null && row.message_id === meta.inReplyTo;
    if (!same) this.ctx.log.info({ messageId: row.id }, 'the answered message is gone; its id belongs to another mail');
    return same ? row.id : null;
  }

  /**
   * The follow-up work of a sent message. It never throws and never leads to a second send: what does
   * not work now is done later (`resumeSent`). `lookFirst`: an earlier try may have put a copy in Sent.
   */
  private async finishSent(
    id: number,
    meta: OutboxMeta,
    o: { note: string | null; announce: boolean; lookFirst: boolean },
  ): Promise<void> {
    let row = this.repo.outbox(id);
    let settled = row === null || row.settled === 1;
    if (row && !settled) {
      try {
        this.settle(row, meta);
        settled = true;
      } catch (e) {
        this.ctx.log.warn({ outboxId: id, err: String((e as Error)?.message ?? e) }, 'sent, but the follow-up work failed; trying again later');
      }
    }
    if (o.announce) {
      this.ctx.hub.emit({ type: 'outbox:changed' });
      this.ctx.hub.emit({
        type: 'send:result',
        outboxId: id,
        ok: true,
        ...(o.note ? { error: makeError('SERVER_REJECTED', o.note) } : {}),
      });
    }
    if (!settled) {
      if (o.note) this.repo.updateOutbox(id, { last_error: null }); // said once is enough
      return this.schedule(id, this.ctx.now() + (this.ctx.outboxRetryMs ?? FOLLOW_UP_RETRY_MS));
    }
    await this.checkpoint('settled');
    row = this.repo.outbox(id);
    if (!row) return; // the account was removed meanwhile

    // Keep a copy in Sent unless the provider already does (Gmail, Outlook / Microsoft 365).
    const account = this.ctx.accounts.get(row.account_id);
    let hasCopy = true;
    if (account && !this.savesSentCopy(account)) {
      hasCopy = false;
      const raw = await readFile(row.raw_path).catch(() => null);
      if (raw) {
        const r = await this.sent.save(account.id, meta.messageId, withBccHeader(raw, meta.req.bcc), o.lookFirst);
        // Offline: `flush` goes on when the account is back. Online: try again in a while, but not forever.
        const online = this.online(account.id);
        hasCopy = r === 'done';
        if (r === 'later' && !(online && this.ctx.now() - (row.accepted_at ?? 0) > COPY_GIVE_UP_MS)) {
          if (online) this.schedule(id, this.ctx.now() + FOLLOW_UP_RETRY_MS);
          return;
        }
        if (r === 'later') this.ctx.log.warn({ outboxId: id }, 'sent, but no copy could be saved in Sent for days; giving up');
      }
    }
    if (account && hasCopy) this.sentWatch.expect(account.id, meta.messageId);
    await this.checkpoint('copied');
    this.repo.deleteOutbox(id);
    this.accepted.delete(id);
    await rm(row.raw_path, { force: true }).catch(() => undefined);
    await this.dropFiles(meta.req.attachmentTokens);
  }

  /**
   * Everything a sent message changes on this PC, all or nothing, also in the queue of server changes. Files, timers, events and the contacts follow when it is all written down.
   */
  private settle(row: OutboxRow, meta: OutboxMeta): void {
    const after = this.actions.atomic(() => {
      this.repo.updateOutbox(row.id, { state: 'sent', accepted_at: row.accepted_at ?? this.ctx.now(), settled: 1 });
      const d = this.repo.draft(meta.req.draftId);
      // The user may have gone on writing since (an unclear message can wait for days): that text stays.
      const written = parseContent(d?.content_json ?? null);
      const draft = !d ? undefined : written && !sameContent(written, cleaned(meta.req)) ? this.rekeyInDb(d) : this.forgetInDb(d);
      const plan = this.ctx.scheduler?.onOutboxFinished(row.id, meta.scheduledId, 'sent');
      const source = this.sourceOf(meta);
      const mark = source === null ? undefined : this.actions.repliedInDb(source, meta.mode === 'forward' ? 'forwarded' : 'answered');
      return [plan, draft, mark];
    });
    for (const run of after) run?.();
    this.sentTexts.set(meta.req.draftId, contentHash(meta.req));
    // The people we wrote to become the best autocomplete suggestions at once. (The mark keeps the
    // Sent-folder copy that arrives later from being counted a second time.) The numbers live in memory too: a try
    // that was rolled back must not count.
    try {
      if (meta.req.draftId.startsWith('unsub-')) this.ctx.contacts.ignoreSent(row.account_id, meta.messageId);
      else this.ctx.contacts.recordSent(row.account_id, [...meta.req.to, ...meta.req.cc, ...meta.req.bcc], meta.messageId);
    } catch (e) {
      this.ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'contacts update failed');
    }
  }

  /** The server certainly does not have the message: try again later, or give up and say so. */
  private afterFailure(row: OutboxRow, meta: OutboxMeta, e: unknown): void {
    let err = mapNetworkError(e, 'smtp');
    const oauth = this.ctx.accounts.get(row.account_id)?.authType === 'oauth2';
    if (oauth && err.code === 'AUTH_FAILED') {
      if (!this.refreshTried.has(row.id)) {
        // The access token may just be stale: try once more with a new one.
        this.refreshTried.add(row.id);
        this.forceRefresh.add(row.id);
        this.repo.updateOutbox(row.id, { state: 'queued', send_after: this.ctx.now(), data_at: null });
        this.ctx.hub.emit({ type: 'outbox:changed' });
        this.schedule(row.id, this.ctx.now());
        return;
      }
      err = makeError('OAUTH_REAUTH_REQUIRED', 'Microsoft did not accept the sign-in. Sign in again.', {
        details: err.details,
      });
    }
    if (err.code === 'OAUTH_REAUTH_REQUIRED') {
      this.ctx.hub.emit({ type: 'account:authRequired', accountId: row.account_id, reason: 'oauth' });
    }
    const attempts = row.attempts + 1;
    this.ctx.log.warn({ outboxId: row.id, code: err.code, attempts }, 'send failed');
    const delays = this.ctx.sendRetryDelaysMs ?? RETRY_DELAYS_MS;
    if (err.retryable && attempts <= delays.length) {
      const at = this.ctx.now() + delays[attempts - 1]!;
      this.repo.updateOutbox(row.id, {
        state: 'queued',
        attempts,
        last_error: err.message,
        send_after: at,
        data_at: null,
      });
      this.ctx.hub.emit({ type: 'outbox:changed' });
      this.schedule(row.id, at); // does nothing while the app closes: the next start goes on
      return;
    }
    this.ctx.db.transaction(() => {
      this.repo.updateOutbox(row.id, { state: 'failed', attempts, last_error: err.message, data_at: null });
      return this.ctx.scheduler?.onOutboxFinished(row.id, meta.scheduledId, 'failed', err);
    })()?.();
    this.sendAnyway.delete(row.id);
    // An earlier try may still have worked: this one was "Send again".
    const unclear = row.maybe_sent === 1;
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.ctx.hub.emit({ type: 'send:result', outboxId: row.id, ok: false, ...(unclear ? { maybeSent: true as const } : {}), error: err });
    if (unclear) {
      this.checks.delete(row.id);
      this.schedule(row.id, this.ctx.now());
    }
  }
}
