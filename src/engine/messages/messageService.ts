import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deflate as deflateCb, inflate as inflateCb } from 'node:zlib';
import { simpleParser, type Attachment } from 'mailparser';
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
import type { PreparedAttachment } from '../../shared/internal';
import { AppException } from '../../shared/errors';
import type { EngineContext } from '../context';
import type { SessionManager } from '../imap/sessionManager';
import { clearCommandFailure, takeCommandFailure, type Priority } from '../imap/connectionPool';
import { mapNetworkError } from '../imap/errors';
import { MAX_PREFETCH_BYTES, type PrefetchResult } from './prefetch';
import { rowToHeader, type MessageRow } from '../db/repos/messageRepo';
import { ftsText, hasRemoteImages, makeSnippet, safeFileName } from './bodyUtils';
import { authClearlyFailed, authServerTrusted, evaluateAuth, readListHeaders, type ListHeaders } from '../../shared/listUnsubscribe';
import { headerPart } from './unsubscribeService';
import { displayFileName } from '../../shared/fileName';
import { markFromInternet } from '../../shared/zoneMark';

export const MAX_DISPLAY_BYTES = 25 * 1024 * 1024;
const deflate = promisify(deflateCb);
const inflate = promisify(inflateCb);
const MAX_CID_BYTES = 2 * 1024 * 1024;

/** Attachment files on disk carry the Windows "from the internet" mark, also when an old cached file is used again. */
const markCached = (path: string) => markFromInternet(path, (p, text) => writeFile(p, text), process.platform === 'win32');

// Keep `cid:` image references in the HTML (served via attachments.cidData) instead of letting
// mailparser inline every image as a data: URI.
const PARSER_OPTIONS = { skipImageLinks: true };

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
  /** Bytes the cache holds for the saved body (for the cache size count). */
  savedBytes: number;
}

/** What a server says when it refuses to serve us because we ask too much. */
const RATE_LIMIT_RE =
  /too many|rate.?limit|throttl|\blimit\b|exceeded|bandwidth|try again (later|in)|temporar|unavailable|\bbusy\b|overquota/i;

export class MessageService {
  private inflight = new Map<MessageId, Fetching>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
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
      'uidvalidity IS NOT NULL AND history_complete = 0 AND oldest_synced_uid > 1 AND selectable = 1';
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
    known?: { text: string | null; html: string | null } | null,
  ): MessageBody {
    const body = known ?? this.ctx.messages.getBody(row.id);
    const extra = this.ctx.messages.extraHeaders(row.id)!;
    const allowed = this.ctx.messages.senderImagesAllowed(row.from_addr);
    const { ar } = this.savedListHeaders(row.id);
    // "Always load from this sender" is for the real sender, not for someone who only uses the address.
    const heldBack = allowed && authClearlyFailed(ar, row.from_addr);
    return {
      id: row.id,
      header: rowToHeader(this.requireRow(row.id)),
      bcc: extra.bcc,
      replyTo: extra.replyTo,
      inReplyTo: extra.inReplyTo,
      references: extra.references,
      html: body?.html ?? null,
      text: body?.text ?? null,
      attachments: this.ctx.messages
        .attachments(row.id)
        .map((a) => (a.filename === null ? a : { ...a, filename: displayFileName(a.filename) || null })),
      hasRemoteImages: hasRemoteImages(body?.html ?? null),
      senderImagesAllowed: allowed && !heldBack,
      ...(heldBack ? { imagesHeldBack: true } : {}),
      senderAuth: evaluateAuth(ar, row.from_addr, authServerTrusted(ar, this.ctx.accounts.get(row.account_id))),
      truncated,
    };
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

  get(id: MessageId, auto = false): Promise<MessageBody> {
    const opened = () => {
      if (!auto) this.ctx.messages.touchBody(id, this.ctx.now()); // "last opened" for the cache cleanup
    };
    const row = this.requireRow(id);
    if (!auto) this.ctx.senders?.opened(row);
    const cached = row.body_state === 'cached' ? this.ctx.messages.getBody(id) : null;
    if (cached) {
      opened();
      if (this.ctx.messages.listHeaders(id) === null) {
        return this.fillListHeaders(id)
          .catch(() => undefined)
          .then(() => this.buildBody(this.requireRow(id), false, cached));
      }
      return Promise.resolve(this.buildBody(row, false, cached));
    }
    const running = this.inflight.get(id);
    if (running) {
      if (!running.prefetch && !running.auto) return running.promise;
      if (running.started || running.auto) {
        // A download that does not count as an open is running: wait for it (one download), and
        // then count this one.
        return running.promise.then((b) => {
          opened();
          return b;
        });
      }
      // Only queued: the open goes first on the 'user' lane; the queued job does nothing.
      running.aborted = true;
    }
    return this.startFetch(row, 'user', auto).promise;
  }

  private startFetch(row: MessageRow, lane: Priority, auto = false): Fetching {
    const entry: Fetching = {
      promise: undefined as unknown as Promise<MessageBody>,
      prefetch: lane === 'background',
      auto,
      started: false,
      aborted: false,
      savedBytes: 0,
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

  /** Where the server has this message right now: the folder path, uid and Message-ID to look for. */
  private async sourceLocation(
    row: MessageRow,
  ): Promise<{ path: string; uid: number; uv: number | null; mid: string | null }> {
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
        const src = mv ? this.ctx.folders.row(mv.srcFolderId) : null;
        if (!mv || !src) {
          throw new AppException(
            'NOT_FOUND',
            'This message is being moved. Try again in a moment.',
            {
              retryable: true,
            },
          );
        }
        return {
          path: pending?.serverPath?.(src) ?? src.path,
          uid: mv.origUid,
          uv: mv.srcUv,
          mid: mv.mid,
        };
      }
    }
    const folder = this.ctx.folders.row(cur.folder_id);
    if (!folder) throw new AppException('NOT_FOUND', 'Folder not found.');
    return {
      path: pending?.serverPath?.(folder) ?? folder.path,
      uid: cur.uid,
      uv: null,
      mid: null,
    };
  }

  private async fetchSource(
    row: MessageRow,
    lane: Priority = 'user',
    ctl?: Pick<Fetching, 'started' | 'aborted'>,
  ): Promise<Buffer> {
    const loc = await this.sourceLocation(row);
    const session = this.sessions.get(row.account_id);
    return session.run(lane, async (c) => {
      if (ctl?.aborted) throw new AppException('NOT_FOUND', 'Skipped: the message is being opened.');
      if (ctl) ctl.started = true;
      clearCommandFailure(c);
      const mb = await c.mailboxOpen(loc.path, { readOnly: true });
      if (lane === 'background' && loc.uv === null) {
        // The folder was rebuilt on the server since the last sync: the stored uid may now belong to
        // another message. Do not download it; the next sync of the folder rebuilds the rows.
        const known = this.ctx.folders.syncState(row.folder_id)?.uidvalidity ?? null;
        if (known !== null && Number(mb.uidValidity) !== known) {
          throw new AppException('NOT_FOUND', 'The folder changed on the server.');
        }
      }
      let uid = loc.uid;
      if (loc.uv !== null && Number(mb.uidValidity) !== loc.uv) {
        // The folder was rebuilt on the server: find the message again by its Message-ID.
        const found = loc.mid
          ? await c.search({ header: { 'message-id': loc.mid } }, { uid: true })
          : [];
        const list = found || [];
        if (list.length === 0) {
          throw new AppException('NOT_FOUND', 'This message is no longer on the server.');
        }
        uid = list[list.length - 1]!;
      }
      const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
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
  }

  private async fetchAndCache(row: MessageRow, ctl: Fetching, lane: Priority): Promise<MessageBody> {
    if (row.size !== null && row.size > MAX_DISPLAY_BYTES) {
      return { ...this.buildBody(row, true), html: null, text: null };
    }
    const source = await this.fetchSource(row, lane, ctl);
    // Deleted or moved away while the download ran: drop it (and write no files for it).
    if (!this.ctx.messages.row(row.id)) {
      throw new AppException('NOT_FOUND', 'This message is no longer available.');
    }
    const parsed = await simpleParser(source, PARSER_OPTIONS);
    if (ctl.prefetch && row.message_id && parsed.messageId) {
      // Safety net for the background download: if the folder was rebuilt between the check and the
      // fetch, the uid can point at another message. Never store that body under this row.
      const bare = (s: string) => s.trim().replace(/^<|>$/g, '').toLowerCase();
      if (bare(row.message_id) !== bare(parsed.messageId)) {
        throw new AppException('NOT_FOUND', 'The folder changed on the server.');
      }
    }
    const html = typeof parsed.html === 'string' ? parsed.html : null;
    const text = parsed.text ?? null;

    const attDir = join(this.ctx.dataDir, 'attachments', row.account_id, String(row.id));
    const atts: {
      partId: string;
      filename: string | null;
      contentType: string;
      size: number;
      contentId: string | null;
      inline: boolean;
      cachedPath: string | null;
    }[] = [];
    let index = 0;
    for (const a of parsed.attachments) {
      const cid = a.cid ?? null;
      const inline = !!cid && !!html && html.includes(`cid:${cid}`);
      let cachedPath: string | null = null;
      if (inline && a.size <= MAX_CID_BYTES) {
        cachedPath = join(attDir, `${index}_${safeFileName(a.filename, 'inline')}`);
        await mkdir(attDir, { recursive: true });
        await writeFile(cachedPath, a.content);
        await markCached(cachedPath);
      }
      atts.push({
        partId: String(index),
        filename: a.filename ?? null,
        contentType: a.contentType || 'application/octet-stream',
        size: a.size,
        contentId: cid,
        inline,
        cachedPath,
      });
      index++;
    }
    const saved = this.ctx.messages.saveBody(
      row.id,
      {
        rawZ: await deflate(source).catch(() => null),
        text,
        html,
        snippet: makeSnippet(text, html),
        attachments: atts,
        ftsBodyText: ftsText(text, html),
      },
      this.ctx.now(),
      { prefetched: ctl.prefetch || ctl.auto },
    );
    ctl.savedBytes = saved + atts.reduce((n, a) => n + (a.cachedPath ? a.size : 0), 0);
    // Unsubscribe headers (DESIGN-SPEC 3.13.1): read once, here, while the source is in memory.
    try {
      this.ctx.messages.setListHeaders(row.id, JSON.stringify(readListHeaders(headerPart(source))));
    } catch {
      /* never hold back the message */
    }
    this.ctx.hub.changed({ folderIds: [row.folder_id], updated: [row.id] });
    return this.buildBody(this.requireRow(row.id));
  }

  async rawSource(id: MessageId): Promise<{ source: string }> {
    const row = this.requireRow(id);
    const src = (await this.storedSource(row.id)) ?? (await this.fetchSource(row));
    return { source: src.toString('utf8') };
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

  async prepareAttachment(attachmentId: number): Promise<PreparedAttachment> {
    const att = this.ctx.messages.attachmentRow(attachmentId);
    if (!att) throw new AppException('NOT_FOUND', 'Attachment not found.');
    const filename = safeFileName(att.filename, `attachment-${att.id}`);
    if (att.cached_path) {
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
    const row = this.requireRow(att.message_pk);
    const source = await this.fetchSource(row);
    const parsed = await simpleParser(source, PARSER_OPTIONS);
    const found: Attachment | undefined = parsed.attachments[Number(att.part_id)];
    if (!found) throw new AppException('NOT_FOUND', 'The attachment is no longer in the message.');
    const dir = join(this.ctx.dataDir, 'attachments', row.account_id, String(row.id));
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${att.part_id}_${filename}`);
    await writeFile(path, found.content);
    await markCached(path);
    this.ctx.messages.setAttachmentPath(att.id, path);
    return {
      path,
      filename,
      size: found.size,
      contentType: att.content_type ?? found.contentType,
    };
  }

  async cidData(
    messageId: MessageId,
    contentId: string,
  ): Promise<{ contentType: string; data: Uint8Array } | null> {
    const att = this.ctx.messages.attachmentByContentId(messageId, contentId);
    if (!att) return null;
    const prepared = await this.prepareAttachment(att.id);
    if (prepared.size > MAX_CID_BYTES) return null;
    const data = await readFile(prepared.path);
    return { contentType: prepared.contentType, data: new Uint8Array(data) };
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
