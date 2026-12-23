// Compose, drafts, send and the outbox (ARCHITECTURE 5.7).
//
// Sending is always queued: compose.send stores the finished message in the outbox and starts the
// real SMTP send after the undo-send delay. outbox.cancel inside that window is "Undo send".
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
  OutboxCancelRes,
  OutboxItem,
  PrepareComposeReq,
  SaveDraftRes,
  SendReq,
  SendRes,
} from '../../shared/ipc';
import { AppException, makeError, toAppError } from '../../shared/errors';
import { replaceControlChars } from '../../shared/safety';
import { findProviderByHost } from '../../shared/providers';
import { isValidEmail } from '../accounts/autodiscover';
import type { SendNowResult } from '../../shared/internal';
import type { DraftsApi, EngineContext, SendPoint } from '../context';
import { draftContent, outboxLink, outboxMeta, parseColumn } from '../db/json';
import { ComposeRepo, type DraftStateRow, type OutboxRow } from '../db/repos/composeRepo';
import type { MessageRow } from '../db/repos/messageRepo';
import { mapNetworkError } from '../imap/errors';
import type { SessionManager } from '../imap/sessionManager';
import { toSequenceSet } from '../imap/syncDiff';
import { makeSnippet, safeFileName } from '../messages/bodyUtils';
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
import { SentFolder } from './sentFolder';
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
const RETRY_DELAYS_MS = [10_000, 60_000, 5 * 60_000];
const FILE_KEEP_MS = 14 * 24 * 3600 * 1000;
const DRAFT_PUSH_DELAY_MS = 1500;
const DRAFT_RETRY_MS = 30_000;
/** A message that may have been sent: when to look into the Sent folder (some servers file their copy late). */
const SENT_CHECK_DELAYS_MS = [0, 15_000, 60_000, 5 * 60_000];
/** The follow-up work of a sent message failed for a passing reason: try again after this. */
const FOLLOW_UP_RETRY_MS = 60_000;
/** The copy in Sent: give up when an account that is online refuses to take it for this long. */
const COPY_GIVE_UP_MS = 7 * 24 * 3600 * 1000;
/** A file in the outbox folder that no row points to is deleted when it is older than this. */
const ORPHAN_FILE_MS = 24 * 3600 * 1000;

const NOT_CONFIRMED = 'The connection to the mail server was lost before it confirmed the message.';
const NOT_CONFIRMED_CLOSED = 'Letterdock closed before the mail server confirmed the message.';
const DAMAGED = 'This message is damaged and cannot be sent. Delete it and write it again.';

/** `p`, or undefined after `ms`. `p` itself keeps running. */
export function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(undefined), ms);
    p.then(resolve, reject).finally(() => clearTimeout(t));
  });
}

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

const copyKey = (accountId: string, messageId: string) => `${accountId}\n${messageId}`;

export class ComposeService implements DraftsApi {
  private repo: ComposeRepo;
  private readonly sent: SentFolder;
  /** Outbox rows: the next step of each, and the steps that run now. */
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  private running = new Map<number, Promise<void>>();
  /** Rows whose next step came up while one was running. */
  private again = new Set<number>();
  /** Messages the server took while the app runs: true even when writing that down failed. */
  private accepted = new Set<number>();
  /** How often the Sent folder was searched for a message that may have been sent. */
  private checks = new Map<number, number>();
  /** OAuth sends that were refused once and get one try with a brand-new access token. */
  private forceRefresh = new Set<number>();
  private refreshTried = new Set<number>();
  private inflight = new Set<Promise<void>>();
  private stopped = false;
  /** Draft uploads: timers, running ones, and the upload state of drafts whose server copy is old. */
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
    ctx.drafts = this;
  }

  // ---------- lifecycle ----------

  /** Go on with the Outbox where the last run stopped, and tidy old files. */
  start(): void {
    this.stopped = false;
    for (const row of this.repo.listOutbox()) {
      try {
        this.recover(row);
      } catch (e) {
        this.ctx.log.error({ outboxId: row.id, err: String((e as Error)?.message ?? e) }, 'could not go on with an Outbox row');
      }
    }
    void this.gcFiles().catch(() => undefined);
    // Drafts that were not uploaded before the app closed: show them as waiting, then upload.
    for (const d of this.repo.dirtyDrafts()) {
      try {
        this.restoreDirty(d);
      } catch (e) {
        this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not restore a draft');
      }
    }
  }

  /** What the last run left behind (see "send & outbox" below for the states). */
  private recover(row: OutboxRow): void {
    if (this.running.has(row.id)) return;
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
    const keep = this.ctx.scheduler?.protectedTokens() ?? new Set<string>();
    const used = new Set<string>();
    for (const row of this.repo.listOutbox()) {
      used.add(basename(row.raw_path));
      for (const t of parseColumn(outboxMeta, row.meta_json)?.req.attachmentTokens ?? []) keep.add(t);
    }
    for (const f of this.repo.filesOlderThan(this.ctx.now() - FILE_KEEP_MS)) {
      if (keep.has(f.token)) continue; // a scheduled or unsent message still needs it
      this.repo.deleteFile(f.token);
      await rm(dirname(f.path), { recursive: true, force: true }).catch(() => undefined);
    }
    // The file of a message is written before its row: a crash in between leaves a file without a row.
    const dir = join(this.ctx.dataDir, 'outbox');
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (used.has(name)) continue;
      const file = join(dir, name);
      const st = await stat(file).catch(() => null);
      if (st && Date.now() - st.mtimeMs > ORPHAN_FILE_MS) await rm(file, { force: true }).catch(() => undefined);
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
    const dir = join(this.ctx.dataDir, 'compose', randomUUID());
    await mkdir(dir, { recursive: true });
    const dest = join(dir, safeFileName(name, 'attachment'));
    await copyFile(path, dest);
    return this.insertFile(dest, name, st.size, contentType);
  }

  async attachData(req: AttachDataReq): Promise<DraftAttachment> {
    if (req.data.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new AppException('INVALID_INPUT', `"${req.filename}" is larger than 25 MB.`);
    }
    const name = this.cleanName(req.filename);
    const dir = join(this.ctx.dataDir, 'compose', randomUUID());
    await mkdir(dir, { recursive: true });
    const dest = join(dir, safeFileName(name, 'attachment'));
    await writeFile(dest, req.data);
    return this.insertFile(dest, name, req.data.byteLength, req.contentType);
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

  private async forwardAttachments(src: MessageBody): Promise<DraftAttachment[]> {
    const out: DraftAttachment[] = [];
    for (const a of src.attachments) {
      if (a.inline) continue;
      try {
        const prepared = await this.messages.prepareAttachment(a.id);
        out.push(await this.registerFile(prepared.path, prepared.filename, prepared.contentType));
      } catch (e) {
        this.ctx.log.warn({ err: toAppError(e).code }, 'could not copy an attachment for forward');
      }
    }
    return out;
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
      return this.fromServerDraft(req.draftMessageId);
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
    const src = await this.messages.get(row.id);
    const html = initialHtml({ mode, signature: account.signature, source: src });
    if (mode === 'forward') {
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
          attachments: await this.forwardAttachments(src),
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
    const html = initialHtml({ mode, signature: account.signature, source: src });
    let attachments: DraftAttachment[] = [];
    if (mode === 'forward') {
      for (const f of files) {
        try {
          attachments.push(await this.attachData({ filename: f.filename, contentType: f.contentType, data: f.data }));
        } catch (e) {
          this.ctx.log.warn({ err: toAppError(e).code }, 'could not copy an attachment for forward');
        }
      }
    } else {
      attachments = [];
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
    const draft = this.createDraft(draftId, account, mode, { ...fields, html, attachments }, null, inReplyTo, references);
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
    f: Pick<ComposeDraft, 'to' | 'cc' | 'bcc' | 'subject' | 'html' | 'attachments'>,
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
    return { draftId, accountId: account.id, mode, inReplyToMessageId: sourcePk, ...f };
  }

  private keyOf(messagePk: MessageId | null): string | null {
    const row = messagePk === null ? null : this.ctx.messages.row(messagePk);
    return row ? rowKey(row) : null;
  }

  /** Reopen a draft that was saved or whose send was undone. */
  private reopen(draftId: string): ComposeDraft {
    const d = this.repo.draft(draftId);
    const content = parseContent(d?.content_json ?? null);
    if (!d || !content) {
      throw new AppException('NOT_FOUND', 'This draft is no longer available.');
    }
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
      attachments: this.attachmentsFor(content.attachmentTokens),
      pausedSendAt: d.paused_send_at ?? null,
    };
  }

  /** The "scheduling is paused" strip was shown: forget the old time. */
  clearPaused(draftId: string): void {
    this.repo.setPausedSendAt(draftId, null);
  }

  /** Edit a draft message from a Drafts folder. Formatting is reduced to text (safe by design). */
  private async fromServerDraft(messageId: MessageId): Promise<ComposeDraft> {
    const row = this.ctx.messages.row(messageId);
    if (!row) throw new AppException('NOT_FOUND', 'The draft is no longer available.');
    const folder = this.ctx.folders.row(row.folder_id);
    if (folder?.role !== 'drafts') {
      throw new AppException('INVALID_INPUT', 'This message is not a draft.');
    }
    const account = this.requireAccount(row.account_id);
    const src = await this.messages.get(row.id);
    const draftId = randomUUID();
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
        attachments: await this.forwardAttachments(src),
      },
      null,
      src.inReplyTo,
      src.references,
      src.header.messageIdHeader ?? undefined,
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
    this.repo.upsertDraft({ ...mine, server_folder_id: folder.id, local_message_pk: row.id });
    return draft;
  }

  // ---------- validation & message building ----------

  private validate(req: SendReq): { account: Account; attachments: DraftAttachment[] } {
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
    const attachments = req.attachmentTokens.map((t) => {
      const f = this.repo.file(t);
      if (!f) throw new AppException('NOT_FOUND', 'An attachment is no longer available. Add it again.');
      return { tokenId: t, filename: f.filename, size: f.size, contentType: f.content_type };
    });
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
    const files = req.attachmentTokens.map((t) => this.repo.file(t)!).filter(Boolean);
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
      return Promise.resolve(this.saveDraftNow(req));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  private saveDraftNow(req: SendReq): SaveDraftRes {
    const account = this.requireAccount(req.accountId);
    const prev = this.repo.draft(req.draftId);
    const messageId = prev?.message_id ?? generateMessageId(account.email);
    // Missing files must not block autosave: skip tokens we no longer know.
    const known = req.attachmentTokens.filter((t) => this.repo.file(t));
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

  /** Set the upload state of a draft (row, memory and UI). */
  private setSync(d: DraftStateRow, state: DraftSyncState | null): void {
    this.trackSync(d.draft_id, d.account_id, state);
    const cur = this.repo.draft(d.draft_id);
    const row = cur ? this.localRow(cur) : null;
    if (!row) return;
    const want = state === 'saved' ? null : state;
    if (row.draft_sync === want) return;
    this.ctx.messages.setDraftSync([row.id], want);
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
        .catch(() => undefined)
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
        void p.finally(() => {
          if (this.pushRuns.get(key) === p) this.pushRuns.delete(key);
        });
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
      const raw = withBccHeader(
        await this.build(content, account, d.message_id, d.in_reply_to, d.references_h),
        content.bcc,
      );
      const uid = await session.run('user', async (c) => {
        const res = await c.append(folder.path, raw, ['\\Draft', '\\Seen'], new Date());
        const keep = res ? (res as { uid?: number }).uid : undefined;
        await c.mailboxOpen(folder.path);
        const same = (await c.search({ header: { 'message-id': d.message_id } }, { uid: true })) || [];
        const old = same.filter((u) => u !== keep);
        // Without UIDPLUS we cannot tell which copy is new: keep the highest UID.
        const newest = same.length > 0 ? Math.max(...same) : undefined;
        const drop = keep === undefined ? old.filter((u) => u !== newest) : old;
        if (drop.length > 0) await c.messageDelete(toSequenceSet(drop), { uid: true });
        return keep ?? newest;
      });
      this.finishPush(d, rev, folder.id, uid);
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

  /** The server has save number `rev`: link the local row to it and clear the "waiting" mark. */
  private finishPush(d: DraftStateRow, rev: number, folderId: number, uid: number | undefined): void {
    const cur = this.repo.draft(d.draft_id);
    if (!cur) {
      // Discarded or sent while the upload ran: take the copy we just made off the server again.
      this.repo.addTombstone(d.account_id, d.message_id, this.ctx.now());
      void this.purgeServerDrafts(d.account_id);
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
        // Older copies are gone from the server now. A row at the new UID (a sync may have added
        // it already) is a second row for the same draft.
        for (const r of this.ctx.messages.serverRowsByMessageId(folderId, cur.message_id)) {
          if (r.id !== pk) {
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
  }

  /** "Retry" on a draft row. */
  retrySave(messageId: MessageId): void {
    const d = this.repo.draftByRow(messageId);
    if (d && d.server_dirty === 1) this.schedulePush(d.draft_id, 0);
  }

  reconcile(folderId: number, addedIds: number[]): number[] {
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
      if (this.repo.hasTombstone(row.account_id, row.message_id)) {
        // A copy of a draft that was sent or thrown away: not shown, and deleted on the server.
        this.ctx.messages.deleteById(id);
        removed.push(id);
        void this.purgeServerDrafts(row.account_id);
        continue;
      }
      for (const d of this.repo.draftsByMessageId(row.account_id, row.message_id)) {
        if (d.local_message_pk === id) continue;
        if (d.server_dirty === 1) {
          // Our newer text has not reached the server yet: the server copy is an older version.
          this.ctx.messages.deleteById(id);
          removed.push(id);
        } else {
          // The server copy is the newest: it replaces the row we showed before.
          const old = d.local_message_pk;
          const oldRow = old !== null ? this.ctx.messages.row(old) : null;
          if (old !== null && oldRow && oldRow.folder_id === folderId && old !== id) {
            this.ctx.messages.deleteById(old);
            this.ctx.hub.changed({ folderIds: [folderId], removed: [old] });
          }
          this.repo.setLocalRow(d.draft_id, id);
          // Seen on the server: a copy without a Message-ID that it replaces can go.
          if (this.repo.releaseOldCopy(d.account_id, d.message_id)) void this.purgeServerDrafts(d.account_id);
        }
        break;
      }
    }
    if (removed.length > 0) this.ctx.folders.recomputeCounts(folderId);
    return removed;
  }

  private isReleasedCopy(row: MessageRow): boolean {
    const uv = this.ctx.folders.syncState(row.folder_id)?.uidvalidity ?? null;
    return this.repo
      .releasedCopies(row.account_id)
      .some((c) => c.folder_id === row.folder_id && c.uid === row.uid && c.uidvalidity === uv);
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

  /** Delete the draft state and its row in the local Drafts folder. */
  private forgetLocal(d: DraftStateRow): void {
    const t = this.pushTimers.get(d.draft_id);
    if (t) clearTimeout(t);
    this.pushTimers.delete(d.draft_id);
    // The server may hold a copy (also one that is still being uploaded or not linked yet): write
    // down that it must go, together with forgetting the draft, so a crash cannot separate them.
    const mayHaveCopy = d.server_folder_id !== null || d.rev > 0;
    this.ctx.db.transaction(() => {
      this.repo.deleteDraft(d.draft_id);
      if (mayHaveCopy) this.repo.addTombstone(d.account_id, d.message_id, this.ctx.now());
      this.repo.releaseOldCopy(d.account_id, d.message_id);
    })();
    if (mayHaveCopy) void this.purgeServerDrafts(d.account_id);
    this.trackSync(d.draft_id, d.account_id, null);
    const row = this.localRow(d);
    if (row) {
      this.ctx.messages.deleteById(row.id);
      this.ctx.folders.recomputeCounts(row.folder_id);
      this.ctx.hub.changed({ folderIds: [row.folder_id], removed: [row.id] });
    }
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
      const gone = await session.run('user', async (c) => {
        await c.mailboxOpen(folder.path);
        const uids = (await c.search({ header: { 'message-id': t.message_id } }, { uid: true })) || [];
        if (uids.length > 0 && this.repo.hasTombstone(accountId, t.message_id)) {
          await c.messageDelete(toSequenceSet(uids), { uid: true });
        }
        return uids.length;
      });
      // An upload of a draft with this Message-ID may have started meanwhile (cleared the row).
      if (!this.pushRuns.has(copyKey(accountId, t.message_id))) {
        this.repo.clearTombstone(accountId, t.message_id);
      }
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

  private async dropFiles(tokens: string[]): Promise<void> {
    for (const t of tokens) {
      const f = this.repo.file(t);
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
    if (!own) return generateMessageId(account.email);
    const unclear = this.repo
      .listOutbox()
      .some((r) => r.maybe_sent === 1 && parseColumn(outboxMeta, r.meta_json)?.messageId === own);
    return unclear ? generateMessageId(account.email) : own;
  }

  /** Same checks for Send and Send later. Freezes From, signature, quote and attachments. */
  async buildForSchedule(req: SendReq): Promise<{ account: Account; raw: Buffer; meta: OutboxMeta }> {
    const { account } = this.validate(req);
    const d = this.repo.draft(req.draftId);
    const messageId = this.newMessageId(d, account);
    const inReplyTo = d?.in_reply_to ?? null;
    const references = d?.references_h ?? null;
    const raw = await this.build(req, account, messageId, inReplyTo, references);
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
  private async addRow(raw: Buffer, insert: (rawPath: string) => number): Promise<number> {
    const rawPath = join(this.ctx.dataDir, 'outbox', `${randomUUID()}.eml`);
    try {
      await mkdir(dirname(rawPath), { recursive: true });
      await writeFile(rawPath, raw, { flush: true });
    } catch (e) {
      await rm(rawPath, { force: true }).catch(() => undefined);
      throw new AppException('INTERNAL', 'Could not queue the message.', { details: String(e) });
    }
    try {
      return this.ctx.db.transaction(() => insert(rawPath))();
    } catch (e) {
      await rm(rawPath, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  /** `noDelay`: leave at once (system mail such as an unsubscribe request; no undo window). */
  async send(req: SendReq, opts: { noDelay?: boolean } = {}): Promise<SendRes> {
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
   * the schedule uses them for Edit / Cancel.
   */
  detachDraft(draftId: string): void {
    const d = this.repo.draft(draftId);
    if (!d) return;
    this.forgetLocal(d);
  }

  /** A cancelled schedule is a normal draft again: shown in Drafts and uploaded in the background. */
  reattachDraft(meta: OutboxMeta, pausedSendAt: number | null = null): string {
    const req = meta.req;
    this.repo.upsertDraft({
      draft_id: req.draftId,
      account_id: req.accountId,
      mode: meta.mode,
      source_message_pk: meta.sourceMessageId,
      in_reply_to: meta.inReplyTo,
      references_h: meta.references,
      message_id: meta.messageId,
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
    const id = await this.addRow(a.raw, (rawPath) => {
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
      return outboxId;
    });
    if (a.unclear) {
      this.setUnclear(this.repo.outbox(id)!, NOT_CONFIRMED_CLOSED);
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

  /** Take a row out of the Outbox that the server certainly does not have. */
  dropRow(row: OutboxRow): void {
    const t = this.timers.get(row.id);
    if (t) clearTimeout(t);
    this.timers.delete(row.id);
    this.repo.deleteOutbox(row.id);
    void rm(row.raw_path, { force: true }).catch(() => undefined);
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
    this.checks.delete(id);
    this.dropRow(row);
    this.ctx.hub.emit({ type: 'outbox:changed' });
    const meta = parseColumn(outboxMeta, row.meta_json);
    const scheduledId = meta?.scheduledId ?? parseColumn(outboxLink, row.meta_json)?.scheduledId;
    // A scheduled message that was cancelled on its way: the schedule is over, it is a draft again.
    let draftId = scheduledId === undefined ? null : (this.ctx.scheduler?.onOutboxCancelled(scheduledId) ?? null);
    if (!draftId && meta) {
      // A scheduled message that failed has no draft any more: make one, or its text would be lost.
      draftId = this.repo.draft(meta.req.draftId) ? meta.req.draftId : this.reattachDraft(meta);
    }
    return { draftId };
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
    const wait = Math.max(0, at - this.ctx.now());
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
      .catch((e) => this.ctx.log.error({ outboxId: id, err: String((e as Error)?.message ?? e) }, 'Outbox step failed'))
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
    const row = this.repo.outbox(id);
    if (!row) return;
    if (row.state === 'sent' || this.accepted.has(id)) await this.resumeSent(row);
    else if (row.state === 'queued') await this.attempt(row);
    else if (row.state === 'failed' && row.maybe_sent === 1) await this.lookInSent(row);
  }

  /** Unreadable data: keep the row, visible, and never touch it again by itself. */
  private setAside(row: OutboxRow): void {
    this.ctx.log.error({ outboxId: row.id }, 'an Outbox row is damaged; set aside');
    const scheduledId = parseColumn(outboxLink, row.meta_json)?.scheduledId;
    this.ctx.db.transaction(() => {
      this.repo.updateOutbox(row.id, { state: 'failed', last_error: DAMAGED });
      this.ctx.scheduler?.onOutboxFinished(row.id, scheduledId, 'failed', makeError('INTERNAL', DAMAGED));
    })();
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.ctx.hub.emit({ type: 'send:result', outboxId: row.id, ok: false, error: makeError('INTERNAL', DAMAGED) });
  }

  private async attempt(row: OutboxRow): Promise<void> {
    const id = row.id;
    const meta = parseColumn(outboxMeta, row.meta_json);
    if (!meta) return this.setAside(row);
    if (row.maybe_sent === 1 && (await this.sent.has(row.account_id, meta.messageId)) === true) {
      this.ctx.log.info({ outboxId: id }, 'not sent again: the message is in the Sent folder');
      this.setAccepted(id, null);
      return this.finishSent(id, meta, { note: null, announce: true, lookFirst: true });
    }
    this.repo.updateOutbox(id, { state: 'sending', data_at: null, maybe_sent: 0 });
    this.ctx.hub.emit({ type: 'outbox:changed' });

    let transport: Transporter;
    let raw: Buffer;
    let from: string;
    try {
      const account = this.ctx.accounts.get(row.account_id);
      if (!account) throw new AppException('NOT_FOUND', 'The account was removed.');
      raw = await readFile(row.raw_path).catch(() => Buffer.alloc(0));
      if (raw.length === 0) throw new AppException('NOT_FOUND', 'The saved message file is missing. Edit the message and send it again.');
      const cred = await this.ctx.secrets.getCredential(account.id, this.forceRefresh.delete(id));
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
    try {
      this.repo.updateOutboxDurable(id, { state: 'sent', accepted_at: this.ctx.now(), maybe_sent: 0, last_error: note });
    } catch (e) {
      this.ctx.log.error({ outboxId: id, err: String((e as Error)?.message ?? e) }, 'could not write down that a message was sent');
    }
  }

  /** The message may have been sent. Nothing is sent again by itself; the Sent folder is searched a few times. */
  private setUnclear(row: OutboxRow, reason: string): void {
    const scheduledId = parseColumn(outboxLink, row.meta_json)?.scheduledId;
    this.ctx.db.transaction(() => {
      this.repo.updateOutbox(row.id, { state: 'failed', maybe_sent: 1, last_error: reason });
      this.ctx.scheduler?.onOutboxFinished(row.id, scheduledId, 'unclear');
    })();
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.ctx.hub.emit({ type: 'send:result', outboxId: row.id, ok: false, maybeSent: true, error: makeError('TIMEOUT', reason) });
    this.checks.delete(row.id);
    this.schedule(row.id, this.ctx.now());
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
    const delays = this.ctx.sentCheckDelaysMs ?? SENT_CHECK_DELAYS_MS;
    const next = (this.checks.get(row.id) ?? 0) + 1;
    this.checks.set(row.id, next);
    if (next < delays.length) this.schedule(row.id, this.ctx.now() + delays[next]!);
  }

  /** A sent message whose follow-up work is not done (the app stopped, or there was no connection). */
  private async resumeSent(row: OutboxRow): Promise<void> {
    const meta = parseColumn(outboxMeta, row.meta_json);
    if (!meta) {
      // It was sent, and nothing is left that could be done with it.
      this.ctx.scheduler?.onOutboxFinished(row.id, parseColumn(outboxLink, row.meta_json)?.scheduledId, 'sent');
      this.dropRow(row);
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
      return this.schedule(id, this.ctx.now() + FOLLOW_UP_RETRY_MS);
    }
    await this.checkpoint('settled');
    row = this.repo.outbox(id);
    if (!row) return; // the account was removed meanwhile

    // Keep a copy in Sent unless the provider already does (Gmail, Outlook / Microsoft 365).
    const account = this.ctx.accounts.get(row.account_id);
    if (account && !this.savesSentCopy(account)) {
      const raw = await readFile(row.raw_path).catch(() => null);
      if (raw) {
        const r = await this.sent.save(account.id, meta.messageId, withBccHeader(raw, meta.req.bcc), o.lookFirst);
        // Offline: `flush` goes on when the account is back. Online: try again in a while, but not forever.
        const online = this.online(account.id);
        if (r === 'later' && !(online && this.ctx.now() - (row.accepted_at ?? 0) > COPY_GIVE_UP_MS)) {
          if (online) this.schedule(id, this.ctx.now() + FOLLOW_UP_RETRY_MS);
          return;
        }
        if (r === 'later') this.ctx.log.warn({ outboxId: id }, 'sent, but no copy could be saved in Sent for days; giving up');
      }
    }
    await this.checkpoint('copied');
    this.repo.deleteOutbox(id);
    this.accepted.delete(id);
    await rm(row.raw_path, { force: true }).catch(() => undefined);
    await this.dropFiles(meta.req.attachmentTokens);
  }

  /**
   * Everything a sent message changes on this PC, all or nothing. The changes that also live in memory
   * (the queue of server changes, the contacts index) come last: a rollback does not undo those.
   */
  private settle(row: OutboxRow, meta: OutboxMeta): void {
    this.ctx.db.transaction(() => {
      this.repo.updateOutbox(row.id, { state: 'sent', accepted_at: row.accepted_at ?? this.ctx.now(), settled: 1 });
      const d = this.repo.draft(meta.req.draftId);
      if (d) this.forgetLocal(d);
      this.ctx.scheduler?.onOutboxFinished(row.id, meta.scheduledId, 'sent');
      const source = this.sourceOf(meta);
      if (source !== null) this.actions.markReplied(source, meta.mode === 'forward' ? 'forwarded' : 'answered');
      // The people we wrote to become the best autocomplete suggestions at once. (The mark keeps the
      // Sent-folder copy that arrives later from being counted a second time.)
      try {
        this.ctx.contacts.recordSent(row.account_id, [...meta.req.to, ...meta.req.cc, ...meta.req.bcc], meta.messageId);
      } catch (e) {
        this.ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'contacts update failed');
      }
    })();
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
      this.ctx.scheduler?.onOutboxFinished(row.id, meta.scheduledId, 'failed', err);
    })();
    this.ctx.hub.emit({ type: 'outbox:changed' });
    this.ctx.hub.emit({ type: 'send:result', outboxId: row.id, ok: false, error: err });
  }
}
