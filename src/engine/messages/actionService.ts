// Message actions (ARCHITECTURE 5.6): read/flag, move, archive, delete, spam, undo, mark all read,
// empty folder. Everything is optimistic: the local database changes first, the change is written to
// the pending queue (pendingQueue.ts), and the server follows in the background.
//   - Server unreachable / temporary error : the change stays queued and is sent later, in order, when
//     the account is online again (also after an app restart). The local change is NOT reverted.
//   - The server refuses the change        : the local change is reverted and `action:failed` raised.
//   - The message is gone on the server    : the op is dropped and the local row removed.
//   - The folder was rebuilt (UIDVALIDITY) : the message is found again by Message-ID, or dropped.
import { randomUUID } from 'node:crypto';
import type {
  ApplyActionReq,
  ApplyActionRes,
  AppError,
  FolderId,
  MarkAllReadReq,
  MessageAction,
  MessageId,
  UndoRes,
} from '../../shared/ipc';
import { UNDO_MAX_STEPS, UNDO_WINDOW_MS } from '../../shared/ipc';
import { AppException, toAppError } from '../../shared/errors';
import { findProviderByHost } from '../../shared/providers';
import type { Statement } from 'better-sqlite3';
import type { ImapFlow } from 'imapflow';
import { pendingTotal, type EngineContext, type PendingOpsApi } from '../context';
import type { FolderRow, ListedFolder } from '../db/repos/folderRepo';
import { FolderOps } from '../folders/folderOps';
import type { MessageRow } from '../db/repos/messageRepo';
import type { SessionManager } from '../imap/sessionManager';
import { rowKey } from './identity';
import { chunk, toSequenceSet } from '../imap/syncDiff';
import { fetchByMessageId } from '../imap/findByMessageId';
import { clearCommandFailure, takeCommandFailure, type CommandFailure } from '../imap/connectionPool';
import { isTransientRefusal } from '../imap/errors';
import {
  PendingQueue,
  shouldKeep,
  type DeleteOp,
  type FlagColumn,
  type FlagOp,
  type FolderOp,
  type MoveOp,
  type MovePayload,
  type PendingOp,
  type RepliedOp,
} from './pendingQueue';

const UNDO_KEEP_MS = UNDO_WINDOW_MS + 30_000;
const SERVER_BATCH = 500;
/** Messages per transaction of a big change. */
export const PART = 500;

/** Lets everything else run between two parts of a big change. */
export const breathe = () => new Promise<void>((r) => setImmediate(r));

export interface MoveEntry {
  id: MessageId;
  accountId: string;
  /** Where the message is on the server (its uid there is `origUid`). */
  srcFolderId: FolderId;
  destFolderId: FolderId;
  origUid: number;
  messageIdHeader: string | null;
  /** Fingerprint of the message: its row id may belong to another mail later. */
  key?: string;
  /** Where undo puts it back: the folder the user saw it in before this action. */
  restoreFolderId?: FolderId;
  /** The uid to use on the server (differs from `origUid` after a UIDVALIDITY remap). */
  serverUid?: number;
  /** Date of the message: finds mail without a Message-ID again. */
  dateMs?: number;
  /** `FolderRepo.generation` of the folder it goes back to: another value later = that folder is gone. */
  restoreGen?: number;
  /** A move ends the pin and the snooze; undo brings them back. */
  pinnedAt?: number | null;
  snoozedUntil?: number | null;
  /** Undo could not look for it properly (offline, no answer): it may still be there. */
  unsure?: boolean;
  /** See MovePayload.copies and logId. */
  copies?: { id: MessageId; key: string }[];
  logId?: number;
}

/** Who changed the messages: the user, the app (rules, snooze, clean-up), or an undo. */
export type ChangeBy = 'user' | 'app' | 'undo';

/** One message that left the folder it was shown in. `row` is how it was before. */
export interface LocalMove {
  row: MessageRow;
  from: FolderRow;
  to: FolderRow;
}

/**
 * Told about every change made on this PC (implemented by the senders part). `moved` and `read` run inside
 * the transaction of the change, so what they write can never disagree with it.
 */
export interface ChangeWatcher {
  moved(moves: LocalMove[], by: ChangeBy): void;
  /** Messages were marked as read. `one`: the user marked a single message. */
  read(rows: MessageRow[], one: boolean): void;
  /** The server refused these moves for good; the rows are back where they were. */
  refused(entries: { accountId: string; key: string; logId?: number }[]): void;
  /** An action of the user is complete (it may have been several transactions). */
  userActionDone(): void;
}

export interface PartOptions {
  by: ChangeBy;
  /**
   * Asked for every message at the last moment, in the same step as the change: false = leave it alone.
   * What was planned some time ago (flagged since? moved since?) is checked here.
   */
  accept?: (row: MessageRow) => boolean;
  /** The user marked just this one message (it counts as opened then). */
  single?: boolean;
  /** A delete that would be for good (mail in Trash, account without Trash) fails instead. */
  trashOnly?: boolean;
  /** The History entry the moves belong to. */
  logId?: number;
  /**
   * Inside the transaction. `moved`: new moves. `back`: messages whose waiting move was cancelled, so they
   * are in the wanted folder without a new move.
   */
  inTx?: (moved: MoveEntry[], back: MessageId[]) => void;
}

export interface PartResult {
  res: ApplyActionRes;
  moved: MoveEntry[];
  /** Messages that are gone or that `accept` refused. They are in no other list. */
  skipped: number;
}

interface MoveGroup {
  src: FolderRow;
  dest: FolderRow;
  entries: MoveEntry[];
}

interface UndoRecord {
  createdAt: number;
  entries: MoveEntry[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How a batch of queued changes ended. */
type Outcome = 'done' | 'stalled';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

interface Located {
  /** The folder's UIDVALIDITY changed since the uids were stored. */
  mismatch: boolean;
  /** local uid -> uid on the server now (null = the message is not there). */
  resolved: Map<number, number | null>;
  /** Moves of a clean-up: local uids that are flagged on the server by now. They stay where they are. */
  flagged?: Set<number>;
}

export class ActionService implements PendingOpsApi {
  private undoStore = new Map<string, UndoRecord>();
  /** Changes waiting for the server (persisted in `pending_op`). */
  readonly queue: PendingQueue;
  /** Folder create / rename / delete / empty in the same queue (ARCHITECTURE 5.6). */
  readonly folderOps: FolderOps;
  private runners = new Map<string, Promise<void>>();
  private rerun = new Set<string>();
  /** Resolves when the batch that is being sent right now (per account) is finished. */
  private batchDone = new Map<string, Promise<void>>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private background = new Set<Promise<void>>();
  private stopped = false;
  watcher?: ChangeWatcher;
  /** Set by the engine: an undo brought snoozed mail back. */
  onSnoozeRestored?: () => void;

  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
  ) {
    this.queue = new PendingQueue(
      ctx.db,
      () => ctx.now(),
      (accountId) => this.queueChanged(accountId),
    );
    this.folderOps = new FolderOps(ctx, sessions, this.queue, {
      withRetry: (fn) => this.withRetry(fn),
      cancelMovesInto: (a, f) => this.cancelMovesInto(a, f),
      requireOk: (c, r, w) => this.requireOk(c as ImapFlow, r, w),
      stampMovesFrom: (a, f, p) => this.stampMovesFrom(a, f, p),
      kick: (a) => this.kick(a),
    });
    ctx.pendingOps = this;
  }

  // ---------- PendingOpsApi ----------

  count(accountId: string): number {
    return this.queue.count(accountId);
  }

  messageIdsWithFlagOps(accountId: string): Set<number> {
    return this.queue.messageIdsWithFlagOps(accountId);
  }

  serverPath(folder: FolderRow): string {
    return this.queue.serverPath(folder.account_id, folder.path, folder.delimiter);
  }

  projectFolders(accountId: string, listed: ListedFolder[]): ListedFolder[] {
    return this.folderOps.project(accountId, listed);
  }

  rememberNamespace(accountId: string, prefix: string): void {
    this.folderOps.saveNamespacePrefix(accountId, prefix);
  }

  folderGen(accountId: string): number {
    return this.folderOps.gen(accountId);
  }

  isFolderPending(accountId: string, folderId: number): boolean {
    return this.folderOps.isPending(accountId, folderId);
  }

  findMove(accountId: string, msgId: number) {
    const row = this.ctx.messages.row(msgId);
    const op = this.queue.findAnyMove(accountId, msgId, row ? { mid: row.message_id, key: rowKey(row) } : undefined);
    return op
      ? {
          srcFolderId: op.p.srcFolderId,
          origUid: op.p.origUid,
          srcUv: op.p.srcUv,
          mid: op.p.mid,
          inFlight: op.inFlight,
        }
      : undefined;
  }

  forgetAccount(accountId: string): void {
    const t = this.retryTimers.get(accountId);
    if (t) clearTimeout(t);
    this.retryTimers.delete(accountId);
    this.queue.dropAccount(accountId);
  }

  barrier(accountId: string): Promise<void> {
    return this.runners.get(accountId) ?? Promise.resolve();
  }

  /** Send the waiting changes of an account now. Resolves when the queue is empty or stuck. */
  flush(accountId: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const cur = this.runners.get(accountId);
    if (cur) {
      this.rerun.add(accountId); // something was added while the runner was finishing
      return cur;
    }
    if (this.queue.count(accountId) === 0) return Promise.resolve();
    const p: Promise<void> = this.runLoop(accountId).finally(() => {
      if (this.runners.get(accountId) === p) this.runners.delete(accountId);
      this.background.delete(p);
      if (this.rerun.delete(accountId)) void this.flush(accountId);
    });
    this.runners.set(accountId, p);
    this.background.add(p);
    return p;
  }

  private kick(accountId: string): void {
    void this.flush(accountId).catch(() => undefined);
  }

  private queueChanged(accountId: string): void {
    this.ctx.hub.emit({ type: 'pending:count', accountId, count: pendingTotal(this.ctx, accountId) });
    if (this.sessions.has(accountId)) this.sessions.get(accountId).refreshStatus();
  }

  /** Wait for every running server write (used by tests and on shutdown). Queued ops do not count. */
  async drain(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /** Wait for the batch that is being sent right now (folder changes must not meet a running op). */
  async settleRunning(accountId: string): Promise<void> {
    await (this.batchDone.get(accountId) ?? Promise.resolve());
  }

  /**
   * Send the queue and wait until it is empty, stuck or cannot run (offline). Used by calls that
   * used to talk to the server directly (folder create / rename / delete / empty): online they still
   * finish before they return; offline they return at once and the change waits.
   */
  async flushAll(accountId: string): Promise<void> {
    for (let i = 0; i < 6; i++) {
      await this.flush(accountId);
      if (this.queue.count(accountId) === 0 || !this.canRun(accountId) || this.retryTimers.has(accountId)) {
        return;
      }
    }
  }

  /** Stop retrying (engine shutdown). Queued changes stay in the database for the next start. */
  stop(): void {
    this.stopped = true;
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
  }

  /** Run a server call, retrying temporary network errors a few times in a row. */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    const delays = this.ctx.actionRetryDelaysMs ?? [1000, 4000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const err = toAppError(e);
        if (!err.retryable || attempt >= delays.length) throw e;
        await sleep(delays[attempt]!);
      }
    }
  }

  /** Wait for a send that is running right now and involves these messages. */
  private async settle(ids: MessageId[]): Promise<void> {
    const accounts = new Set<string>();
    for (const id of ids) {
      const r = this.ctx.messages.row(id);
      if (r) accounts.add(r.account_id);
    }
    for (const a of accounts) {
      if (this.queue.hasInFlight(a, ids)) await (this.batchDone.get(a) ?? Promise.resolve());
    }
  }

  // ---------- entry points ----------

  async apply(req: ApplyActionReq): Promise<ApplyActionRes> {
    if (req.action.type === 'deletePermanent' && req.confirm !== true) {
      // Nothing is changed until the user said yes (the UI asks, then calls again with confirm).
      return { succeeded: [], failed: [], requiresConfirm: true, permanent: true };
    }
    await this.settle(req.messageIds);
    const { res, moved } = await this.applyPart(req.messageIds, req.action, { by: 'user', single: req.messageIds.length === 1 });
    if (moved.length > 0) {
      res.undoToken = this.rememberUndo(moved);
      res.undoCount = moved.length;
    }
    this.watcher?.userActionDone();
    return res;
  }

  /**
   * Changes made by rules (and by undoing them): the same optimistic change and queue as the user's
   * own actions, but no undo token.
   */
  async applyQuiet(ids: MessageId[], action: MessageAction): Promise<ApplyActionRes> {
    await this.settle(ids);
    return (await this.applyPart(ids, action, { by: 'app' })).res;
  }

  /** One undo token for these moves. */
  rememberUndo(entries: MoveEntry[]): string {
    this.purgeUndo();
    const token = randomUUID();
    this.undoStore.set(token, { createdAt: this.ctx.now(), entries });
    // Records live 10 minutes now: keep only the newest ones (a Map lists the oldest first).
    for (const k of this.undoStore.keys()) {
      if (this.undoStore.size <= UNDO_MAX_STEPS) break;
      this.undoStore.delete(k);
    }
    return token;
  }

  /**
   * Change some messages (big changes call this for every 500) in one transaction: the rows, the queue for
   * the server and whatever `inTx` and the watcher write.
   */
  async applyPart(ids: MessageId[], action: MessageAction, opts: PartOptions): Promise<PartResult> {
    const result: ApplyActionRes = { succeeded: [], failed: [] };
    const rows: MessageRow[] = [];
    let skipped = 0;
    let moved: MoveEntry[] = [];
    for (const id of new Set(ids)) {
      const row = this.ctx.messages.row(id);
      if (opts.accept && (!row || row.flag_deleted === 1 || !opts.accept(row))) {
        skipped++;
      } else if (row && row.flag_deleted !== 1 && row.flag_draft === 1 && this.ctx.drafts?.isLocalDraft(row.id)) {
        // A draft that is not on the server yet: delete forgets it; nothing else can be done with it.
        if (action.type === 'delete' || action.type === 'deletePermanent') {
          await this.ctx.drafts.discardRow(row.id);
          result.succeeded.push(row.id);
          if (action.type === 'deletePermanent') result.permanent = true;
        } else if (action.type === 'markRead' || action.type === 'flag') {
          result.succeeded.push(row.id);
        } else {
          result.failed.push({
            id,
            error: toAppError(
              new AppException('NOT_FOUND', 'This draft is still being saved. Try again in a moment.', {
                retryable: true,
              }),
            ),
          });
        }
      } else if (row && row.flag_deleted !== 1) rows.push(row);
      else
        result.failed.push({
          id,
          error: toAppError(new AppException('NOT_FOUND', 'Message not found.')),
        });
    }
    switch (action.type) {
      case 'markRead':
        this.setFlag(rows, 'flag_seen', action.read, result, opts);
        break;
      case 'flag':
        this.setFlag(rows, 'flag_flagged', action.flagged, result, opts);
        break;
      default: {
        const r = await this.relocateRows(rows, action, result, opts);
        moved = r.moved;
        skipped += r.skipped;
      }
    }
    return { res: result, moved, skipped };
  }

  // ---------- flags ----------

  private setFlag(
    rows: MessageRow[],
    column: FlagColumn,
    value: boolean,
    result: ApplyActionRes,
    opts: PartOptions,
  ): void {
    const accounts = new Set<string>();
    const changed = new Set<MessageId>();
    this.queue.atomic(() => {
      for (const id of this.ctx.messages.setFlagColumn(rows.map((r) => r.id), column, value)) changed.add(id);
      for (const r of rows) {
        if (!changed.has(r.id)) continue;
        this.queue.addFlag(r.account_id, {
          msgId: r.id,
          mid: r.message_id,
          key: rowKey(r),
          folderId: r.folder_id,
          col: column,
          value,
          prev: !value,
        });
        accounts.add(r.account_id);
      }
      if (column === 'flag_seen' && value && changed.size > 0) {
        this.watcher?.read(rows.filter((r) => changed.has(r.id)), opts.single === true);
      }
    });
    const folderIds = [...new Set(rows.map((r) => r.folder_id))];
    for (const f of folderIds) this.ctx.folders.recomputeCounts(f);
    if (changed.size > 0) this.ctx.hub.changed({ folderIds, updated: [...changed] });
    result.succeeded.push(...rows.map((r) => r.id));
    for (const a of accounts) this.kick(a);
  }

  // ---------- planning moves ----------

  private isGmail(accountId: string): boolean {
    const a = this.ctx.accounts.get(accountId);
    return !!a && (a.provider === 'gmail' || findProviderByHost(a.imap.host)?.id === 'gmail');
  }

  /** The archive folder; creates "Archive" when a non-Gmail account has none. */
  private async archiveFolder(accountId: string): Promise<FolderRow> {
    if (this.isGmail(accountId)) {
      // Gmail: archiving = leaving the Inbox label. Moving to All Mail does exactly that.
      const all =
        this.ctx.folders.rowByRole(accountId, 'all') ??
        this.ctx.folders.rowByPath(accountId, '[Gmail]/All Mail');
      if (!all) throw new AppException('UNSUPPORTED', 'This account has no All Mail folder.');
      return all;
    }
    const existing = this.ctx.folders.rowByRole(accountId, 'archive');
    if (existing) return existing;
    // No Archive folder yet: make it here at once and queue the create. The moves that follow wait
    // behind it, so this works offline too.
    const same = this.ctx.folders.rowByPath(accountId, `${this.folderOps.topLevelPrefix(accountId)}Archive`);
    if (same) return same;
    return this.folderOps.createLocal(accountId, null, 'Archive', 'archive');
  }

  private roleFolder(
    accountId: string,
    role: 'trash' | 'junk' | 'inbox',
    label: string,
  ): FolderRow {
    const f = this.ctx.folders.rowByRole(accountId, role);
    if (!f) throw new AppException('UNSUPPORTED', `This account has no ${label} folder.`);
    return f;
  }

  /**
   * A move that is still waiting in the queue is undone locally first (the row goes back to where
   * the server has it), so the new action starts from the real place. That is what merges
   * "A to B, then B to C" into "A to C" and cancels "A to B, then back to A".
   */
  private restoreWaitingMove(
    row: MessageRow,
    op: MoveOp,
    touched: Set<FolderId>,
    removed: MessageId[],
  ): MessageRow {
    const orig = this.ctx.folders.row(op.p.srcFolderId);
    if (!orig) throw new AppException('NOT_FOUND', 'The original folder was not found.');
    const dup = this.ctx.messages.idAt(orig.id, op.p.origUid);
    if (dup !== null && dup !== row.id) {
      this.ctx.messages.deleteById(dup);
      removed.push(dup);
    }
    touched.add(row.folder_id);
    touched.add(orig.id);
    this.ctx.messages.relocate(row.id, orig.id, op.p.origUid);
    this.showCopies(op.p.copies, touched);
    this.queue.remove(op);
    return this.ctx.messages.row(row.id)!;
  }

  // ---------- the other copies of a Gmail message ----------
  //
  // Gmail shows one message in several folders. A move to Trash takes it out of all of them, so the other
  // rows are hidden at once. Elsewhere two rows with one Message-ID are two messages: they are left alone.

  private copiesOf(row: MessageRow): MessageRow[] {
    if (!row.message_id) return [];
    this.copiesStmt ??= this.ctx.db.prepare(
      `SELECT m.* FROM message m JOIN folder f ON f.id = m.folder_id
        WHERE m.message_id = ? AND m.account_id = ? AND m.folder_id <> ? AND m.flag_deleted = 0 AND m.flag_draft = 0
          AND m.uid > 0 AND (f.role IS NULL OR f.role IN ('inbox','archive','all','flagged'))`,
    );
    return this.copiesStmt.all(row.message_id, row.account_id, row.folder_id) as MessageRow[];
  }
  private copiesStmt?: Statement;

  /** The hidden rows that are still the same mail. */
  private hiddenCopies(copies: MovePayload['copies']): MessageRow[] {
    return (copies ?? [])
      .map((c) => this.rowOf(c.id, null, c.key))
      .filter((r): r is MessageRow => r !== null && r.flag_deleted === 1);
  }

  /** The move did not happen: show the copies again. */
  private showCopies(copies: MovePayload['copies'], touched: Set<FolderId>): void {
    const rows = this.hiddenCopies(copies);
    if (rows.length === 0) return;
    const ids = rows.map((r) => r.id);
    this.ctx.messages.setFlagColumn(ids, 'flag_deleted', false);
    for (const r of rows) touched.add(r.folder_id);
    this.ctx.hub.changed({ folderIds: [...new Set(rows.map((r) => r.folder_id))], added: ids });
  }

  /** The same for moves that ended without a cancel or a refusal of the whole batch. */
  private showCopiesOf(ops: readonly MoveOp[]): void {
    const touched = new Set<FolderId>();
    for (const o of ops) this.showCopies(o.p.copies, touched);
    for (const f of touched) this.ctx.folders.recomputeCounts(f);
  }

  /** A folder is going away: messages whose move into it waits go back to where they came from. */
  cancelMovesInto(accountId: string, folderId: FolderId): void {
    const ops = this.queue
      .forAccount(accountId)
      .filter((o): o is MoveOp => o.kind === 'move' && !o.inFlight && o.p.destFolderId === folderId);
    if (ops.length === 0) return;
    const touched = new Set<FolderId>();
    const restored: MessageId[] = [];
    const removed: MessageId[] = [];
    for (const op of ops) {
      const row = this.rowOf(op.p.msgId, op.p.mid, op.p.key);
      if (!row || row.folder_id !== folderId) {
        this.queue.remove(op);
        continue;
      }
      try {
        this.restoreWaitingMove(row, op, touched, removed);
        restored.push(row.id);
      } catch {
        // The original folder is gone too: the message cannot go back.
        this.queue.remove(op);
        this.ctx.messages.deleteById(row.id);
        removed.push(row.id);
      }
    }
    for (const f of touched) this.ctx.folders.recomputeCounts(f);
    this.ctx.hub.changed({ folderIds: [...touched], updated: restored, removed });
  }

  /** The source folder of waiting moves is deleted on this PC: remember where it is on the server. */
  stampMovesFrom(accountId: string, folderId: FolderId, serverPath: string): void {
    for (const o of this.queue.forAccount(accountId)) {
      if (o.kind === 'move' && !o.inFlight && o.p.srcFolderId === folderId) {
        o.p = { ...o.p, srcPath: serverPath };
        this.queue.persistPayload(o);
      }
    }
  }

  /** The archive folder of every account that needs one (it may have to be made). */
  private async archiveFolders(rows: MessageRow[]): Promise<Map<string, FolderRow | AppError>> {
    const out = new Map<string, FolderRow | AppError>();
    for (const r of rows) {
      if (out.has(r.account_id)) continue;
      const role = this.ctx.folders.row(r.folder_id)?.role;
      if (role === 'archive' || (role === 'all' && this.isGmail(r.account_id))) continue; // nothing to do
      try {
        out.set(r.account_id, await this.archiveFolder(r.account_id));
      } catch (e) {
        out.set(r.account_id, toAppError(e));
      }
    }
    return out;
  }

  private async relocateRows(
    given: MessageRow[],
    action: MessageAction,
    result: ApplyActionRes,
    opts: PartOptions,
  ): Promise<{ moved: MoveEntry[]; skipped: number }> {
    const archives = action.type === 'archive' ? await this.archiveFolders(given) : null;
    // A change that is on its way to the server right now cannot be merged: wait for it. The next batch may
    // hold other messages of ours, so look again until none is on its way.
    for (;;) {
      const busy = new Set<string>();
      for (const r of given) if (this.queue.hasInFlight(r.account_id, [r.id])) busy.add(r.account_id);
      if (busy.size === 0) break;
      for (const a of busy) await (this.batchDone.get(a) ?? Promise.resolve());
    }
    // From here to the end of the transaction nothing else runs. The rows may have changed while we waited.
    const rows: MessageRow[] = [];
    let skipped = 0;
    for (const g of given) {
      const r = this.ctx.messages.row(g.id);
      const same = r !== null && r.flag_deleted === 0 && (r === g || rowKey(r) === rowKey(g));
      if (same && (!opts.accept || opts.accept(r))) rows.push(r);
      else if (opts.accept) skipped++;
      else result.failed.push({ id: g.id, error: toAppError(new AppException('NOT_FOUND', 'Message not found.')) });
    }

    const accounts = new Set<string>();
    const touched = new Set<FolderId>();
    const removed: MessageId[] = [];
    const updated: MessageId[] = [];
    const entries: MoveEntry[] = [];
    const succeeded: MessageId[] = [];
    const failed: ApplyActionRes['failed'] = [];
    let forGood = false;

    this.queue.atomic(() => {
      const permanent = new Map<FolderId, { src: FolderRow; rows: MessageRow[] }>();
      const plan: { entry: MoveEntry; dest: FolderRow }[] = [];
      const moves: LocalMove[] = [];
      const back: MessageId[] = [];
      /** Rows that left with another row of the same Gmail message. */
      const withOther = new Set<MessageId>();
      const gmail = new Map<string, boolean>();
      const isGmail = (a: string): boolean => {
        let v = gmail.get(a);
        if (v === undefined) gmail.set(a, (v = this.isGmail(a)));
        return v;
      };
      for (const original of rows) {
        if (withOther.has(original.id)) {
          succeeded.push(original.id);
          continue;
        }
        let row = original;
        const visible = this.ctx.folders.row(original.folder_id);
        try {
          const waiting = this.queue.findMove(row.account_id, row.id, { mid: row.message_id, key: rowKey(row) });
          if (waiting) {
            row = this.restoreWaitingMove(row, waiting, touched, removed);
            updated.push(row.id);
          }
          const src = this.ctx.folders.row(row.folder_id);
          if (!src || !visible) throw new AppException('NOT_FOUND', 'Folder not found.');
          const dest = this.destinationOf(row, src, action, archives, opts);
          if (dest === 'forGood') {
            const g = permanent.get(src.id) ?? { src, rows: [] };
            g.rows.push(row);
            permanent.set(src.id, g);
            continue;
          }
          if (dest && dest.id !== visible.id) moves.push({ row: original, from: visible, to: dest });
          if (!dest || dest.id === src.id) {
            succeeded.push(row.id); // nothing to do (or back where the server has it)
            if (waiting) back.push(row.id);
            continue;
          }
          const entry: MoveEntry = {
            id: row.id,
            accountId: row.account_id,
            srcFolderId: src.id,
            destFolderId: dest.id,
            origUid: row.uid,
            messageIdHeader: row.message_id,
            key: rowKey(row),
            dateMs: row.date_ms,
            restoreFolderId: visible.id !== src.id ? visible.id : undefined,
            restoreGen: this.ctx.folders.generation(visible.id),
            pinnedAt: original.pinned_at,
            snoozedUntil: original.snoozed_until,
            ...(opts.logId !== undefined ? { logId: opts.logId } : {}),
          };
          if (dest.role === 'trash' && isGmail(row.account_id)) {
            const copies = this.copiesOf(row);
            if (copies.length > 0) {
              entry.copies = copies.map((c) => ({ id: c.id, key: rowKey(c) }));
              const ids = copies.map((c) => c.id);
              this.ctx.messages.setFlagColumn(ids, 'flag_deleted', true);
              for (const c of copies) {
                withOther.add(c.id);
                touched.add(c.folder_id);
              }
              removed.push(...ids);
            }
          }
          plan.push({ entry, dest });
        } catch (e) {
          // A refusal is about this message. Anything else (the database) undoes the whole part.
          if (!(e instanceof AppException)) throw e;
          failed.push({ id: original.id, error: e.appError });
        }
      }

      for (const { entry: e, dest } of plan) {
        this.ctx.messages.relocate(e.id, dest.id, -e.id); // placeholder uid until the server answers
        if (e.messageIdHeader) this.ctx.recentMoves.set(`${e.accountId}|${e.messageIdHeader}`, this.ctx.now());
        this.queue.addMove(e.accountId, {
          msgId: e.id,
          mid: e.messageIdHeader,
          key: e.key,
          srcFolderId: e.srcFolderId,
          destFolderId: e.destFolderId,
          origUid: e.origUid,
          srcUv: this.ctx.folders.syncState(e.srcFolderId)?.uidvalidity ?? null,
          ...(e.copies ? { copies: e.copies } : {}),
          ...(e.logId !== undefined ? { logId: e.logId } : {}),
        });
        accounts.add(e.accountId);
        touched.add(e.srcFolderId);
        touched.add(e.destFolderId);
        updated.push(e.id);
        entries.push(e);
        succeeded.push(e.id);
      }
      for (const g of permanent.values()) {
        const ids = g.rows.map((r) => r.id);
        this.ctx.messages.setFlagColumn(ids, 'flag_deleted', true);
        const uv = this.ctx.folders.syncState(g.src.id)?.uidvalidity ?? null;
        for (const r of g.rows) {
          this.queue.addDelete(r.account_id, {
            msgId: r.id,
            mid: r.message_id,
            key: rowKey(r),
            folderId: g.src.id,
            uv,
          });
          accounts.add(r.account_id);
        }
        touched.add(g.src.id);
        removed.push(...ids);
        succeeded.push(...ids);
        forGood = true; // no undo token for these
      }
      if (moves.length > 0) this.watcher?.moved(moves, opts.by);
      opts.inTx?.(entries, back);
      for (const f of touched) this.ctx.folders.recomputeCounts(f);
    });

    result.succeeded.push(...succeeded);
    result.failed.push(...failed);
    if (forGood) result.permanent = true;
    if (touched.size > 0) {
      const gone = new Set(removed);
      this.ctx.hub.changed({ folderIds: [...touched], updated: updated.filter((id) => !gone.has(id)), removed });
    }
    for (const a of accounts) this.kick(a);
    return { moved: entries, skipped };
  }

  /** Where the action takes this message. Null: it stays. 'forGood': it is deleted permanently. */
  private destinationOf(
    row: MessageRow,
    src: FolderRow,
    action: MessageAction,
    archives: Map<string, FolderRow | AppError> | null,
    opts: PartOptions,
  ): FolderRow | null | 'forGood' {
    switch (action.type) {
      case 'move': {
        const dest = this.ctx.folders.row(action.destFolderId);
        if (!dest) throw new AppException('NOT_FOUND', 'The destination folder was not found.');
        if (dest.account_id !== row.account_id) {
          throw new AppException('INVALID_INPUT', 'Messages can only be moved within the same account.');
        }
        if (dest.selectable !== 1) {
          throw new AppException('INVALID_INPUT', 'You cannot move messages into this folder.');
        }
        return dest;
      }
      case 'archive': {
        if (src.role === 'archive' || (src.role === 'all' && this.isGmail(row.account_id))) return null; // already archived
        const a = archives?.get(row.account_id);
        if (!a) throw new AppException('NOT_FOUND', 'The Archive folder was not found.', { retryable: true });
        if (!('path' in a)) throw new AppException(a.code, a.message, a);
        return a;
      }
      case 'deletePermanent':
        return 'forGood';
      case 'delete': {
        const trash = this.ctx.folders.rowByRole(row.account_id, 'trash');
        if (trash && src.role !== 'trash') return trash;
        if (opts.trashOnly) {
          throw new AppException(
            'UNSUPPORTED',
            trash ? 'This message is in Trash already.' : 'This account has no Trash folder.',
          );
        }
        return 'forGood';
      }
      case 'spam':
        return src.role === 'junk' ? null : this.roleFolder(row.account_id, 'junk', 'Junk');
      case 'notSpam':
        if (src.role !== 'junk') {
          throw new AppException('INVALID_INPUT', 'This message is not in the Junk folder.');
        }
        return this.roleFolder(row.account_id, 'inbox', 'Inbox');
      default:
        throw new AppException('INVALID_INPUT', 'Unknown action.');
    }
  }

  // ---------- sending the queue ----------

  /** The connection is up, so commands can be sent. */
  private canRun(accountId: string): boolean {
    return this.sessions.has(accountId) && this.sessions.get(accountId).isReady();
  }

  private async runLoop(accountId: string): Promise<void> {
    if (this.stopped) return;
    for (;;) {
      if (this.stopped || !this.canRun(accountId)) return;
      const batch = this.queue.nextBatch(accountId);
      if (batch.length === 0) return;
      this.queue.setInFlight(batch, true);
      let release!: () => void;
      this.batchDone.set(
        accountId,
        new Promise<void>((r) => {
          release = r;
        }),
      );
      let outcome: Outcome;
      try {
        outcome = await this.executeBatch(accountId, batch);
      } catch (e) {
        // A bug or an unexpected failure: keep the changes, count the try, try again later.
        this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'queued change failed');
        this.queue.noteFailure(batch, String((e as Error)?.message ?? e));
        outcome = 'stalled';
      } finally {
        this.queue.setInFlight(batch, false);
        this.batchDone.delete(accountId);
        release();
      }
      if (outcome === 'stalled') {
        this.scheduleRetry(accountId, batch);
        return;
      }
    }
  }

  private scheduleRetry(accountId: string, batch: readonly PendingOp[]): void {
    if (this.stopped || this.retryTimers.has(accountId)) return;
    const tries = Math.max(1, ...batch.map((o) => o.attempts));
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (tries - 1));
    const t = setTimeout(() => {
      this.retryTimers.delete(accountId);
      this.kick(accountId);
    }, delay);
    t.unref?.();
    this.retryTimers.set(accountId, t);
  }

  private executeBatch(accountId: string, batch: PendingOp[]): Promise<Outcome> {
    switch (batch[0]!.kind) {
      case 'flag':
        return this.execFlags(accountId, batch as FlagOp[]);
      case 'move':
        return this.execMoves(accountId, batch as MoveOp[]);
      case 'delete':
        return this.execDeletes(accountId, batch as DeleteOp[]);
      case 'replied':
        return this.execReplied(accountId, batch as RepliedOp[]);
      default:
        return this.folderOps.exec(accountId, batch[0] as FolderOp);
    }
  }

  /**
   * The row with this id, if it is still the remembered message. SQLite gives the id of a deleted row to
   * the next new mail: a waiting change or an undo must never act on that one.
   */
  private rowOf(msgId: number, mid: string | null, key: string | undefined): MessageRow | null {
    const r = this.ctx.messages.row(msgId);
    if (!r) return null;
    if (key !== undefined ? rowKey(r) === key : r.message_id === mid) return r;
    this.ctx.log.info({ messageId: msgId }, 'the message is gone and its id belongs to another mail; left alone');
    return null;
  }

  /** Ids of the rows that are still the messages they were before the command. */
  private stillThere(items: readonly { row: MessageRow }[]): MessageId[] {
    return items.filter((i) => this.rowOf(i.row.id, i.row.message_id, rowKey(i.row))).map((i) => i.row.id);
  }

  /** The row an op is about; found again by Message-ID if its id is gone or was given to another mail. */
  private resolveRow(p: { msgId: number; folderId: number; mid: string | null; key?: string }): MessageRow | null {
    const r = this.rowOf(p.msgId, p.mid, p.key);
    if (r) return r;
    if (p.mid) {
      const id = this.ctx.messages.idsByMessageId(p.folderId, p.mid)[0];
      if (id !== undefined) return this.ctx.messages.row(id);
    }
    return null;
  }

  /**
   * imapflow does not throw when a command is refused: it returns `false`. Turn that into an error:
   * a lost connection or a "try again later" answer is temporary (the change waits), any other
   * refusal by the server is final.
   */
  private requireOk(c: ImapFlow, result: unknown, what: string): void {
    if (result !== false) return;
    this.refuse(c, what, takeCommandFailure(c));
  }

  /** Throw the right error for a refused command, and log what the server said. */
  private refuse(c: ImapFlow, what: string, f: CommandFailure | undefined): never {
    if (!c.usable) {
      throw new AppException('HOST_UNREACHABLE', 'The connection to the server was lost.');
    }
    const reason = [f?.code ? `[${f.code}]` : '', f?.text ?? ''].filter(Boolean).join(' ');
    const transient = isTransientRefusal(f);
    this.ctx.log.warn(
      { what, status: f?.status, code: f?.code, text: f?.text, command: f?.command, transient },
      'server refused a command',
    );
    throw new AppException(
      'SERVER_REJECTED',
      `The server did not accept the ${what}.${reason ? ` It said: ${reason}` : ''}`,
      { retryable: transient, ...(reason ? { details: reason } : {}) },
    );
  }

  /**
   * Send one command for a set of UIDs. When the server refuses it, find out why before giving up:
   * - some of the messages are gone from the folder (moved or deleted by another client, or by an
   *   earlier change): leave them out, remember them in `vanished`, and send the command again;
   * - the target folder is missing ([TRYCREATE]): create it once and send again;
   * - anything else is a real refusal.
   * Returns the answer of the command, or undefined when every message turned out to be gone.
   */
  private async sendToUids<R>(
    c: ImapFlow,
    uids: number[],
    what: string,
    vanished: Set<number>,
    send: (set: string) => Promise<R | false>,
    createPath?: string,
  ): Promise<R | undefined> {
    let remaining = [...uids];
    let created = false;
    for (;;) {
      if (remaining.length === 0) return undefined;
      clearCommandFailure(c);
      const res = await send(toSequenceSet(remaining));
      if (res !== false) return res;
      const f = takeCommandFailure(c);
      if (!c.usable) this.refuse(c, what, f);
      const found = await c.search({ uid: toSequenceSet(remaining) }, { uid: true });
      if (found === false) this.refuse(c, what, takeCommandFailure(c) ?? f);
      const present = new Set(found);
      const still = remaining.filter((u) => present.has(u));
      if (still.length < remaining.length) {
        for (const u of remaining) if (!present.has(u)) vanished.add(u);
        this.ctx.log.info(
          { what, gone: remaining.length - still.length, left: still.length, code: f?.code, text: f?.text },
          'messages are gone from the server folder; skipped',
        );
        remaining = still;
        continue;
      }
      if (createPath && !created && /TRYCREATE|NONEXISTENT/i.test(f?.code ?? '')) {
        created = true;
        try {
          await c.mailboxCreate(createPath);
        } catch {
          /* already there, or not allowed: the next try tells */
        }
        continue;
      }
      this.refuse(c, what, f);
    }
  }

  /** Mark the messages the server no longer has as "not there". */
  private markVanished(l: Located, vanished: Set<number>): void {
    if (vanished.size === 0) return;
    for (const [k, v] of l.resolved) if (v !== null && vanished.has(v)) l.resolved.set(k, null);
  }

  /**
   * Check, in the folder on the server, where each message is now:
   * - same UIDVALIDITY: the uid itself (or null when the message is gone from the server);
   * - changed UIDVALIDITY: looked up by Message-ID (null when not found).
   */
  private async locate(
    c: ImapFlow,
    folder: FolderRow,
    items: { uid: number; mid: string | null }[],
    expectedUv: number | null,
  ): Promise<Located> {
    const mb = await c.mailboxOpen(this.queue.serverPath(folder.account_id, folder.path, folder.delimiter)); // read-write
    const mismatch = expectedUv !== null && Number(mb.uidValidity) !== expectedUv;
    const resolved = new Map<number, number | null>();
    if (!mismatch) {
      const existing = new Set<number>();
      for (const part of chunk(items.map((i) => i.uid), SERVER_BATCH)) {
        const found = await c.search({ uid: toSequenceSet(part) }, { uid: true });
        this.requireOk(c, found, 'request');
        for (const u of found || []) existing.add(u);
      }
      for (const it of items) resolved.set(it.uid, existing.has(it.uid) ? it.uid : null);
    } else {
      for (const it of items) {
        let uid: number | null = null;
        if (it.mid) {
          const found = await c.search({ header: { 'message-id': it.mid } }, { uid: true });
          this.requireOk(c, found, 'request');
          const list = found || [];
          uid = list.length > 0 ? list[list.length - 1]! : null;
        }
        resolved.set(it.uid, uid);
      }
    }
    return { mismatch, resolved };
  }

  /** Remove ops (and optionally their local rows) for messages that are gone or cannot be found. */
  private dropOps(
    accountId: string,
    ops: readonly PendingOp[],
    rowIds: MessageId[],
    reason: 'gone' | 'uidvalidity' | null,
  ): void {
    if (ops.length === 0) return;
    this.queue.removeMany(ops);
    const folderIds = new Set<FolderId>();
    const removed: MessageId[] = [];
    const keys = new Set<string | null>();
    for (const o of ops) if ('msgId' in o.p) keys.add(o.p.key ?? o.p.mid);
    for (const id of rowIds) {
      const row = this.ctx.messages.row(id);
      // A sync may have removed the row while the command ran, and given its id to a new mail.
      if (!row || !(keys.has(rowKey(row)) || keys.has(row.message_id))) continue;
      folderIds.add(row.folder_id);
      this.ctx.messages.deleteById(id);
      removed.push(id);
    }
    if (removed.length > 0) {
      for (const f of folderIds) this.ctx.folders.recomputeCounts(f);
      this.ctx.hub.changed({ folderIds: [...folderIds], removed });
    }
    if (reason) {
      this.ctx.hub.emit({ type: 'pending:dropped', accountId, count: ops.length, reason });
    }
  }

  /** A batch failed. Temporary problem: keep it. Final refusal: undo it locally and tell the UI. */
  private batchError(
    ops: PendingOp[],
    err: AppError,
    ids: MessageId[],
    revert: () => void,
    kindOverride?: 'delete',
  ): Outcome {
    if (shouldKeep(err, ops)) {
      this.ctx.log.info({ code: err.code, ops: ops.length }, 'change kept for later');
      this.queue.noteFailure(ops, err.message, err.code);
      return 'stalled';
    }
    this.ctx.log.warn(
      {
        code: err.code,
        ops: ops.length,
        kind: ops[0]!.kind,
        folders: this.opFolders(ops),
        uids: this.opUids(ops),
        reason: err.details ?? err.message,
      },
      'server refused a change; reverting',
    );
    revert();
    this.queue.removeMany(ops);
    const first = ops[0]!;
    this.ctx.hub.emit({
      type: 'action:failed',
      messageIds: ids,
      error: err,
      accountId: first.accountId,
      kind:
        kindOverride ??
        (first.kind === 'flag'
          ? first.p.col === 'flag_seen'
            ? 'read'
            : 'flag'
          : first.kind === 'move' || first.kind === 'delete'
            ? first.kind
            : undefined),
    });
    return 'done';
  }

  /** Folder paths an op batch is about (for the log). */
  private opFolders(ops: readonly PendingOp[]): string[] {
    const ids = new Set<number>();
    for (const o of ops) {
      if (o.kind === 'move') {
        ids.add(o.p.srcFolderId);
        ids.add(o.p.destFolderId);
      } else if (o.kind === 'flag' || o.kind === 'delete') ids.add(o.p.folderId);
    }
    return [...ids].map((id) => this.ctx.folders.row(id)?.path ?? `#${id}`);
  }

  /** Server uids an op batch is about (for the log). */
  private opUids(ops: readonly PendingOp[]): number[] {
    const out: number[] = [];
    for (const o of ops) {
      if (o.kind === 'move') out.push(o.p.origUid);
      else if (o.kind === 'flag' || o.kind === 'delete') {
        const r = this.ctx.messages.row(o.p.msgId);
        if (r) out.push(r.uid);
      }
    }
    return out.slice(0, 20);
  }

  // ----- flags -----

  private async execFlags(accountId: string, ops: FlagOp[]): Promise<Outcome> {
    const { col, value } = ops[0]!.p;
    const imapFlag = col === 'flag_seen' ? '\\Seen' : '\\Flagged';
    interface Item {
      op: FlagOp;
      row: MessageRow;
    }
    const byFolder = new Map<FolderId, Item[]>();
    const lost: FlagOp[] = [];
    for (const op of ops) {
      const row = this.resolveRow(op.p);
      if (!row || row.uid <= 0) lost.push(op);
      else byFolder.set(row.folder_id, [...(byFolder.get(row.folder_id) ?? []), { op, row }]);
    }
    this.dropOps(accountId, lost, [], null);

    for (const [folderId, items] of byFolder) {
      const folder = this.ctx.folders.row(folderId);
      if (!folder) {
        this.dropOps(accountId, items.map((i) => i.op), [], null);
        continue;
      }
      const expectedUv = this.ctx.folders.syncState(folderId)?.uidvalidity ?? null;
      let loc: Located;
      try {
        loc = await this.withRetry(() =>
          this.sessions.get(accountId).run('user', async (c) => {
            const l = await this.locate(
              c,
              folder,
              items.map((i) => ({ uid: i.row.uid, mid: i.row.message_id })),
              expectedUv,
            );
            const uids = items
              .map((i) => l.resolved.get(i.row.uid))
              .filter((u): u is number => typeof u === 'number');
            const vanished = new Set<number>();
            for (const part of chunk(uids, SERVER_BATCH)) {
              await this.sendToUids(c, part, 'change', vanished, (set) =>
                value
                  ? c.messageFlagsAdd(set, [imapFlag], { uid: true })
                  : c.messageFlagsRemove(set, [imapFlag], { uid: true }),
              );
            }
            this.markVanished(l, vanished);
            return l;
          }),
        );
      } catch (e) {
        const outcome = this.batchError(
          items.map((i) => i.op),
          toAppError(e),
          items.map((i) => i.row.id),
          () => {
            const ids = this.stillThere(items);
            this.ctx.messages.setFlagColumn(ids, col, !value);
            this.ctx.folders.recomputeCounts(folderId);
            this.ctx.hub.changed({ folderIds: [folderId], updated: ids });
          },
        );
        if (outcome === 'stalled') return 'stalled';
        continue;
      }
      const gone = items.filter((i) => loc.resolved.get(i.row.uid) == null);
      this.queue.removeMany(items.filter((i) => !gone.includes(i)).map((i) => i.op));
      this.dropOps(
        accountId,
        gone.map((i) => i.op),
        gone.map((i) => i.row.id),
        gone.length > 0 ? (loc.mismatch ? 'uidvalidity' : 'gone') : null,
      );
    }
    return 'done';
  }

  // ----- moves -----

  private async execMoves(accountId: string, ops: MoveOp[]): Promise<Outcome> {
    const first = ops[0]!.p;
    const dest = this.ctx.folders.row(first.destFolderId);
    let src = this.ctx.folders.row(first.srcFolderId);
    if (!src && dest && first.srcPath) {
      // The source folder was deleted on this PC after the move was queued: the server still has it.
      src = { ...dest, id: first.srcFolderId, path: first.srcPath };
    }
    if (!src || !dest) {
      this.dropOps(accountId, ops, [], null);
      return 'done';
    }
    const entries: MoveEntry[] = [];
    const stale: MoveOp[] = [];
    const opOf = new Map<MoveEntry, MoveOp>();
    for (const op of ops) {
      const row = this.rowOf(op.p.msgId, op.p.mid, op.p.key);
      if (!row || row.folder_id !== dest.id) {
        stale.push(op); // the row changed in the meantime: nothing sensible to send
        continue;
      }
      const e: MoveEntry = {
        id: row.id,
        accountId,
        srcFolderId: src.id,
        destFolderId: dest.id,
        origUid: op.p.origUid,
        messageIdHeader: op.p.mid,
        key: op.p.key,
        ...(op.p.copies ? { copies: op.p.copies } : {}),
        ...(op.p.logId !== undefined ? { logId: op.p.logId } : {}),
      };
      entries.push(e);
      opOf.set(e, op);
    }
    this.dropOps(accountId, stale, [], null);
    this.showCopiesOf(stale);
    if (entries.length === 0) return 'done';
    // The moved message will show up in the destination: it is not "new mail" (the optimistic
    // entry may be old when the move waited a long time in the queue).
    for (const e of entries) {
      if (e.messageIdHeader) this.ctx.recentMoves.set(`${accountId}|${e.messageIdHeader}`, this.ctx.now());
    }

    const g: MoveGroup = { src, dest, entries };
    const uidMap = new Map<number, number>();
    let loc: Located;
    try {
      loc = await this.withRetry(() =>
        this.sessions.get(accountId).run('user', async (c) => {
          const l = await this.locate(
            c,
            src,
            entries.map((e) => ({ uid: e.origUid, mid: e.messageIdHeader })),
            first.srcUv,
          );
          l.flagged = await this.flaggedSince(c, entries, l);
          const live = entries
            .filter((e) => !l.flagged!.has(e.origUid))
            .map((e) => l.resolved.get(e.origUid))
            .filter((u): u is number => typeof u === 'number');
          const destPath = this.queue.serverPath(accountId, dest.path, dest.delimiter);
          const vanished = new Set<number>();
          for (const part of chunk(live, SERVER_BATCH)) {
            const res = await this.sendToUids(
              c,
              part,
              'move',
              vanished,
              (set) =>
                c.messageMove(set, destPath, { uid: true }) as Promise<
                  { uidMap?: Map<number, number> } | false
                >,
              destPath,
            );
            if (res && res.uidMap) for (const [from, to] of res.uidMap) uidMap.set(from, to);
          }
          this.markVanished(l, vanished);
          return l;
        }),
      );
    } catch (e) {
      return this.batchError(
        entries.map((x) => opOf.get(x)!),
        toAppError(e),
        entries.map((x) => x.id),
        () => this.revertMove(g),
        dest.role === 'trash' ? 'delete' : undefined,
      );
    }
    const flagged = entries.filter((e) => loc.flagged?.has(e.origUid));
    if (flagged.length > 0) {
      this.queue.removeMany(flagged.map((e) => opOf.get(e)!));
      this.revertMove({ src, dest, entries: flagged });
      this.ctx.messages.setFlagColumn(flagged.filter((e) => this.rowOf(e.id, e.messageIdHeader, e.key)).map((e) => e.id), 'flag_flagged', true);
    }
    const gone = entries.filter((e) => loc.resolved.get(e.origUid) == null);
    const live = entries.filter((e) => !gone.includes(e) && !flagged.includes(e));
    for (const e of live) e.serverUid = loc.resolved.get(e.origUid) ?? e.origUid;
    this.queue.removeMany(live.map((e) => opOf.get(e)!));
    this.dropOps(
      accountId,
      gone.map((e) => opOf.get(e)!),
      gone.map((e) => e.id),
      gone.length > 0 ? (loc.mismatch ? 'uidvalidity' : 'gone') : null,
    );
    this.showCopiesOf(gone.map((e) => opOf.get(e)!));
    if (live.length > 0) this.finalizeMove({ src, dest, entries: live }, uidMap, accountId);
    return 'done';
  }

  /**
   * A clean-up never moves flagged mail. The flag may have been set on another device after we looked (the move
   * waited offline, or the row is of a folder that is not synced), so the server is asked right before the move.
   */
  private async flaggedSince(c: ImapFlow, entries: MoveEntry[], l: Located): Promise<Set<number>> {
    const out = new Set<number>();
    const local = new Map<number, number>();
    for (const e of entries) {
      const uid = l.resolved.get(e.origUid);
      if (e.logId !== undefined && typeof uid === 'number') local.set(uid, e.origUid);
    }
    for (const part of chunk([...local.keys()], SERVER_BATCH)) {
      const found = await c.search({ uid: toSequenceSet(part), flagged: true }, { uid: true });
      this.requireOk(c, found, 'request');
      for (const u of found || []) if (local.has(u)) out.add(local.get(u)!);
    }
    return out;
  }

  /** The server did the move: swap the placeholder uid for the real one. */
  private finalizeMove(g: MoveGroup, uidMap: Map<number, number>, accountId: string): void {
    const { src, dest, entries } = g;
    const removed: MessageId[] = [];
    const unmapped: MoveEntry[] = [];
    for (const e of entries) {
      // Gmail took the message out of its other folders too.
      const copies = this.hiddenCopies(e.copies).map((r) => r.id);
      this.ctx.messages.deleteMany(copies);
      removed.push(...copies);
      const row = this.rowOf(e.id, e.messageIdHeader, e.key);
      if (!row || row.folder_id !== dest.id) continue; // changed again meanwhile
      // A sync may have noticed the message in both places before we finished: drop the extras.
      for (const stale of this.ctx.messages.deleteByUids(src.id, [e.origUid])) removed.push(stale);
      const newUid = uidMap.get(e.serverUid ?? e.origUid);
      if (newUid === undefined) {
        unmapped.push(e);
        continue;
      }
      const dup = this.ctx.messages.idAt(dest.id, newUid);
      if (dup !== null && dup !== e.id) {
        this.ctx.messages.deleteById(dup);
        removed.push(dup);
      }
      this.ctx.messages.relocate(e.id, dest.id, newUid);
    }
    if (unmapped.length > 0) {
      // No UIDPLUS: we cannot know the new UID. Let the next sync of the destination find it.
      const gone = unmapped.map((e) => e.id);
      for (const id of gone) this.ctx.messages.deleteById(id);
      removed.push(...gone);
      void this.sessions
        .get(accountId)
        .syncFolderById(dest.id)
        .catch(() => undefined);
    }
    this.ctx.folders.recomputeCounts(src.id);
    this.ctx.folders.recomputeCounts(dest.id);
    this.ctx.hub.changed({
      folderIds: [src.id, dest.id],
      updated: entries.filter((e) => !removed.includes(e.id)).map((e) => e.id),
      removed,
    });
  }

  /** The server refused the move for good: put the rows back where they were. */
  private revertMove(g: MoveGroup): void {
    const { src, dest, entries } = g;
    const removed: MessageId[] = [];
    const touched = new Set<FolderId>([src.id, dest.id]);
    for (const e of entries) {
      this.showCopies(e.copies, touched);
      const row = this.rowOf(e.id, e.messageIdHeader, e.key);
      if (!row || row.folder_id !== dest.id) continue;
      const dup = this.ctx.messages.idAt(src.id, e.origUid);
      if (dup !== null && dup !== e.id) {
        this.ctx.messages.deleteById(dup);
        removed.push(dup);
      }
      this.ctx.messages.relocate(e.id, src.id, e.origUid);
    }
    for (const f of touched) this.ctx.folders.recomputeCounts(f);
    this.watcher?.refused(entries.map((e) => ({ accountId: e.accountId, key: e.key ?? '', ...(e.logId !== undefined ? { logId: e.logId } : {}) })));
    this.ctx.hub.changed({
      folderIds: [src.id, dest.id],
      updated: entries.map((e) => e.id),
      removed,
    });
  }

  // ----- permanent delete -----

  private async execDeletes(accountId: string, ops: DeleteOp[]): Promise<Outcome> {
    interface Item {
      op: DeleteOp;
      row: MessageRow;
    }
    const byFolder = new Map<FolderId, Item[]>();
    const lost: DeleteOp[] = [];
    for (const op of ops) {
      const row = this.resolveRow(op.p);
      if (!row || row.uid <= 0) lost.push(op);
      else byFolder.set(row.folder_id, [...(byFolder.get(row.folder_id) ?? []), { op, row }]);
    }
    // Already gone locally: nothing left to delete.
    this.dropOps(accountId, lost, [], null);

    // Gmail: deleting a message from a label folder only removes that label, the message stays in
    // All Mail. To really delete it, it goes to Trash first and is deleted there.
    const trash = this.ctx.folders.rowByRole(accountId, 'trash');
    if (trash && this.isGmail(accountId)) {
      for (const [folderId, items] of [...byFolder]) {
        const from = this.ctx.folders.row(folderId);
        if (!from || from.role === 'trash' || from.role === 'junk') continue;
        byFolder.delete(folderId);
        const moved = await this.gmailToTrash(accountId, from, trash, items);
        if (moved === 'stalled') return 'stalled';
        if (moved.length > 0) byFolder.set(trash.id, [...(byFolder.get(trash.id) ?? []), ...moved]);
      }
    }

    for (const [folderId, items] of byFolder) {
      const folder = this.ctx.folders.row(folderId);
      if (!folder) {
        this.dropOps(accountId, items.map((i) => i.op), items.map((i) => i.row.id), null);
        continue;
      }
      const uv = items[0]!.op.p.uv;
      try {
        await this.withRetry(() =>
          this.sessions.get(accountId).run('user', async (c) => {
            const l = await this.locate(
              c,
              folder,
              items.map((i) => ({ uid: i.row.uid, mid: i.row.message_id })),
              uv,
            );
            const uids = items
              .map((i) => l.resolved.get(i.row.uid))
              .filter((u): u is number => typeof u === 'number');
            const vanished = new Set<number>();
            for (const part of chunk(uids, SERVER_BATCH)) {
              await this.sendToUids(c, part, 'delete', vanished, (set) =>
                c.messageDelete(set, { uid: true }),
              );
            }
          }),
        );
      } catch (e) {
        const outcome = this.batchError(
          items.map((i) => i.op),
          toAppError(e),
          items.map((i) => i.row.id),
          () => {
            const ids = this.stillThere(items);
            this.ctx.messages.setFlagColumn(ids, 'flag_deleted', false);
            this.ctx.folders.recomputeCounts(folderId);
            this.ctx.hub.changed({ folderIds: [folderId], added: ids });
          },
        );
        if (outcome === 'stalled') return 'stalled';
        continue;
      }
      // Deleted (or it was gone already): either way the message is finished.
      this.dropOps(accountId, items.map((i) => i.op), items.map((i) => i.row.id), null);
      this.ctx.folders.recomputeCounts(folderId);
      this.ctx.hub.touchCounts();
    }
    return 'done';
  }


  /**
   * First half of a permanent delete on Gmail: move the messages to Trash on the server. The local
   * rows (hidden) and the waiting delete ops follow them, so a failure in the second half (the delete
   * in Trash) is retried from there and never starts over in the old folder.
   * Returns the messages now in Trash, or 'stalled' when the connection is down (try again later).
   */
  private async gmailToTrash(
    accountId: string,
    from: FolderRow,
    trash: FolderRow,
    items: { op: DeleteOp; row: MessageRow }[],
  ): Promise<{ op: DeleteOp; row: MessageRow }[] | 'stalled'> {
    const uv = items[0]!.op.p.uv;
    const uidMap = new Map<number, number>();
    let loc: Located;
    try {
      loc = await this.withRetry(() =>
        this.sessions.get(accountId).run('user', async (c) => {
          const l = await this.locate(
            c,
            from,
            items.map((i) => ({ uid: i.row.uid, mid: i.row.message_id })),
            uv,
          );
          const live = items
            .map((i) => l.resolved.get(i.row.uid))
            .filter((u): u is number => typeof u === 'number');
          const destPath = this.queue.serverPath(accountId, trash.path, trash.delimiter);
          const vanished = new Set<number>();
          for (const part of chunk(live, SERVER_BATCH)) {
            const res = await this.sendToUids(
              c,
              part,
              'delete',
              vanished,
              (set) =>
                c.messageMove(set, destPath, { uid: true }) as Promise<
                  { uidMap?: Map<number, number> } | false
                >,
              destPath,
            );
            if (res && res.uidMap) for (const [a, b] of res.uidMap) uidMap.set(a, b);
          }
          this.markVanished(l, vanished);
          return l;
        }),
      );
    } catch (e) {
      const ids = items.map((i) => i.row.id);
      const outcome = this.batchError(
        items.map((i) => i.op),
        toAppError(e),
        ids,
        () => {
          const back = this.stillThere(items);
          this.ctx.messages.setFlagColumn(back, 'flag_deleted', false);
          this.ctx.folders.recomputeCounts(from.id);
          this.ctx.hub.changed({ folderIds: [from.id], added: back });
        },
        'delete',
      );
      return outcome === 'stalled' ? 'stalled' : [];
    }
    const gone = items.filter((i) => loc.resolved.get(i.row.uid) == null);
    this.dropOps(
      accountId,
      gone.map((i) => i.op),
      gone.map((i) => i.row.id),
      null,
    );
    const trashUv = this.ctx.folders.syncState(trash.id)?.uidvalidity ?? null;
    const next: { op: DeleteOp; row: MessageRow }[] = [];
    const lostTrack: typeof items = [];
    for (const it of items) {
      if (gone.includes(it)) continue;
      const serverUid = loc.resolved.get(it.row.uid)!;
      const newUid = uidMap.get(serverUid);
      if (newUid === undefined) {
        lostTrack.push(it); // the server did not say where it went: it sits in Trash
        continue;
      }
      this.ctx.messages.relocate(it.row.id, trash.id, newUid);
      it.op.p = { ...it.op.p, folderId: trash.id, uv: trashUv };
      this.queue.persistPayload(it.op);
      next.push({ op: it.op, row: this.ctx.messages.row(it.row.id)! });
    }
    if (lostTrack.length > 0) {
      this.ctx.log.warn({ count: lostTrack.length }, 'moved to Trash, but the new uid is unknown; left in Trash');
      this.dropOps(accountId, lostTrack.map((i) => i.op), lostTrack.map((i) => i.row.id), null);
    }
    this.ctx.folders.recomputeCounts(from.id);
    this.ctx.folders.recomputeCounts(trash.id);
    this.ctx.hub.touchCounts();
    return next;
  }

  // ---------- undo ----------

  private purgeUndo(): void {
    const now = this.ctx.now();
    for (const [k, v] of this.undoStore) {
      if (now - v.createdAt > UNDO_KEEP_MS) this.undoStore.delete(k);
    }
  }

  async undo(token: string): Promise<UndoRes> {
    this.purgeUndo();
    const rec = this.undoStore.get(token);
    if (!rec) throw new AppException('NOT_FOUND', 'This can no longer be undone.');
    this.undoStore.delete(token);
    let restored: MessageId[];
    try {
      restored = (await this.moveBack(rec.entries)).restored;
    } catch (e) {
      if (rec.entries.length > 0) this.undoStore.set(token, rec); // the rest can be tried again
      throw e;
    }
    if (restored.length === 0) {
      throw new AppException('NOT_FOUND', 'The messages could not be found to restore.');
    }
    return { restored };
  }

  /**
   * Put moved messages back where they were, 500 at a time, the newest first: what still waits in the queue
   * is cancelled from its end while the server works on its beginning. `left` is used up on the way, so after
   * an error it holds what is still to do.
   *   - A message that is somewhere else by now was moved again: it stays there (`elsewhere`).
   *   - A row that is gone (the server gave no new uid, the folder was rebuilt) is found by Message-ID.
   *   - `lost`: not in the folder it was moved to any more (or `unsure`: could not be looked for).
   * `inTx` runs in the transaction of every part with the entries that are back.
   */
  async moveBack(
    left: MoveEntry[],
    inTx?: (back: MoveEntry[]) => void,
  ): Promise<{ restored: MessageId[]; elsewhere: MoveEntry[]; lost: MoveEntry[] }> {
    const restored: MessageId[] = [];
    const elsewhere: MoveEntry[] = [];
    const lost: MoveEntry[] = [];
    const keyOf = new Map(left.map((e) => [e.id, e.key]));
    const taken = new Set<MessageId>();
    let snoozed = false;
    while (left.length > 0) {
      if (this.stopped) throw new AppException('CANCELLED', 'Letterdock is closing.');
      const part = left.slice(-PART);
      const found = new Map<MessageId, MoveEntry>();
      const missing: MoveEntry[] = [];
      for (const e of part) {
        const row = this.rowOf(e.id, e.messageIdHeader, e.key);
        if (!row) missing.push(e);
        else if (row.folder_id === e.destFolderId && row.flag_deleted === 0) found.set(row.id, e);
        else elsewhere.push(e);
      }
      for (const id of found.keys()) taken.add(id);
      for (const [id, e] of await this.findMoved(missing, keyOf, taken)) found.set(id, e);
      const have = new Set(found.values());
      lost.push(...missing.filter((e) => !have.has(e)));

      const byTarget = new Map<FolderId, MessageId[]>();
      for (const [id, e] of found) {
        const target = this.targetOf(e);
        if (!target) {
          lost.push(e);
          continue;
        }
        const list = byTarget.get(target.id);
        if (list) list.push(id);
        else byTarget.set(target.id, [id]);
      }
      for (const [destFolderId, ids] of byTarget) {
        const done = new Set<MessageId>();
        const { res } = await this.applyPart(ids, { type: 'move', destFolderId }, {
          by: 'undo',
          accept: (row) => row.folder_id === found.get(row.id)!.destFolderId,
          inTx: (moved, back) => {
            for (const id of [...moved.map((m) => m.id), ...back]) done.add(id);
            for (const id of done) {
              const e = found.get(id)!;
              if (destFolderId !== (e.restoreFolderId ?? e.srcFolderId)) continue;
              const until = e.snoozedUntil && e.snoozedUntil > this.ctx.now() ? e.snoozedUntil : null;
              if (until) snoozed = true;
              if (until || e.pinnedAt) this.ctx.messages.setMarks(id, e.pinnedAt ?? null, until);
            }
            inTx?.([...done].map((id) => found.get(id)!));
          },
        });
        restored.push(...done);
        for (const f of res.failed) {
          const e = found.get(f.id)!;
          e.unsure = true;
          lost.push(e);
        }
      }
      left.length -= part.length;
      if (left.length > 0) await breathe();
    }
    if (snoozed) this.onSnoozeRestored?.();
    return { restored, elsewhere, lost };
  }

  /** The folder a message goes back to: where it was, or the Inbox when that folder is gone. */
  private targetOf(e: MoveEntry): FolderRow | null {
    const id = e.restoreFolderId ?? e.srcFolderId;
    const f = e.restoreGen === undefined || this.ctx.folders.generation(id) === e.restoreGen ? this.ctx.folders.row(id) : null;
    if (f && f.account_id === e.accountId && f.selectable === 1) return f;
    return this.ctx.folders.rowByRole(e.accountId, 'inbox');
  }

  /**
   * Moved messages whose row is gone: look in the folder they were moved to, then sync that folder, then ask
   * the server for the Message-ID. Two entries never get the same row, and a row that is remembered by
   * another entry with the same Message-ID (`keyOf`) is left to that one.
   */
  private async findMoved(
    missing: MoveEntry[],
    keyOf: ReadonlyMap<MessageId, string | undefined>,
    taken: Set<MessageId>,
  ): Promise<Map<MessageId, MoveEntry>> {
    const out = new Map<MessageId, MoveEntry>();
    if (missing.length === 0) return out;
    let open = missing;
    const look = () => {
      open = open.filter((e) => {
        const ids = e.messageIdHeader
          ? this.ctx.messages.idsByMessageId(e.destFolderId, e.messageIdHeader)
          : e.dateMs !== undefined
            ? this.ctx.messages.idsWithoutMessageId(e.destFolderId, e.dateMs)
            : [];
        const id = ids.reverse().find((x) => {
          if (taken.has(x) || (x !== e.id && keyOf.get(x) === e.key)) return false;
          const row = this.ctx.messages.row(x)!;
          return row.flag_deleted === 0 && (e.key === undefined || rowKey(row) === e.key);
        });
        if (id === undefined) return true;
        taken.add(id);
        out.set(id, e);
        return false;
      });
    };
    look();
    const folders = new Map(open.map((e) => [e.destFolderId, e.accountId]));
    for (const [folderId, accountId] of folders) {
      const unsure = () => {
        for (const e of open) if (e.destFolderId === folderId) e.unsure = true;
      };
      if (!this.canRun(accountId)) {
        unsure();
        continue;
      }
      const session = this.sessions.get(accountId);
      const synced = await session.syncFolderById(folderId).then(
        () => true,
        () => false,
      );
      look();
      if (!synced) unsure();
      const mids = open.filter((e) => e.destFolderId === folderId && e.messageIdHeader).map((e) => e.messageIdHeader!);
      const folder = this.ctx.folders.row(folderId);
      if (mids.length === 0 || !folder) continue;
      await session
        .run('user', (c) => fetchByMessageId(this.ctx, c, folder, mids))
        .catch((e) => {
          unsure();
          this.ctx.log.info({ err: String((e as Error)?.message ?? e) }, 'undo: looking on the server failed');
        });
      look();
    }
    return out;
  }

  // ---------- bulk ----------

  async markAllRead(req: MarkAllReadReq): Promise<{ count: number }> {
    const ids = this.ctx.messages.unreadIds(req.scope);
    let count = 0;
    for (const part of chunk(ids, PART)) {
      count += (await this.applyPart(part, { type: 'markRead', read: true }, { by: 'app' })).res.succeeded.length;
      if (part.length === PART) await breathe();
    }
    return { count };
  }

  /**
   * Permanently delete everything in Trash or Junk (the UI asks first). The rows are hidden at
   * once and one op in the queue empties the folder on the server, after every move into it that
   * is still waiting. Online the call returns when the server did it; offline it returns at once.
   */
  async emptyFolder(folderId: FolderId): Promise<{ deleted: number }> {
    const folder = this.ctx.folders.row(folderId);
    if (!folder) throw new AppException('NOT_FOUND', 'Folder not found.');
    if (folder.role !== 'trash' && folder.role !== 'junk') {
      throw new AppException('INVALID_INPUT', 'Only Trash and Junk can be emptied.');
    }
    await this.settleRunning(folder.account_id);
    const deleted = this.folderOps.emptyLocal(folder);
    await this.flushAll(folder.account_id);
    const err = this.folderOps.takeError(folderId);
    if (err) throw new AppException(err.code, err.message, { retryable: false });
    return { deleted };
  }

  /**
   * Marks the source of a reply / forward on the server and locally (after a successful send). The
   * mark is queued: it is sent after a move of that message that still waits, and after a restart.
   */
  markReplied(rowId: MessageId, kind: 'answered' | 'forwarded'): void {
    const row = this.ctx.messages.row(rowId);
    if (!row) return;
    // The local mark is the source of truth for the list (DESIGN-SPEC 3.16): a server that refuses
    // the flag (Gmail and custom keywords) never clears it. `.eml` file replies have no row: no mark.
    this.ctx.messages.setFlagColumn([rowId], kind === 'answered' ? 'flag_answered' : 'flag_forwarded', true);
    this.ctx.hub.changed({ folderIds: [row.folder_id], updated: [rowId] });
    this.queue.addRaw(row.account_id, 'replied', {
      msgId: row.id,
      mid: row.message_id,
      key: rowKey(row),
      folderId: row.folder_id,
      flag: kind === 'answered' ? '\\Answered' : '$Forwarded',
    });
    this.kick(row.account_id);
  }

  /** Set the Answered / Forwarded flag. Best effort: a final refusal just drops the mark. */
  private async execReplied(accountId: string, ops: RepliedOp[]): Promise<Outcome> {
    const op = ops[0]!;
    const row = this.resolveRow(op.p);
    const folder = row ? this.ctx.folders.row(row.folder_id) : null;
    if (!row || row.uid <= 0 || !folder) {
      this.dropOps(accountId, ops, [], null);
      return 'done';
    }
    const expectedUv = this.ctx.folders.syncState(folder.id)?.uidvalidity ?? null;
    try {
      await this.withRetry(() =>
        this.sessions.get(accountId).run('user', async (c) => {
          const l = await this.locate(c, folder, [{ uid: row.uid, mid: row.message_id }], expectedUv);
          const uid = l.resolved.get(row.uid);
          if (typeof uid === 'number') {
            this.requireOk(c, await c.messageFlagsAdd(String(uid), [op.p.flag], { uid: true }), 'change');
          }
        }),
      );
    } catch (e) {
      const err = toAppError(e);
      if (shouldKeep(err, ops)) {
        this.queue.noteFailure(ops, err.message, err.code);
        return 'stalled';
      }
      this.ctx.log.debug({ code: err.code }, 'mark replied refused; dropped');
    }
    this.queue.removeMany(ops);
    return 'done';
  }
}
