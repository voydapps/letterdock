import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { deflate as deflateCb, inflate as inflateCb } from 'node:zlib';
import type { ImapFlow } from 'imapflow';
import type {
  FolderId,
  ListMessagesReq,
  ListMessagesRes,
  ListScope,
  LoadOlderReq,
  LoadOlderRes,
  MessageBody,
  MessageHeader,
  MessageId,
} from '../../shared/ipc';
import type { PreparedAttachment, PreviewList, PreviewProgress } from '../../shared/internal';
import { AppException } from '../../shared/errors';
import { isDiskFull } from '../db/dbErrors';
import { within } from '../within';
import { MAX_BODY_TRIES } from '../db/repos/messageRepo';
import type { EngineContext } from '../context';
import type { SessionManager } from '../imap/sessionManager';
import { findMails, lookAt, openBox } from '../imap/moveMails';
import { mailId } from './identity';
import { isOtherSource } from './otherSource';
import { clearCommandFailure, jobStartOf, takeCommandFailure, type JobStart, type Priority } from '../imap/connectionPool';
import { mapNetworkError } from '../imap/errors';
import { forgetRowsChecked } from '../imap/rowCheck';
import { MAX_PREFETCH_BYTES, type PrefetchResult } from './prefetch';
import { rowToHeader, type AttachmentRow, type MessageRow } from '../db/repos/messageRepo';
import { attachmentDir, usingFiles } from './attachmentFiles';
import { ftsText, hasRemoteImages, makeSnippet, safeFileName } from './bodyUtils';
import { authClearlyFailed, authServerTrusted, evaluateAuth, readListHeaders, type ListHeaders } from '../../shared/listUnsubscribe';
import { headerPart } from './unsubscribeService';
import { fallbackText, htmlToLines } from './fallbackBody';
import { MailReader, ParseFailure, WORKER_MIN_BYTES } from './mailReader';
import type { ParsedAttachment, ParsedSource } from './parseSource';
import { displayFileName } from '../../shared/fileName';
import { markFromInternet } from '../../shared/zoneMark';

export const MAX_DISPLAY_BYTES = 25 * 1024 * 1024;
const deflate = promisify(deflateCb);
const inflate = promisify(inflateCb);
const MAX_CID_BYTES = 2 * 1024 * 1024;

/** Attachment files on disk carry the Windows "from the internet" mark, also when an old cached file is used again. */
const markCached = (path: string) => markFromInternet(path, (p, text) => writeFile(p, text), process.platform === 'win32');

/** Does this file have exactly these bytes? */
async function isSameFile(path: string, content: Uint8Array): Promise<boolean> {
  try {
    return (await stat(path)).size === content.byteLength && (await readFile(path)).equals(content);
  } catch {
    return false;
  }
}

/**
 * The part that a row stands for. Its place alone is not enough: when the parts are others now, that would be another file.
 * (A new version of the parser may write a name or count a size in another way, so one of the two is enough at its place.)
 */
function partOf(parts: ParsedAttachment[], row: AttachmentRow): ParsedAttachment | undefined {
  const sameName = (p: ParsedAttachment) => p.filename === row.filename;
  const sameSize = (p: ParsedAttachment) => row.size === null || p.size === row.size;
  const there = parts[Number(row.part_id)];
  if (there && sameName(there) && sameSize(there)) return there;
  const moved = parts.filter((p) => p.filename !== null && sameName(p) && p.size === row.size);
  if (moved.length === 1) return moved[0];
  return there && ((there.filename !== null && sameName(there)) || there.size === row.size) ? there : undefined;
}

/** A body download that is running (opened by the user, or by the background download). */
interface Fetching {
  promise: Promise<MessageBody>;
  /** Started by the background download (lane 'background'). */
  prefetch: boolean;
  /** Asked for by the app itself: saved without an "opened" time. */
  auto: boolean;
  /** The connection job has begun. A prefetch that has not begun yet is replaced by a user open. */
  started: boolean;
  aborted: boolean;
  /** The user waits for it (not a background download that nobody opened yet). */
  wanted: boolean;
  /** The connection that is reading the message now, and what it had received before. */
  client?: ImapFlow | null;
  receivedBefore?: number;
  /** Bytes the cache holds for the saved body (for the cache size count). */
  savedBytes: number;
  /** Where the time went (for the log line about a slow open). */
  times: Partial<JobStart> & { /** Until the account was connected, or a move was over. */ beforeMs?: number; /** Silence: asked for on a second connection after this time. */ askedAgainMs?: number; openFolderMs?: number; fetchMs?: number; parseMs?: number; saveMs?: number };
}

type Reading = Pick<Fetching, 'started' | 'aborted' | 'times' | 'client' | 'receivedBefore'>;

/** An open that took longer than this gets a line in the log. */
const SLOW_OPEN_MS = 2000;

/** A mail whose text is here and whose files are not: the text is shown after this time, and the files when they come. */
const FILES_WAIT_MS = 1500;

/** What a server says when it refuses to serve us because we ask too much. */
const RATE_LIMIT_RE =
  /too many|rate.?limit|throttl|\blimit\b|exceeded|bandwidth|try again (later|in)|temporar|unavailable|\bbusy\b|overquota/i;

/** A file on its way to the preview. */
interface PreviewFetch extends Reading {
  accountId?: string;
  /** Bytes of the file and of the mail it is in. */
  expected: { file: number; message: number | null } | null;
}

const cancelled = () => new AppException('CANCELLED', 'Cancelled.');

export class MessageService {
  private inflight = new Map<MessageId, Fetching>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
    private readonly reader: MailReader = new MailReader(null, ctx.log),
  ) {}

  // ---------- lists ----------

  list(req: ListMessagesReq): ListMessagesRes {
    const { items, nextCursor, total, pinned } = this.ctx.messages.list(req);
    return {
      items,
      nextCursor,
      total,
      ...(pinned ? { pinned } : {}),
      canLoadOlderFromServer: nextCursor === null && this.canLoadOlder(req.scope),
    };
  }

  canLoadOlder(scope: ListScope): boolean {
    const base =
      'uidvalidity IS NOT NULL AND history_complete = 0 AND oldest_synced_uid IS NOT NULL AND selectable = 1';
    let sql: string;
    let arg: unknown[] = [];
    switch (scope.kind) {
      case 'folder':
        sql = `SELECT 1 FROM folder WHERE id = ? AND ${base}`;
        arg = [scope.folderId];
        break;
      case 'accountInbox':
        sql = `SELECT 1 FROM folder WHERE account_id = ? AND role = 'inbox' AND ${base}`;
        arg = [scope.accountId];
        break;
      case 'unifiedInbox':
      case 'unifiedUnread':
        sql = `SELECT 1 FROM folder WHERE role = 'inbox' AND account_id NOT IN (SELECT id FROM account WHERE in_unified = 0) AND ${base}`;
        break;
      default:
        return false;
    }
    return this.ctx.db.prepare(sql).get(...arg) !== undefined;
  }

  getHeaders(ids: MessageId[]): MessageHeader[] {
    return this.ctx.messages.headers(ids);
  }

  // ---------- bodies ----------

  private requireRow(id: MessageId): MessageRow {
    const row = this.ctx.messages.row(id);
    if (!row) throw new AppException('NOT_FOUND', 'This message is no longer available.');
    return row;
  }

  private buildBody(
    row: MessageRow,
    truncated = false,
    known?: { text: string | null; html: string | null; incomplete?: boolean } | null,
  ): MessageBody {
    const body = known ?? this.ctx.messages.getBody(row.id);
    const extra = this.ctx.messages.extraHeaders(row.id)!;
    const allowed = this.ctx.messages.senderImagesAllowed(row.from_addr);
    const { ar } = this.savedListHeaders(row.id);
    // "Always load from this sender" is for the real sender, not for someone who only uses the address.
    const heldBack = allowed && authClearlyFailed(ar, row.from_addr);
    const attachments = this.ctx.messages.attachments(row.id);
    return {
      id: row.id,
      header: rowToHeader(this.requireRow(row.id)),
      bcc: extra.bcc,
      replyTo: extra.replyTo,
      inReplyTo: extra.inReplyTo,
      references: extra.references,
      html: body?.html ?? null,
      text: body?.text ?? null,
      attachments: attachments.map((a) => (a.filename === null ? a : { ...a, filename: displayFileName(a.filename) || null })),
      hasRemoteImages: hasRemoteImages(body?.html ?? null),
      senderImagesAllowed: allowed && !heldBack,
      ...(heldBack ? { imagesHeldBack: true } : {}),
      senderAuth: evaluateAuth(ar, row.from_addr, authServerTrusted(ar, this.ctx.accounts.get(row.account_id))),
      truncated,
      ...(body?.incomplete ? { notice: 'incomplete' as const } : {}),
      ...(attachments.length === 0 && this.onlyText(row.id) ? { filesUnknown: true as const } : {}),
    };
  }

  /** A draft written here whose saved data is gone: only the mail on the server knows its files. */
  private onlyText(id: MessageId): boolean {
    return this.ctx.messages.filesUnknown(id) && !this.ctx.drafts?.hasSavedText(id);
  }

  private savedListHeaders(id: MessageId): ListHeaders {
    try {
      return JSON.parse(this.ctx.messages.listHeaders(id) ?? '{}') as ListHeaders;
    } catch {
      return {};
    }
  }

  /** A message downloaded by an old version has no saved headers: read them once from its saved source. */
  private async fillListHeaders(id: MessageId): Promise<void> {
    const src = await this.storedSource(id);
    if (src) this.ctx.messages.setListHeaders(id, JSON.stringify(readListHeaders(headerPart(src))));
  }

  /** `filesWaitMs`: how long to wait for the files of a mail whose text is here. The body says when it has none (`filesUnknown`). */
  get(id: MessageId, auto = false, filesWaitMs = this.ctx.filesWaitMs?.open ?? FILES_WAIT_MS): Promise<MessageBody> {
    const opened = () => {
      if (!auto) this.opened(id);
    };
    const row = this.requireRow(id);
    if (!auto) {
      this.countOpen(row);
      if (this.sessions.has(row.account_id)) this.sessions.get(row.account_id).keepForUser();
    }
    const cached = row.body_state === 'cached' ? this.ctx.messages.getBody(id) : null;
    const noFiles = cached !== null && (row.size ?? 0) <= MAX_DISPLAY_BYTES && this.onlyText(id);
    // Mail that could not be read completely gets another try, until it failed too often.
    if (cached && !noFiles && (!cached.incomplete || this.ctx.messages.isBodyBlocked(row))) {
      opened();
      if (this.ctx.messages.listHeaders(id) === null) {
        return this.fillListHeaders(id)
          .catch(() => undefined)
          .then(() => this.buildBody(this.requireRow(id), false, cached));
      }
      return Promise.resolve(this.buildBody(row, false, cached));
    }
    const loaded = this.download(id, row, auto, opened);
    if (!noFiles) return loaded;
    // It cannot be downloaded now, or that takes long: its text is here. The download goes on; store() tells the windows.
    return within(loaded.catch(() => undefined), filesWaitMs).then((body) => {
      if (body) return body;
      const now = this.requireRow(id);
      opened();
      return this.buildBody(now, false, this.ctx.messages.getBody(id) ?? cached);
    });
  }

  private download(id: MessageId, row: MessageRow, auto: boolean, opened: () => void): Promise<MessageBody> {
    const running = this.inflight.get(id);
    if (running) {
      if (!running.prefetch && !running.auto) return running.promise;
      if (running.started || running.auto) {
        // A download that does not count as an open is running: wait for it (one download), and
        // then count this one.
        running.wanted = true;
        return this.timed(row, running).then((b) => {
          opened();
          return b;
        });
      }
      // Only queued: the open goes first on the 'user' lane; the queued job does nothing.
      running.aborted = true;
    }
    return this.timed(row, this.startFetch(row, 'user', auto));
  }

  /** For "never opened" on the Senders page. Never a reason not to show the message either. */
  private countOpen(row: MessageRow): void {
    try {
      this.ctx.senders?.opened(row);
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not count that a message was opened');
    }
  }

  /** The user waits for this one. When it takes long, the log says where the time went. */
  private async timed(row: MessageRow, entry: Fetching): Promise<MessageBody> {
    const t0 = performance.now();
    const folder = this.ctx.folders.row(row.folder_id)?.role ?? 'other'; // (the name of the folder is private)
    let failed: string | undefined;
    try {
      return await entry.promise;
    } catch (e) {
      failed = mapNetworkError(e).code;
      throw e;
    } finally {
      const totalMs = Math.round(performance.now() - t0);
      if (totalMs > (this.ctx.slowOpenMs ?? SLOW_OPEN_MS)) {
        const { newConnection, ...ms } = entry.times;
        this.ctx.log.info(
          {
            accountId: row.account_id,
            folder,
            bytes: row.size,
            totalMs,
            ...Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(v)])),
            ...(newConnection === undefined ? {} : { newConnection }),
            ...(entry.prefetch ? { sharedWithBackground: true } : {}),
            ...(failed ? { failed } : {}),
          },
          'opening a message took long',
        );
      }
    }
  }

  /** "Last opened" for the cache cleanup. Never a reason not to show the message (full disk). */
  private opened(id: MessageId): void {
    try {
      this.ctx.messages.touchBody(id, this.ctx.now());
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not store when a message was opened');
    }
  }

  private startFetch(row: MessageRow, lane: Priority, auto = false): Fetching {
    const entry: Fetching = {
      promise: undefined as unknown as Promise<MessageBody>,
      prefetch: lane === 'background',
      auto,
      started: false,
      aborted: false,
      wanted: lane === 'user',
      savedBytes: 0,
      times: {},
    };
    entry.promise = this.fetchAndCache(row, entry, lane).finally(() => {
      if (this.inflight.get(row.id) === entry) this.inflight.delete(row.id);
    });
    this.inflight.set(row.id, entry);
    return entry;
  }

  /**
   * Download one body in the background (DESIGN-SPEC "prefetch"). Same path as opening the message,
   * on the 'background' lane, saved without an "opened" time. Never throws: the answer tells the
   * loop what to do next.
   */
  async prefetch(id: MessageId): Promise<PrefetchResult> {
    const row = this.ctx.messages.row(id);
    if (
      !row ||
      row.body_state === 'cached' ||
      row.uid <= 0 ||
      row.flag_deleted === 1 ||
      row.size === null ||
      row.size > MAX_PREFETCH_BYTES ||
      this.ctx.messages.isBodyBlocked(row) ||
      this.inflight.has(id)
    ) {
      return { kind: 'skip' };
    }
    const entry = this.startFetch(row, 'background');
    try {
      await entry.promise;
      return { kind: 'ok', bytes: entry.savedBytes };
    } catch (e) {
      if (entry.aborted) return { kind: 'skip' };
      if (isDiskFull(e)) return { kind: 'diskFull' };
      const err = mapNetworkError(e);
      if (err.code === 'NOT_FOUND') return { kind: 'gone' };
      if (
        err.code === 'HOST_UNREACHABLE' ||
        err.code === 'TIMEOUT' ||
        err.code === 'TLS_ERROR' ||
        err.code === 'AUTH_FAILED' ||
        err.code === 'OAUTH_REAUTH_REQUIRED'
      ) {
        return { kind: 'offline' };
      }
      if (RATE_LIMIT_RE.test(`${err.message} ${err.details ?? ''}`)) return { kind: 'rateLimited' };
      this.ctx.log.debug({ code: err.code }, 'background download of one message failed');
      return { kind: 'error' };
    }
  }

  /**
   * Where the server has this message right now. `uid` null: it has to be looked for. `else`: another folder it
   * may be in (its move was sent, but the answer did not come).
   */
  private async sourceLocation(row: MessageRow): Promise<{ path: string; uid: number | null; uv: number | null; else?: string }> {
    const pending = this.ctx.pendingOps;
    let cur: MessageRow = row;
    if (cur.uid <= 0) {
      // The message was moved on this PC and the server has not done the move yet (or is doing it
      // right now). Until then it is still in the folder it came from.
      let mv = pending?.findMove?.(cur.account_id, cur.id);
      if (mv?.inFlight) {
        await pending!.barrier(cur.account_id).catch(() => undefined);
        cur = this.requireRow(cur.id);
        mv = cur.uid <= 0 ? pending?.findMove?.(cur.account_id, cur.id) : undefined;
      }
      if (cur.uid <= 0) {
        if (mv?.path) {
          return { path: mv.path, uid: mv.uid, uv: mv.uv, ...(!mv.sure && mv.destPath ? { else: mv.destPath } : {}) };
        }
        const own = this.ctx.folders.row(cur.folder_id);
        if (mv || !own || this.ctx.drafts?.isLocalDraft(cur.id)) {
          throw new AppException('NOT_FOUND', 'This message is being moved. Try again in a moment.', { retryable: true });
        }
        // It has no UID because the server did not tell its place (rowCheck.ts, or a move without an answer about it).
        return { path: pending?.serverPath?.(own) ?? own.path, uid: null, uv: null };
      }
    }
    const folder = this.ctx.folders.row(cur.folder_id);
    if (!folder) throw new AppException('NOT_FOUND', 'Folder not found.');
    return {
      path: pending?.serverPath?.(folder) ?? folder.path,
      uid: cur.uid,
      uv: this.ctx.folders.syncState(folder.id)?.uidvalidity ?? null,
    };
  }

  /**
   * The source for an open. When the server sends nothing for a while, the connection may be dead: the message is
   * read over another one too, and the first that brings it wins. The silent one is not closed before that,
   * because it may only be slow, and the server may refuse a new login. (Only the read is done twice, once.)
   */
  private async fetchWatched(row: MessageRow, lane: Priority, ctl: Fetching): Promise<Buffer> {
    const session = this.sessions.get(row.account_id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const t0 = performance.now();
    const again = { started: false, aborted: false, times: {} };
    const first = this.fetchSource(row, lane, ctl).finally(() => (ctl.client = null));
    const silent = new Promise<ImapFlow>((res) => {
      let seen: { client: ImapFlow; bytes: number; at: number } | null = null;
      const look = () => {
        const { client } = ctl;
        const now = performance.now();
        const bytes = client ? client.stats().received : 0;
        if (!client) seen = null;
        else if (!seen || seen.client !== client || seen.bytes !== bytes) seen = { client, bytes, at: now };
        else if (ctl.wanted && now - seen.at >= session.openSilenceMs) return res(client);
        timer = setTimeout(look, session.openSilenceMs / 10);
      };
      look();
    });
    try {
      const got = await Promise.race([first, silent]);
      if (Buffer.isBuffer(got)) return got;
      const before = got.stats().received;
      ctl.times.askedAgainMs = performance.now() - t0;
      session.doubtResting();
      const second = this.fetchSource(row, 'user', again);
      const winner = await Promise.any([first, second.then((s) => ({ s }))]).catch(() => null);
      if (winner === null) return await first; // both failed
      if (Buffer.isBuffer(winner)) return winner;
      if (got.stats().received === before) session.giveUp(got);
      return winner.s;
    } finally {
      clearTimeout(timer);
      again.aborted = true; // when it still waits for its turn: it does nothing then
    }
  }

  private async fetchSource(
    row: MessageRow,
    lane: Priority = 'user',
    ctl?: Reading,
  ): Promise<Buffer> {
    const asked = performance.now();
    const pending = this.ctx.pendingOps;
    const loc = await this.sourceLocation(row);
    const session = this.sessions.get(row.account_id);
    const source = await session.run(lane, async (c) => {
      if (ctl?.aborted) return null; // (not an error here: the pool would close a good connection)
      const times: Fetching['times'] = ctl?.times ?? {};
      if (ctl) {
        ctl.started = true;
        ctl.client = c;
        ctl.receivedBefore = c.stats().received;
      }
      const start = jobStartOf(c);
      Object.assign(times, start);
      if (start) times.beforeMs = Math.max(0, performance.now() - asked - start.queueMs - start.connectMs);
      clearCommandFailure(c);
      let uid: number | null = null;
      let refused = false;
      /** The number of this mail in the open folder. */
      const find = async (): Promise<number | null> => {
        const mail = mailId(row);
        const { hits, unsure } = await findMails(c, [mail]);
        const hit = hits.get(mail);
        refused ||= unsure.size > 0;
        return hit && !hit.other ? hit.uid : null;
      };
      let byNumber = false;
      let at = performance.now();
      for (const path of [loc.path, ...(loc.else ? [loc.else] : [])]) {
        at = performance.now();
        const mb = await openBox(c, path, true);
        times.openFolderMs = (times.openFolderMs ?? 0) + performance.now() - at;
        at = performance.now();
        if (!mb) continue;
        // (Without a UIDVALIDITY the number may be another mail's by now.)
        const same = path === loc.path && loc.uid !== null && Number(mb.uidValidity) === loc.uv;
        if (path === loc.path && loc.uv !== null && !same) forgetRowsChecked(this.ctx, row.folder_id);
        // The next sync of a folder that was rebuilt on the server rebuilds its rows: nothing to do now.
        if (!same && loc.uv !== null && lane === 'background') throw new AppException('NOT_FOUND', 'The folder changed on the server.');
        byNumber = same;
        if (same && !loc.else) uid = loc.uid;
        else if (same) uid = (await c.search({ uid: String(loc.uid) }, { uid: true }) || [])[0] ?? null;
        else uid = await find();
        if (uid !== null) break;
      }
      const sourceOf = async (number: number | null) => {
        if (number === null && refused) {
          throw new AppException('SERVER_REJECTED', 'The mail server does not give out this message now. Try again later.', { retryable: true });
        }
        if (number === null) throw new AppException('NOT_FOUND', 'This message is no longer on the server.');
        return c.fetchOne(String(number), { source: true }, { uid: true });
      };
      let m = await sourceOf(uid);
      if (byNumber && m && m.source && isOtherSource(row, m.source)) {
        // The number is the one of another mail? The server says what it is. (It can write the Message-ID in another way
        // than the mail itself: then this is the right one.)
        const { other } = await lookAt(c, [{ ...mailId(row), uid: uid! }]);
        if (other.size > 0) {
          const folder = this.ctx.folders.rowsForAccount(row.account_id).find((f) => (pending?.serverPath?.(f) ?? f.path) === loc.path);
          if (folder) session.repairFolder(folder.id, [uid!]);
          m = await sourceOf(await find());
        }
      }
      times.fetchMs = performance.now() - at;
      if (!m || !m.source) {
        // imapflow answers a refused FETCH with "nothing". Tell a busy server from a missing message.
        const refusal = takeCommandFailure(c);
        const said = `${refusal?.code ?? ''} ${refusal?.text ?? ''}`.trim();
        if (refusal && RATE_LIMIT_RE.test(said)) {
          throw new AppException('SERVER_REJECTED', 'The mail server is busy. Try again in a moment.', {
            details: said,
            retryable: true,
          });
        }
        throw new AppException('NOT_FOUND', 'This message is no longer on the server.');
      }
      return m.source;
    });
    if (!source) throw new AppException('NOT_FOUND', 'Skipped: the message is being opened.');
    return source;
  }

  private async fetchAndCache(row: MessageRow, ctl: Fetching, lane: Priority): Promise<MessageBody> {
    if (row.size !== null && row.size > MAX_DISPLAY_BYTES) {
      return { ...this.buildBody(row, true), html: null, text: null };
    }
    if ((row.size ?? 0) >= WORKER_MIN_BYTES) this.reader.warm();
    // A message that could only be read partly has its source stored: no new download for a new try.
    const source =
      (row.body_state === 'cached' ? await this.storedSource(row.id) : null) ?? (await this.fetchWatched(row, lane, ctl));
    // Deleted or moved away while the download ran: drop it (and write no files for it).
    if (!this.ctx.messages.row(row.id)) {
      throw new AppException('NOT_FOUND', 'This message is no longer available.');
    }
    let at = performance.now();
    const parsed = await this.parseCounted(row, source, ctl.prefetch);
    ctl.times.parseMs = performance.now() - at;
    at = performance.now();
    try {
      const body = await usingFiles(attachmentDir(this.ctx, row.account_id, row.id), () => this.store(row, ctl, source, parsed));
      ctl.times.saveMs = performance.now() - at;
      return body;
    } catch (e) {
      // Not the fault of the message (deleted meanwhile, disk full ...): this try does not count.
      if (parsed) this.setTries(row.id, row.body_tries);
      throw e;
    }
  }

  /** Writes the counter of unfinished tries. A full disk must not stop the message from being shown. */
  private setTries(id: MessageId, tries: number): void {
    try {
      this.ctx.messages.setBodyTries(id, tries);
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not store the try counter of a message');
    }
  }

  /**
   * Parse a message. The try is written to the database BEFORE, so a crash or a hang counts as a failed
   * one; store() clears it. Null = it could not be read (or failed too often before): show a simple
   * text version.
   */
  private async parseCounted(row: MessageRow, source: Buffer, background: boolean): Promise<ParsedSource | null> {
    if (this.ctx.messages.isBodyBlocked(row)) return null;
    this.setTries(row.id, row.body_tries + 1);
    try {
      return await this.reader.read(source, { background });
    } catch (e) {
      if (e instanceof ParseFailure && e.reason !== 'stopped') {
        this.ctx.log.warn(
          { messageId: row.id, reason: e.reason, err: e.message, bytes: source.length, tries: row.body_tries + 1 },
          'a message could not be read; showing its text',
        );
        return null;
      }
      this.setTries(row.id, row.body_tries);
      throw e instanceof ParseFailure
        ? new AppException('INTERNAL', 'The mail engine is closing. Try again.', { retryable: true })
        : e;
    }
  }

  private async store(row: MessageRow, ctl: Fetching, source: Buffer, parsed: ParsedSource | null): Promise<MessageBody> {
    const incomplete = !parsed || parsed.tooDeep;
    const html = parsed && !parsed.tooDeep ? parsed.html : null;
    const text = !parsed
      ? fallbackText(source)
      : parsed.tooDeep && !parsed.text?.trim()
        ? htmlToLines(parsed.html ?? '')
        : parsed.text;

    const attDir = attachmentDir(this.ctx, row.account_id, row.id);
    const atts: {
      partId: string;
      filename: string | null;
      contentType: string;
      size: number;
      contentId: string | null;
      inline: boolean;
      cachedPath: string | null;
    }[] = [];
    let diskFull = false;
    let index = 0;
    // Stored again: a file that is here already stays.
    const before = new Map(this.ctx.messages.attachmentRows(row.id).map((r) => [r.part_id, r]));
    for (const a of parsed?.attachments ?? []) {
      const cid = a.cid;
      const inline = !!cid && !!html && html.includes(`cid:${cid}`);
      let cachedPath: string | null = null;
      if (inline && a.size <= MAX_CID_BYTES && !diskFull) {
        cachedPath = join(attDir, `${index}_${safeFileName(a.filename, 'inline')}`);
        try {
          await mkdir(attDir, { recursive: true });
          await writeFile(cachedPath, a.content);
          await markCached(cachedPath);
        } catch (e) {
          if (!isDiskFull(e)) throw e;
          diskFull = true;
          await rm(cachedPath, { force: true }).catch(() => undefined);
          cachedPath = null;
        }
      } else {
        const was = before.get(String(index));
        if (was?.filename === a.filename && was.cached_path && dirname(was.cached_path) === attDir && (await isSameFile(was.cached_path, a.content))) {
          cachedPath = was.cached_path;
        }
      }
      atts.push({
        partId: String(index),
        filename: a.filename,
        contentType: a.contentType || 'application/octet-stream',
        size: a.size,
        contentId: cid,
        inline,
        cachedPath,
      });
      index++;
    }
    const body = {
      rawZ: await deflate(source).catch(() => null),
      text,
      html,
      snippet: makeSnippet(text, html),
      attachments: atts,
      ftsBodyText: ftsText(text, html),
      incomplete,
    };
    try {
      const saved = this.ctx.messages.saveBody(row.id, body, this.ctx.now(), { prefetched: ctl.prefetch || ctl.auto });
      ctl.savedBytes = saved + atts.reduce((n, a) => n + (a.cachedPath ? a.size : 0), 0);
      // Too deep to show: that will not change with the next try of this version.
      if (parsed?.tooDeep) this.setTries(row.id, MAX_BODY_TRIES);
    } catch (e) {
      if (!isDiskFull(e) || ctl.prefetch) throw e;
      // The disk is full: show what was downloaded anyway. Without a row there is nothing to open later.
      this.ctx.log.warn('the disk is full; a message is shown without saving it');
      if (parsed) this.setTries(row.id, row.body_tries);
      return {
        ...this.buildBody(this.requireRow(row.id), false, { text, html }),
        attachments: [],
        notice: 'diskFull',
      };
    }
    // Unsubscribe headers (DESIGN-SPEC 3.13.1): read once, here, while the source is in memory.
    try {
      this.ctx.messages.setListHeaders(row.id, JSON.stringify(readListHeaders(headerPart(source))));
    } catch {
      /* never hold back the message */
    }
    this.ctx.hub.changed({ folderIds: [row.folder_id], updated: [row.id] });
    const out = this.buildBody(this.requireRow(row.id));
    return diskFull ? { ...out, notice: 'diskFull' } : out;
  }

  /** Stop the reader threads (the engine closes). */
  close(): void {
    this.reader.close();
  }

  async rawSource(id: MessageId): Promise<{ source: string }> {
    const row = this.requireRow(id);
    const src = (await this.storedSource(row.id)) ?? (await this.fetchSource(row));
    return { source: src.toString('utf8') };
  }

  /** The files in the mail itself, also when its row has only the text of a draft. Nothing is stored. */
  async filesInMail(id: MessageId): Promise<ParsedAttachment[]> {
    const parsed = await this.reader.read((await this.storedSource(id)) ?? (await this.fetchSource(this.requireRow(id))));
    if (parsed.tooDeep) throw new AppException('INTERNAL', 'This message could not be read completely.');
    return parsed.attachments;
  }

  /** The raw source kept with the cached body (exact bytes), or null when none is stored. */
  private async storedSource(id: MessageId): Promise<Buffer | null> {
    const z = this.ctx.messages.getRawZ(id);
    if (!z) return null;
    try {
      return await inflate(z);
    } catch {
      return null;
    }
  }

  /**
   * The raw message for "Save as .eml": the exact bytes (no text conversion). A message that was
   * opened before has its source stored on this PC and works offline. Otherwise it comes from the
   * server and needs a connection.
   */
  async sourceBytes(id: MessageId): Promise<{ data: Uint8Array; subject: string }> {
    const row = this.requireRow(id);
    const stored = await this.storedSource(row.id);
    if (stored) return { data: new Uint8Array(stored), subject: row.subject };
    if (!this.sessions.has(row.account_id) || !this.sessions.get(row.account_id).isReady()) {
      throw new AppException(
        'HOST_UNREACHABLE',
        'You are offline. Connect to the internet to save this message.',
        { retryable: true },
      );
    }
    const src = await this.fetchSource(row);
    return { data: new Uint8Array(src), subject: row.subject };
  }

  // ---------- attachments ----------

  /** The file of an attachment, downloaded if needed. `use` can read it before anything may delete it. */
  async withAttachment<T>(attachmentId: number, use: (a: PreparedAttachment) => Promise<T>, ctl?: PreviewFetch): Promise<T> {
    const att = this.ctx.messages.attachmentRow(attachmentId);
    if (!att) throw new AppException('NOT_FOUND', 'Attachment not found.');
    const row = this.requireRow(att.message_pk);
    // It counts as just opened: the space for downloads is made with older ones first.
    this.opened(row.id);
    return usingFiles(attachmentDir(this.ctx, row.account_id, row.id), async () => use(await this.fileOf(att, row, ctl)));
  }

  private held = new Map<string, () => void>();

  /** `hold`: keep the file until `releaseAttachment(hold)` (a window is asking the user what to do with it). */
  prepareAttachment(attachmentId: number, hold?: string, ctl?: PreviewFetch): Promise<PreparedAttachment> {
    if (hold === undefined) return this.withAttachment(attachmentId, (a) => Promise.resolve(a));
    return new Promise((resolve, reject) => {
      this.withAttachment(attachmentId, (a) => {
        if (ctl?.aborted) throw cancelled(); // nobody waits any more: nothing is kept
        const released = new Promise<void>((r) => this.held.set(hold, r));
        resolve(a);
        return released;
      }, ctl).catch(reject);
    });
  }

  // ---------- attachments shown inside Letterdock (DESIGN-SPEC 3.17) ----------

  private previews = new Map<string, PreviewFetch>();

  /** The files of the same message, in the order of the window. With `messageId` the number of the file does not count. */
  previewList(attachmentId: number, messageId = this.ctx.messages.attachmentRow(attachmentId)?.message_pk): PreviewList {
    const row = messageId === undefined ? null : this.ctx.messages.row(messageId);
    if (!row) throw new AppException('NOT_FOUND', 'Attachment not found.');
    const files = this.ctx.messages.attachments(row.id).filter((a) => !a.inline);
    return { messageId: row.id, accountId: row.account_id, folderId: row.folder_id, files: files.map((a) => ({ id: a.id, filename: a.filename, size: a.size })) };
  }

  /** Like `prepareAttachment` with a hold, but `previewProgress` tells how far it is and `cancelPreview` ends it. */
  async preparePreview(attachmentId: number, hold: string): Promise<PreparedAttachment> {
    const ctl: PreviewFetch = { started: false, aborted: false, times: {}, client: null, expected: null };
    this.previews.set(hold, ctl);
    try {
      return await this.prepareAttachment(attachmentId, hold, ctl);
    } catch (e) {
      throw ctl.aborted ? cancelled() : e;
    } finally {
      this.previews.delete(hold);
    }
  }

  /** Null: nothing is downloaded (not yet, or the message is on this PC). The numbers are those of the file, not of the mail. */
  previewProgress(hold: string): PreviewProgress | null {
    const ctl = this.previews.get(hold);
    if (!ctl?.client || !ctl.expected) return null;
    const got = Math.max(0, ctl.client.stats().received - (ctl.receivedBefore ?? 0));
    const { file, message } = ctl.expected;
    return message ? { received: Math.round(file * Math.min(1, got / message)), total: file } : { received: got, total: null };
  }

  /** The user does not want it any more. What was downloaded is thrown away; a file that is held is let go. */
  cancelPreview(hold: string): void {
    const ctl = this.previews.get(hold);
    if (ctl) {
      ctl.aborted = true;
      // A download that has begun can only be ended with its connection.
      if (ctl.client && ctl.accountId && this.sessions.has(ctl.accountId)) this.sessions.get(ctl.accountId).drop(ctl.client);
    }
    this.releaseAttachment(hold);
  }

  releaseAttachment(hold: string): void {
    this.held.get(hold)?.();
    this.held.delete(hold);
  }

  private async fileOf(
    att: AttachmentRow,
    row: MessageRow,
    ctl?: PreviewFetch,
  ): Promise<PreparedAttachment> {
    const filename = safeFileName(att.filename, `attachment-${att.id}`);
    const dir = attachmentDir(this.ctx, row.account_id, row.id);
    // Older versions could write the file of another mail here. Every mail has its own folder, so that shows.
    if (att.cached_path && dirname(att.cached_path) === dir) {
      try {
        const st = await stat(att.cached_path);
        await markCached(att.cached_path);
        return {
          path: att.cached_path,
          filename,
          size: st.size,
          contentType: att.content_type ?? 'application/octet-stream',
        };
      } catch {
        /* cache file vanished: fetch again */
      }
    }
    if (ctl) {
      ctl.accountId = row.account_id;
      ctl.expected = { file: att.size ?? 0, message: att.size ? row.size : null };
    }
    // A mail that was opened is on this PC with its files: nothing to download, and it works offline.
    const source = (await this.storedSource(row.id)) ?? (await this.fetchSource(row, 'user', ctl).finally(() => ctl && (ctl.client = null)));
    if (ctl?.aborted) throw cancelled();
    const parsed = await this.reader.read(source).catch((e: Error) => {
      throw new AppException('INTERNAL', 'This attachment could not be read. Save the message as a file instead.', {
        details: e.message,
      });
    });
    const found = partOf(parsed.attachments, att);
    if (!found) throw new AppException('NOT_FOUND', 'The attachment is no longer in the message.');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${att.part_id}_${filename}`);
    try {
      await writeFile(path, found.content);
    } catch (e) {
      await rm(path, { force: true }).catch(() => undefined); // (half a file, when the disk is full)
      throw e;
    }
    await markCached(path);
    this.ctx.messages.setAttachmentPath(att, path);
    return {
      path,
      filename,
      size: found.size,
      contentType: att.content_type ?? found.contentType ?? 'application/octet-stream',
    };
  }

  async cidData(
    messageId: MessageId,
    contentId: string,
  ): Promise<{ contentType: string; data: Uint8Array } | null> {
    const att = this.ctx.messages.attachmentByContentId(messageId, contentId);
    if (!att) return null;
    return this.withAttachment(att.id, async (prepared) => {
      if (prepared.size > MAX_CID_BYTES) return null;
      return { contentType: prepared.contentType, data: new Uint8Array(await readFile(prepared.path)) };
    });
  }

  // ---------- images, older mail ----------

  allowSenderImages(address: string, allow: boolean): void {
    if (!address.includes('@')) throw new AppException('INVALID_INPUT', 'Enter an email address.');
    this.ctx.messages.setSenderImagesAllowed(address, allow);
  }

  /** `sync.loadOlder` for one folder, or for every folder behind a list scope. */
  async loadOlder(req: LoadOlderReq): Promise<LoadOlderRes> {
    if (req.folderId !== undefined) return this.loadOlderFolder(req.folderId);
    const folderIds = this.foldersForScope(req.scope!).filter((id) => {
      const st = this.ctx.folders.syncState(id);
      return st && st.uidvalidity !== null && !st.historyComplete;
    });
    let fetched = 0;
    let allDone = true;
    const results = await Promise.allSettled(folderIds.map((id) => this.loadOlderFolder(id)));
    for (const r of results) {
      if (r.status === 'fulfilled') {
        fetched += r.value.fetched;
        if (!r.value.reachedStart) allDone = false;
      } else {
        allDone = false;
      }
    }
    return { fetched, reachedStart: allDone };
  }

  private async loadOlderFolder(folderId: FolderId): Promise<LoadOlderRes> {
    const row = this.ctx.folders.row(folderId);
    if (!row) throw new AppException('NOT_FOUND', 'Folder not found.');
    return this.sessions.get(row.account_id).loadOlderFor(folderId);
  }

  /** Folders that feed a list scope (unified views = every account's inbox). */
  foldersForScope(scope: ListScope): FolderId[] {
    switch (scope.kind) {
      case 'folder':
        return [scope.folderId];
      case 'accountInbox': {
        const r = this.ctx.folders.rowByRole(scope.accountId, 'inbox');
        return r ? [r.id] : [];
      }
      case 'unifiedInbox':
      case 'unifiedUnread':
        return this.ctx.accounts
          .list()
          .filter((a) => a.inUnified)
          .map((a) => this.ctx.folders.rowByRole(a.id, 'inbox')?.id)
          .filter((id): id is number => id !== undefined);
      default:
        return [];
    }
  }
}
