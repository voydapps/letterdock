// Message actions (ARCHITECTURE 5.6): read/flag, move, archive, delete, spam, undo, mark all read,
// empty folder. Everything is optimistic: the local database changes first, the change is written to
// the pending queue (pendingQueue.ts), and the server follows in the background.
//   - Server unreachable / temporary error : the change stays queued and is sent later, in order, when
//     the account is online again (also after an app restart). The local change is NOT reverted.
//   - The server refuses the change        : the local change is reverted and `action:failed` raised.
//   - The message is gone on the server    : the op is dropped and the local row removed.
//   - The folder was rebuilt (UIDVALIDITY) : the message is found again by Message-ID, or dropped.
// The life of a move (waiting, running, sent, over) is described at MovePayload in pendingQueue.ts.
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
import { messageKey } from '../../shared/messageKey';
import { findProviderByHost } from '../../shared/providers';
import type { Statement } from 'better-sqlite3';
import type { ImapFlow } from 'imapflow';
import { pendingTotal, type EngineContext, type PendingOpsApi } from '../context';
import type { FolderRow, ListedFolder } from '../db/repos/folderRepo';
import { FolderOps } from '../folders/folderOps';
import type { HeaderInput, MessageRow } from '../db/repos/messageRepo';
import type { SessionManager } from '../imap/sessionManager';
import { HeldOps, Resting, type OpPlaces } from './heldOps';
import { Turns } from './turns';
import { mailId, remember, rowKey, sameMail, type Remembered } from './identity';
import { chunk, toSequenceSet } from '../imap/syncDiff';
import { DISK_FULL_TEXT, isDiskFull } from '../db/dbErrors';
import { MARKS_AT, readNote, writeNote } from '../db/folderNotes';
import { fetchMails } from '../imap/findByMessageId';
import { isTooMuch } from '../imap/errors';
import { askGapCheck, wantMail } from '../imap/gapCheck';
import { clearCommandFailure, takeCommandFailure } from '../imap/connectionPool';
import { deleteOrLeave, locate, moveMails, notToldError, refusal, whenRenumbered, type MailId, type Mark, type MoveItem, type MoveOutcome, type MoveResult, type OurMarks } from '../imap/moveMails';
import {
  isFolderOp,
  PendingQueue,
  reasonOf,
  shouldKeep,
  type DeleteOp,
  type FlagColumn,
  type FlagOp,
  type FolderOp,
  type MailPayload,
  type MoveOp,
  type MovePayload,
  type PendingOp,
  type RepliedOp,
  type WaitingMark,
} from './pendingQueue';
import { SNOOZE_ROLES } from './snoozeService';

const UNDO_KEEP_MS = UNDO_WINDOW_MS + 30_000;
const SERVER_BATCH = 500;
/** Messages in the first transaction of a big change. */
export const PART = 200;
const MAX_PART = 500;
/** About how long one part may keep everything else waiting. */
const PART_MS = 35;

/** How many messages the next part has. A part cannot be interrupted, so its size follows the speed of the last one. */
export class PartSize {
  n = PART;

  /** The last part had `n` messages and kept everything else waiting for `ms`. */
  took(ms: number, n: number): void {
    if (n === 0) return;
    const fits = Math.floor((n * PART_MS) / Math.max(1, ms));
    this.n = Math.min(MAX_PART, Math.max(40, Math.min(fits, Math.ceil(this.n * 1.3))));
  }
}

export function* inParts<T>(list: readonly T[], size: PartSize): Generator<T[]> {
  for (let i = 0; i < list.length; ) {
    const part = list.slice(i, i + size.n);
    i += part.length;
    yield part;
  }
}

/** Lets everything else run between two parts of a big change. */
export const breathe = () => new Promise<void>((r) => setImmediate(r));

/** For a loop of many small steps: call it after each one, and nothing else waits for more than about 20 ms. */
export function pacer(): () => Promise<void> | void {
  let t = performance.now();
  return () => {
    if (performance.now() - t < 20) return;
    return breathe().then(() => {
      t = performance.now();
    });
  };
}

/** A move that can be undone. */
export interface MoveEntry {
  id: MessageId;
  accountId: string;
  /** Where the user saw the message before: undo puts it back there. */
  srcFolderId: FolderId;
  destFolderId: FolderId;
  messageIdHeader: string | null;
  /** Fingerprint of the message: its row id may belong to another mail later. */
  key?: string;
  /** Date and size: with these the mail is found again when its row is gone. */
  dateMs?: number;
  size?: number | null;
  subject?: string;
  /** `FolderRepo.generation` of the folder it goes back to: another value later = that folder is gone. */
  restoreGen?: number;
  /** A move ends the pin and the snooze; undo brings them back. */
  pinnedAt?: number | null;
  snoozedUntil?: number | null;
  /** Undo could not look for it properly (offline, no answer): it may still be there. */
  unsure?: boolean;
  /** ... because the account was offline. */
  offline?: boolean;
  /** `unsure`, but it is known to be in the folder it was moved to: only the way back did not work. */
  still?: boolean;
  /** `unsure`: a mail that is the same but for its size is there. Another try does not tell more. */
  maybe?: boolean;
}

/** An undo token of a clean-up is this and the id of its History entry. */
export const CLEANUP_TOKEN = 'cleanup:';

/** What an undo could not bring back yet, for the answer. `still` and `maybe` are only there when they say something. */
export function notYet(open: readonly MoveEntry[]): { later: number; unsure: number; still?: number; maybe?: number } {
  const later = open.filter((e) => e.offline).length;
  const still = open.filter((e) => e.still && !e.offline).length;
  const maybe = open.filter((e) => e.maybe && !e.offline).length;
  return { later, unsure: open.length - later, ...(still > 0 ? { still } : {}), ...(maybe > 0 ? { maybe } : {}) };
}

/** Where it is written down that a copy of this mail was made in this folder, and that the first one could not be removed. */
const copyKey = (p: MovePayload, src: FolderRow, uid: number | null, uv: number | null, dest: FolderRow): string =>
  `copied:${dest.id}:${src.id}:${uv}:${uid}:${p.key}:${p.date}:${p.size}`;

/** Nothing came back. `n`: what is known of them; `folder`: where they were moved to. */
export function notBackNow(n: ReturnType<typeof notYet> & { gone: number }, folder: string): AppException {
  const all = n.later + n.unsure;
  const one = all + n.gone === 1;
  const [what, they] = one ? ['message', 'It'] : ['messages', 'They'];
  if ((n.maybe ?? 0) > 0 && (n.maybe ?? 0) + (n.still ?? 0) === all) {
    const no = one ? 'The message was not restored.' : 'Letterdock could not tell for sure which messages to put back.';
    return new AppException('SERVER_REJECTED', `${no} ${they} may still be in ${folder}. Please look there.`, { retryable: false });
  }
  const at = n.still === all ? folder : null;
  return new AppException(
    'HOST_UNREACHABLE',
    at
      ? `The ${what} could not be moved back now. ${they} ${one ? 'is' : 'are'} still in ${at}.`
      : `The ${what} could not be looked up on the server now. Try Undo again in a moment.`,
    { retryable: true },
  );
}

/** Who changed the messages: the user, the app (rules, snooze, clean-up), or an undo. */
export type ChangeBy = 'user' | 'app' | 'undo';

/** One message that left the folder it was shown in. `row` is how it was before. */
export interface LocalMove {
  row: MessageRow;
  from: FolderRow;
  to: FolderRow;
}

/** A mail of a clean-up (`logId`: its History entry). */
export interface MovedMail {
  accountId: string;
  key?: string;
  date?: number;
  size?: number | null;
  logId?: number;
}

/** More messages than this in one action were not picked one by one: the user empties a list. */
const FEW = 5;

/**
 * Told about every change made on this PC (implemented by the senders part). `moved` and `read` run inside
 * the transaction of the change, so what they write can never disagree with it.
 */
export interface ChangeWatcher {
  /** `few`: the user picked these one by one (a single message, or up to FEW in one action). */
  moved(moves: LocalMove[], by: ChangeBy, few: boolean): void;
  /** Messages were marked as read. `one`: the user marked a single message. */
  read(rows: MessageRow[], one: boolean): void;
  /** The server refused these moves for good; the rows are back where they were. */
  refused(entries: MovedMail[]): void;
  /** Undo said these were back, but the server did not move them (`gone`: they are not in Trash either). */
  notRestored(entries: (MovedMail & { gone: boolean })[]): void;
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
  /** The user picked just these few. */
  few?: boolean;
  /** A delete that would be for good (mail in Trash, account without Trash) fails instead. */
  trashOnly?: boolean;
  /** Where each message was when the user chose it, when that was some time ago (`whereNow`). */
  shownIn?: ReadonlyMap<MessageId, FolderId | null>;
  /** The History entry the moves belong to. */
  logId?: number;
  /** The History entry that these moves take back. */
  undoOf?: number;
  /**
   * Inside the transaction. `moved`: new moves. `back`: messages whose waiting move was cancelled, so they
   * are in the wanted folder without a new move. `gone`: how many were deleted for good.
   */
  inTx?: (moved: MoveEntry[], back: MessageId[], gone: number) => void;
}

interface MovedBack {
  restored: MessageId[];
  inPlace: MoveEntry[];
  elsewhere: MoveEntry[];
  lost: MoveEntry[];
}

export interface PartResult {
  res: ApplyActionRes;
  moved: MoveEntry[];
  /** Messages that are gone or that `accept` refused. They are in no other list. */
  skipped: number;
  /** How long nothing else could run. */
  ms: number;
}

interface UndoRecord {
  createdAt: number;
  entries: MoveEntry[];
}

/** How a batch of queued changes ended. 'stalled': nothing can be sent now. (Changes that wait can be 'done': `later`.) */
type Outcome = 'done' | 'stalled';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** So often a change waits for its row, while the folder is read again (`rowComes`). */
const MAX_LOOKS = 24;
const MAX_NEW_ROWS = 2000;
/** After a pass that ended early because the server refused so much. Shorter than any rest. */
const NEXT_PASS_MS = 1_000;

/** A queued change of a message that is not a move, and where the message is on the server when it is sent. */
interface Spot<O> {
  op: O;
  row: MessageRow;
  /** The local row of that folder, if the message is shown there. */
  folder: FolderRow | null;
  path: string;
  uid: number | null;
  uv: number | null;
}

const marksOf = (folderId: FolderId): string => `marks_wait:${folderId}`;
const marksAt = (accountId: string, path: string): string => `${MARKS_AT}${accountId}:${path}`;
/** Mail that did not come back in this time does not come back. */
const KEEP_MARKS_MS = 30 * 86_400_000;
/**
 * The pin and the snooze of a mail that comes back to a folder. `row`: how it was up to now; `was`: what it had in this
 * folder before its move. A new snooze comes along only where a mail can be snoozed, and no new pin goes to Trash.
 * (`to` null: one of the user's own folders.)
 */
function marksNow(row: MessageRow, was: MovePayload['marks'], to: FolderRow | null): [pinnedAt: number | null, snoozedUntil: number | null] {
  const same = to === null || row.folder_id === to.id;
  const pin = same || to.role !== 'trash' ? row.pinned_at : null;
  const snooze = same || SNOOZE_ROLES.has(to.role) ? row.snoozed_until : null;
  return [pin ?? was?.pinnedAt ?? null, snooze ?? was?.snoozedUntil ?? null];
}

/** What a move remembers of its mail. */
function mailOf(e: MoveEntry): Remembered {
  return { mid: e.messageIdHeader, key: e.key, date: e.dateMs, size: e.size };
}

export class ActionService implements PendingOpsApi {
  private undoStore = new Map<string, UndoRecord>();
  /** Changes waiting for the server (persisted in `pending_op`). */
  readonly queue: PendingQueue;
  /** Folder create / rename / delete / empty in the same queue (ARCHITECTURE 5.6). */
  readonly folderOps: FolderOps;
  private runners = new Map<string, Promise<void>>();
  /** Go through the queue again when the runner is done. True: also try what rests. */
  private rerun = new Map<string, boolean>();
  private resting = new Map<string, Resting>();
  /** The server asked us to slow down: a new change does not start the queue before the next try. */
  private slowDown = new Set<string>();
  /** Resolves when the batch that is being sent right now (per account) is finished. */
  private batchDone = new Map<string, Promise<void>>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private background = new Set<Promise<void>>();
  private stopped = false;
  /** The order of the clicks. Whatever moves mail takes its place there before it waits for anything. */
  readonly turns = new Turns();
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
      leaveFolder: (f) => this.leaveFolder(f),
      takeMarks: (f) => this.takeMarks(f),
      keepMarks: (a, path, marks) => (marks ? this.keepMarks(marksAt(a, path), marks) : writeNote(ctx.db, marksAt(a, path), null)),
      requireOk: (c, r, w) => this.requireOk(c as ImapFlow, r, w),
      kick: (a) => this.kick(a),
      later: (ops, err) => this.later(ops, err),
    });
    ctx.pendingOps = this;
  }

  // ---------- PendingOpsApi ----------

  count(accountId: string): number {
    return this.queue.count(accountId);
  }

  waitingReason(accountId: string): string | null {
    const ops = this.queue.forAccount(accountId).filter((o) => o.lastError !== null);
    return (ops.find(isFolderOp) ?? ops[0])?.lastError ?? null;
  }

  /** Moves that were sent, but the server did not answer: of these clean-ups, or of these messages. */
  unanswered(of: ReadonlySet<number>, by: 'logId' | 'msgId' = 'logId'): number {
    let n = 0;
    for (const o of this.queue.moveOps()) {
      const id = o.p[by];
      if (id !== undefined && of.has(id) && o.p.sent && !o.inFlight) n++;
    }
    return n;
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
    const op = this.queue.firstMove(accountId, msgId, row ? remember(row) : undefined);
    if (!op) return undefined;
    const pathOf = (stamp: string | undefined, id: FolderId): string | null => {
      const f = stamp === undefined ? this.ctx.folders.row(id) : null;
      return stamp ?? (f ? this.serverPath(f) : null);
    };
    return {
      path: pathOf(op.p.srcPath, op.p.srcFolderId),
      uid: op.p.origUid,
      uv: op.p.srcUv,
      sure: !op.p.sent && !op.inFlight,
      destPath: pathOf(op.p.destPath, op.p.destFolderId),
      inFlight: op.inFlight,
    };
  }

  leaving(accountId: string, folderId: FolderId, uv: number, rows: readonly HeaderInput[]): Set<number> {
    const out = new Set<number>();
    const uids = new Set(rows.map((r) => r.uid));
    /** Moves that do not know the number: the folder was rebuilt, or a move in front of them is not over. */
    const open: MoveOp[] = [];
    /** Moves into this folder that were sent: the mail may be here already. */
    const into: MoveOp[] = [];
    for (const o of this.queue.forAccount(accountId)) {
      if (o.kind === 'move' && o.p.sent?.uv === uv && o.p.destFolderId === folderId && o.p.destPath === undefined) {
        const { copy } = o.p.sent;
        if (copy === undefined) into.push(o);
        else if (uids.has(copy)) out.add(copy);
        continue;
      }
      if (o.kind !== 'move' || o.p.srcFolderId !== folderId || o.p.srcPath !== undefined) continue;
      if (o.p.origUid === null || o.p.srcUv !== uv) open.push(o);
      else if (uids.has(o.p.origUid)) out.add(o.p.origUid);
    }
    if (open.length + into.length === 0) return out;
    const byKey = new Map<string, number[]>();
    for (const r of rows) {
      if (out.has(r.uid) || this.ctx.messages.idAt(folderId, r.uid) !== null) continue; // (a row is a mail that stays)
      const key = `${messageKey({ accountId, messageId: r.messageId, dateMs: r.dateMs, from: r.from?.address ?? null, subject: r.subject })}|${r.dateMs}|${r.size}`;
      const l = byKey.get(key);
      if (l) l.push(r.uid);
      else byKey.set(key, [r.uid]);
    }
    this.queue.atomic(() => {
      // (Also one that is being sent: its `sent` is only read when the answer is there.)
      for (const o of into) {
        const { next } = o.p.sent!;
        const like = byKey.get(`${o.p.key}|${o.p.date}|${o.p.size}`);
        const at = like && next !== null ? like.findIndex((u) => u >= next) : -1;
        if (at < 0) continue;
        const copy = like!.splice(at, 1)[0]!;
        out.add(copy);
        o.p = { ...o.p, sent: { ...o.p.sent!, copy } };
        this.queue.persistPayload(o);
      }
      for (const o of open) {
        // One mail for one move: of two that look the same, the other one stays.
        const uid = byKey.get(`${o.p.key}|${o.p.date}|${o.p.size}`)?.pop();
        if (uid === undefined) continue;
        out.add(uid);
        if (o.inFlight || o.p.after !== undefined) continue;
        o.p = { ...o.p, origUid: uid, srcUv: uv };
        this.queue.persistPayload(o);
      }
    });
    return out;
  }

  foldersGone(accountId: string, folders: FolderRow[]): void {
    if (this.queue.count(accountId) === 0) return;
    for (const f of folders) {
      const mailTo = this.leaveFolder(f);
      if (mailTo !== null) this.ctx.hub.emit({ type: 'folder:conflict', accountId, op: 'delete', folderName: f.name, reason: 'gone', mailTo });
    }
  }

  forgetAccount(accountId: string): void {
    const t = this.retryTimers.get(accountId);
    if (t) clearTimeout(t);
    this.retryTimers.delete(accountId);
    this.resting.delete(accountId);
    this.slowDown.delete(accountId);
    this.queue.dropAccount(accountId);
  }

  barrier(accountId: string): Promise<void> {
    return this.runners.get(accountId) ?? Promise.resolve();
  }

  /** Send the waiting changes of an account now, also what the server refused. Resolves when the queue is empty or stuck. */
  flush(accountId: string): Promise<void> {
    return this.send(accountId, true);
  }

  /** `all` false: something is new. What the server refused a moment ago is not tried because of that. */
  private send(accountId: string, all: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const cur = this.runners.get(accountId);
    if (cur) {
      this.rerun.set(accountId, all || this.rerun.get(accountId) === true); // something was added while the runner was finishing
      return cur;
    }
    if (this.queue.count(accountId) === 0 || (!all && this.slowDown.has(accountId))) return Promise.resolve();
    this.slowDown.delete(accountId);
    const p: Promise<void> = this.runLoop(accountId, all).finally(() => {
      const n = this.notBack.get(accountId);
      this.notBack.delete(accountId);
      if (n && n.gone + n.refused.size + n.copies.size > 0) {
        const refused = [...n.refused].map(([undoToken, r]) => ({ undoToken, ...r }));
        const copies = [...n.copies].map(([undoToken, c]) => ({ undoToken, count: c }));
        this.ctx.hub.emit({
          type: 'undo:changed',
          notBack: n.gone,
          ...(refused.length > 0 ? { refused } : {}),
          ...(copies.length > 0 ? { copies } : {}),
        });
      }
      if (this.runners.get(accountId) === p) this.runners.delete(accountId);
      this.background.delete(p);
      const again = this.rerun.get(accountId);
      this.rerun.delete(accountId);
      if (again !== undefined) void this.send(accountId, again);
    });
    this.runners.set(accountId, p);
    this.background.add(p);
    return p;
  }

  private kick(accountId: string): void {
    void this.send(accountId, false).catch(() => undefined);
  }

  private queueChanged(accountId: string): void {
    this.ctx.hub.emit({ type: 'pending:count', accountId, count: pendingTotal(this.ctx, accountId) });
    if (this.sessions.has(accountId)) this.sessions.get(accountId).refreshStatus();
  }

  /** Wait for every running server write (used by tests and on shutdown). Queued ops do not count. */
  async drain(): Promise<void> {
    while (this.background.size + this.reading.size > 0) await Promise.allSettled([...this.background, ...this.reading]);
  }

  /** Wait for the batch that is being sent right now (folder changes must not meet a running op). */
  async settleRunning(accountId: string): Promise<void> {
    await (this.batchDone.get(accountId) ?? Promise.resolve());
  }

  /** Who waits now, and wants to know which mail falls back into its folder meanwhile. */
  private readonly watchers = new Set<(folder: FolderRow, id: MessageId) => void>();
  /** What was in a folder when the user wanted to delete or empty it. Mail that goes away and comes back does not count. */
  private readonly atClick = new Set<{ folderId: FolderId; ids: Set<MessageId> }>();
  private arrives(folderId: FolderId, id: MessageId): void {
    for (const c of this.atClick) if (c.folderId === folderId) c.ids.delete(id);
  }

  /**
   * Delete or empty `target`: after everything that was clicked before it, and after the batch that is being sent.
   * `act` writes the change here. It runs in the same step as the last look at the folder, so it cannot wait for anything.
   * It gets what the user does not want to be deleted for good with the rest. `back`: mail that was moved out of a folder
   * and is there again, because the server did not take it. `came`: what is in `target` only since the click.
   */
  async destroy<T>(target: FolderRow, about: (folder: FolderRow) => boolean, act: (left: { back: Set<MessageId>; came: MessageId[] }) => T extends Promise<unknown> ? never : T): Promise<T> {
    const accountId = target.account_id;
    const turn = this.turns.take([accountId], { folders: true });
    const { stopped } = this;
    const before = { folderId: target.id, ids: new Set(this.ctx.messages.idsForFolder(target.id)) };
    const back = new Set<MessageId>();
    const watch = (folder: FolderRow, id: MessageId) => {
      if (folder.account_id === accountId && about(folder)) back.add(id);
    };
    this.watchers.add(watch);
    this.atClick.add(before);
    try {
      await this.turns.before(turn);
      await this.settleRunning(accountId);
      // (The app closed during the wait: what was clicked before this may not be written, so this must not be either.)
      if (this.stopped && !stopped) throw new AppException('CANCELLED', 'Letterdock is closing.');
      return act({ back, came: this.ctx.messages.idsForFolder(target.id).filter((id) => !before.ids.has(id)) });
    } finally {
      this.watchers.delete(watch);
      this.atClick.delete(before);
      turn.end();
    }
  }

  /**
   * Send the queue and wait until it is empty, stuck or cannot run (offline). Used by calls that
   * used to talk to the server directly (folder create / rename / delete / empty): online they still
   * finish before they return; offline they return at once and the change waits.
   */
  async flushAll(accountId: string): Promise<void> {
    for (let i = 0; i < 6; i++) {
      await this.send(accountId, false);
      if (this.runners.has(accountId)) continue; // (another pass has begun, for what came in during the last one)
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
    for (const end of [...this.pauses]) end();
    this.turns.stop();
  }

  /** The pause before the next try of a change that did not work so many times. */
  private pauseAfter(tries: number): number {
    return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (Math.max(1, tries) - 1)) * this.scale;
  }
  private get scale(): number {
    return this.ctx.actionPauseScale ?? 1;
  }

  /** What ends the pauses that run now. */
  private readonly pauses = new Set<() => void>();
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(t);
        this.pauses.delete(end);
        resolve();
      };
      const t = setTimeout(end, ms);
      this.pauses.add(end);
    });
  }

  /** Run a server call, retrying temporary network errors a few times in a row (not when Letterdock closes). */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    const delays = this.ctx.actionRetryDelaysMs ?? [1000, 4000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const err = toAppError(e);
        // (Not now? Then this change rests, and the others must not wait for it.)
        if (!err.retryable || err.code === 'SERVER_REJECTED' || attempt >= delays.length || this.stopped) throw e;
        await this.pause(delays[attempt]! * this.scale);
        if (this.stopped) throw e; // (it waits in the queue for the next start)
      }
    }
  }

  /**
   * Wait until nothing about these messages is on its way to the server. The next batch may hold others of them,
   * so look again until there is none.
   */
  private async settle(items: readonly { accountId: string; id: MessageId }[]): Promise<void> {
    for (;;) {
      const busy = new Set<string>();
      for (const i of items) if (!busy.has(i.accountId) && this.queue.hasInFlight(i.accountId, [i.id])) busy.add(i.accountId);
      if (busy.size === 0) return;
      for (const a of busy) await (this.batchDone.get(a) ?? Promise.resolve());
    }
  }

  /** The folder where each of these is. Null: it is on its way there. */
  private whereNow(rows: readonly MessageRow[]): Map<MessageId, FolderId | null> {
    return new Map(rows.map((r) => [r.id, this.queue.lastMove(r.account_id, r.id, remember(r)) ? null : r.folder_id]));
  }

  /**
   * `applyPart` when nothing about these messages is on its way to the server. Every account on its own: one with a
   * server that does not answer must not hold the others, and what is clicked for them next.
   */
  private async afterSettle(ids: readonly MessageId[], action: MessageAction, opts: Omit<PartOptions, 'shownIn'>): Promise<Pick<PartResult, 'res' | 'moved'>> {
    const byAccount = new Map<string | null, { ids: MessageId[]; rows: MessageRow[] }>();
    for (const id of new Set(ids)) {
      const row = this.ctx.messages.row(id);
      const k = row?.account_id ?? this.newRow.get(id)?.accountId ?? null;
      const g = byAccount.get(k) ?? { ids: [], rows: [] };
      byAccount.set(k, g);
      g.ids.push(id);
      if (row) g.rows.push(row);
    }
    const one = async (g: { ids: MessageId[]; rows: MessageRow[] }): Promise<PartResult> => {
      const turn = this.turns.take(g.rows.map((r) => r.account_id), { ids: g.ids });
      try {
        const shownIn = this.whereNow(g.rows);
        if (this.canBeForGood(g.rows, action)) await this.turns.before(turn);
        await this.settle(g.rows.map((r) => ({ accountId: r.account_id, id: r.id })));
        const now = await this.idsNow(g.ids);
        if (now.size === 0) return await this.applyPart(g.ids, action, { ...opts, shownIn });
        const was = new Map([...now].map(([old, id]) => [id, old]));
        const part = await this.applyPart([...new Set(g.ids.map((id) => now.get(id) ?? id))], action, { ...opts, shownIn });
        const { succeeded, failed } = part.res;
        const res = { ...part.res, succeeded: succeeded.map((id) => was.get(id) ?? id), failed: failed.map((f) => ({ ...f, id: was.get(f.id) ?? f.id })) };
        return { ...part, res };
      } finally {
        turn.end();
      }
    };
    const groups = [...byAccount.values()];
    const done = await Promise.allSettled(groups.map(one)); // (all of them take their place now)
    const no = done.find((d) => d.status === 'rejected');
    if (no && done.every((d) => d.status === 'rejected')) throw no.reason;
    const res: ApplyActionRes = { succeeded: [], failed: [] };
    const moved: MoveEntry[] = [];
    done.forEach((d, i) => {
      if (d.status === 'rejected') {
        const error = toAppError(d.reason);
        res.failed.push(...groups[i]!.ids.map((id) => ({ id, error })));
        return;
      }
      res.succeeded.push(...d.value.res.succeeded);
      res.failed.push(...d.value.res.failed);
      if (d.value.res.permanent) res.permanent = true;
      moved.push(...d.value.moved);
    });
    return { res, moved };
  }

  private canBeForGood(rows: readonly MessageRow[], action: MessageAction): boolean {
    if (action.type !== 'delete') return action.type === 'deletePermanent';
    return rows.some((r) => {
      const trash = this.ctx.folders.rowByRole(r.account_id, 'trash');
      return !trash || trash.id === r.folder_id;
    });
  }

  // ---------- entry points ----------

  async apply(req: ApplyActionReq): Promise<ApplyActionRes> {
    if (req.action.type === 'deletePermanent' && req.confirm !== true) {
      // Nothing is changed until the user said yes (the UI asks, then calls again with confirm).
      return { succeeded: [], failed: [], requiresConfirm: true, permanent: true };
    }
    const picked = req.partOfMore === true ? Infinity : req.messageIds.length;
    const { res, moved } = await this.afterSettle(req.messageIds, req.action, { by: 'user', single: picked === 1, few: picked <= FEW });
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
    return (await this.afterSettle(ids, action, { by: 'app' })).res;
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
   * Change some messages (big changes call this for every part) in one transaction: the rows, the queue for
   * the server and whatever `inTx` and the watcher write.
   */
  async applyPart(ids: MessageId[], action: MessageAction, opts: PartOptions): Promise<PartResult> {
    const result: ApplyActionRes = { succeeded: [], failed: [] };
    const rows: MessageRow[] = [];
    let skipped = 0;
    let moved: MoveEntry[] = [];
    let t = performance.now();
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
        t = Math.max(t, r.from); // waiting for the server is not work
      }
    }
    return { res: result, moved, skipped, ms: performance.now() - t };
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
    const folderIds = [...new Set(rows.map((r) => r.folder_id))];
    this.queue.atomic(() => {
      for (const id of this.ctx.messages.setFlagColumn(rows.map((r) => r.id), column, value)) changed.add(id);
      for (const r of rows) {
        if (!changed.has(r.id)) continue;
        this.queue.addFlag(r.account_id, {
          msgId: r.id,
          ...remember(r),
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
      // (In here: a full disk must not refuse only the numbers, and the change goes to the server.)
      for (const f of folderIds) this.ctx.folders.recomputeCounts(f);
    });
    if (changed.size > 0) this.ctx.hub.changed({ folderIds, updated: [...changed] });
    result.succeeded.push(...rows.map((r) => r.id));
    for (const a of accounts) this.kick(a);
  }

  // ---------- planning moves ----------

  isGmail(accountId: string): boolean {
    const a = this.ctx.accounts.get(accountId);
    return !!a && (a.provider === 'gmail' || findProviderByHost(a.imap.host)?.id === 'gmail');
  }

  /** The archive folder; creates "Archive" when a non-Gmail account has none. */
  private archiveFolder(accountId: string): FolderRow {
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
   * A move that can not be taken back here: the server may have done it, or its folder is not on this PC any more
   * and waits to be deleted on the server. What the user wants next is another move behind it.
   */
  private mustStay(op: MoveOp): boolean {
    return op.inFlight || op.p.sent !== undefined || op.p.half === true || op.p.srcPath !== undefined;
  }

  /**
   * This mail is in its old folder again, and that is not what the user asked for: it is as it was before, but for what
   * he did with it since (`marksNow`). `row`: how it was in the other folder.
   */
  private markAgain(row: MessageRow, { srcFolderId, marks }: MovePayload): void {
    if (this.ctx.messages.row(row.id)?.folder_id !== srcFolderId) return;
    const [pinnedAt, snoozed] = marksNow(row, marks, this.ctx.folders.row(srcFolderId));
    if (pinnedAt === null && snoozed === null) return;
    const until = snoozed !== null && snoozed > this.ctx.now() ? snoozed : null;
    this.ctx.messages.setMarks(row.id, pinnedAt, until);
    if (until !== null) setImmediate(() => !this.stopped && this.onSnoozeRestored?.());
  }

  /** The user changed the pin or the snooze of these: what they had before their move does not come back. */
  marksChanged(ids: readonly MessageId[], mark: keyof NonNullable<MovePayload['marks']>): void {
    const set = new Set(ids);
    for (const o of this.queue.moveOps()) {
      if (!o.p.marks || !set.has(o.p.msgId)) continue;
      o.p = { ...o.p, marks: { ...o.p.marks, [mark]: null } };
      this.queue.persistPayload(o);
    }
  }

  /** The wish is the place where the server has the mail anyway: forget the move that waits. */
  private cancelMove(row: MessageRow, op: MoveOp, touched: Set<FolderId>, removed: MessageId[]): void {
    const src = this.ctx.folders.row(op.p.srcFolderId)!;
    touched.add(row.folder_id);
    touched.add(src.id);
    this.showCopies(op.p, touched);
    this.queue.remove(op);
    this.queue.flagsFollow(row.account_id, row.id, remember(row), src.id);
    if (op.p.after !== undefined) this.ctx.messages.relocate(row.id, src.id, -row.id); // the one in front goes on
    else this.placeBack(row, src, op.p.origUid, op.p.srcUv, removed, op.p.marks);
    this.arrives(src.id, row.id);
    this.showAgain(row);
  }

  /**
   * Put a row into a folder. The one place that gives a row the number of a mail on the server: `uid` counts only
   * together with the UIDVALIDITY it was read with (`uv`). When it is not known, or the folder was rebuilt since,
   * the row takes the place of the same mail if a sync brought it already; else the row goes, and the mail is read
   * from the server again, and gets what the user put on it (`marks`: the pin and the snooze it had in this folder).
   */
  private placeAt(row: MessageRow, folder: FolderRow, uid: number | null, uv: number | null, removed: MessageId[], marks?: MovePayload['marks']): void {
    this.queue.flagsFollow(row.account_id, row.id, remember(row), folder.id);
    const known = this.ctx.folders.syncState(folder.id)?.uidvalidity ?? null;
    const valid = known === uv || known === null;
    // The first mail in a folder without a sync (a new one, or one that is never synced): from now on the numbers of
    // its rows are known.
    if (known === null && uv !== null && this.ctx.messages.minUid(folder.id) === null) {
      this.ctx.folders.saveSyncState(folder.id, { uidvalidity: uv });
    }
    const at = uid !== null && valid ? uid : this.sameMailIn(folder.id, row);
    if (at === null) {
      this.keepMarks(marksOf(folder.id), this.marksOn(row, marks, folder));
      this.ctx.messages.deleteById(row.id);
      removed.push(row.id);
      this.newRow.set(row.id, { accountId: row.account_id, folderId: folder.id, mail: remember(row) });
      if (this.newRow.size > MAX_NEW_ROWS) this.newRow.delete(this.newRow.keys().next().value!);
      this.fetchAgain(folder, mailId(row));
      return;
    }
    const dup = this.ctx.messages.idAt(folder.id, at);
    if (dup !== null && dup !== row.id) {
      this.ctx.messages.deleteById(dup);
      removed.push(dup);
    }
    this.ctx.messages.relocate(row.id, folder.id, at);
  }

  /** Rows that went in `placeAt`: their mail is read again and gets another id. The user can click on the old one meanwhile. */
  private readonly newRow = new Map<MessageId, { accountId: string; folderId: FolderId; mail: Remembered }>();

  /** The ids that these messages have now, for those of `newRow`. Waits until their mail was read. */
  private async idsNow(ids: readonly MessageId[]): Promise<Map<MessageId, MessageId>> {
    const out = new Map<MessageId, MessageId>();
    const open = ids.filter((id) => this.newRow.has(id));
    const look = () => {
      for (const id of open) {
        const { folderId, mail } = this.newRow.get(id) ?? {};
        const like = mail ? this.rowsLike(folderId!, mail).filter((r) => r.flag_deleted === 0) : [];
        if (!out.has(id) && like.length === 1) out.set(id, like[0]!.id);
      }
    };
    look();
    if (out.size === open.length) return out;
    await new Promise((r) => setImmediate(r)); // (`fetchNow` begins then)
    while (this.reading.size > 0 && out.size < open.length) {
      await Promise.race(this.reading);
      look();
    }
    return out;
  }

  /** The mail did not leave this folder: an Empty that waits must not take it for old mail. */
  private placeBack(row: MessageRow, folder: FolderRow, uid: number | null, uv: number | null, removed: MessageId[], marks?: MovePayload['marks']): void {
    this.placeAt(row, folder, uid, uv, removed, marks);
    if (!this.ctx.messages.row(row.id)) this.folderOps.emptyOnlyHidden(folder.account_id, folder.id);
  }

  /**
   * A row is back where the mail is. It may be hidden: Empty Trash hid it on its way there. It stays hidden while it is
   * to be deleted for good, or while Gmail takes it away with another copy.
   */
  private showAgain(row: MessageRow): void {
    if (row.flag_deleted === 0 || this.queue.waiting(row.account_id, row.id, 'delete').length > 0) return;
    for (const o of this.queue.moveOps()) if (o.p.copies?.some((c) => c.id === row.id)) return;
    this.ctx.messages.setFlagColumn([row.id], 'flag_deleted', false);
  }

  /** The number of the same mail in this folder, when another row has it. */
  private sameMailIn(folderId: FolderId, row: MessageRow): number | null {
    return this.rowsLike(folderId, remember(row)).findLast((r) => r.id !== row.id)?.uid ?? null;
  }

  /** The rows of this folder that can be this mail. Without a Message-ID and a date there is nothing to look for. */
  private rowsLike(folderId: FolderId, m: Remembered): MessageRow[] {
    const ids = m.mid
      ? this.ctx.messages.idsByMessageId(folderId, m.mid)
      : m.date !== undefined
        ? this.ctx.messages.idsWithoutMessageId(folderId, m.date)
        : [];
    return ids.map((id) => this.ctx.messages.row(id)!).filter((r) => sameMail(remember(r), m));
  }

  /** A mail in the target that was not shown because of this move (`leaving`) is not the mail of this move: show it. */
  private showCopy(p: MovePayload, uid: number | null = null): void {
    if (p.sent?.copy === undefined || p.sent.copy === uid) return;
    const dest = p.destPath === undefined ? this.ctx.folders.row(p.destFolderId) : undefined;
    if (!dest) return;
    // A check finds it also after a restart, and when another one there looks the same.
    if (this.ctx.folders.syncState(dest.id)?.uidvalidity === p.sent.uv) wantMail(this.ctx, dest.id, [p.sent.copy]);
    askGapCheck(this.ctx, dest);
    this.fetchAgain(dest, { accountId: dest.account_id, mid: p.mid, key: p.key, date: p.date, size: p.size });
  }

  // ---------- what the user put on a mail whose row is gone for the moment ----------

  /** Take it over: waiting changes leave the queue (nothing could find their mail). */
  private marksOn(row: MessageRow, was?: MovePayload['marks'], to: FolderRow | null = null): WaitingMark[] {
    const mail = remember(row);
    const changes = this.queue.flagChanges(row.account_id, row.id, mail);
    this.queue.removeMany(changes.filter((o) => !o.inFlight));
    const out = changes.map((o): WaitingMark => (o.kind === 'flag' ? { mail, col: o.p.col, value: o.p.value } : { mail, flag: o.p.flag }));
    const [pinnedAt, snoozedUntil] = marksNow(row, was, to);
    if (pinnedAt !== null || snoozedUntil !== null) out.push({ mail, pinnedAt, snoozedUntil });
    return out;
  }

  private takeMarks(folder: FolderRow): WaitingMark[] {
    const ids = new Set(this.ctx.db.prepare('SELECT id FROM message WHERE folder_id = ? AND (pinned_at IS NOT NULL OR snoozed_until IS NOT NULL)').pluck().all(folder.id) as number[]);
    for (const o of this.queue.forAccount(folder.account_id)) if (o.kind === 'flag' || o.kind === 'replied') ids.add(o.p.msgId);
    return [...ids]
      .map((id) => this.ctx.messages.row(id))
      .flatMap((r) => (r?.folder_id === folder.id ? this.marksOn(r) : []));
  }

  private keepMarks(note: string, marks: readonly WaitingMark[]): void {
    if (marks.length === 0) return;
    const at = this.ctx.now();
    writeNote(this.ctx.db, note, { list: [...this.keptMarks(note), ...marks.map((m) => ({ ...m, at }))] });
  }

  private keptMarks(note: string): (WaitingMark & { at: number })[] {
    const list = readNote<{ list: (WaitingMark & { at: number })[] }>(this.ctx.db, note)?.list ?? [];
    return list.filter((m) => this.ctx.now() - m.at < KEEP_MARKS_MS);
  }

  /** Runs in the transaction that stored the mail. */
  mailStored(folder: FolderRow): void {
    for (const note of [marksOf(folder.id), marksAt(folder.account_id, this.serverPath(folder))]) {
      const list = this.keptMarks(note);
      if (list.length === 0) continue;
      const updated = new Set<MessageId>();
      const left = list.filter((m) => {
        // (Not the one that stayed behind marked as deleted, on a server that does not take it away.)
        const row = this.rowsLike(folder.id, m.mail).find((r) => r.uid > 0 && r.flag_deleted === 0);
        if (!row) return true;
        if (this.setAgain(row, m)) updated.add(row.id);
        return false;
      });
      if (left.length === list.length) continue;
      writeNote(this.ctx.db, note, left.length > 0 ? { list: left } : null);
      if (updated.size === 0) continue;
      this.ctx.folders.recomputeCounts(folder.id);
      setImmediate(() => {
        if (this.stopped) return;
        this.ctx.hub.changed({ folderIds: [folder.id], updated: [...updated] });
        if (list.some((m) => 'snoozedUntil' in m)) this.onSnoozeRestored?.();
        this.kick(folder.account_id);
      });
    }
  }

  /** Not when the server has it already, or when the user changed it again. */
  private setAgain(row: MessageRow, m: WaitingMark): boolean {
    const mail = remember(row);
    if ('pinnedAt' in m) {
      if (row.pinned_at !== null || row.snoozed_until !== null) return false;
      const until = m.snoozedUntil !== null && m.snoozedUntil > this.ctx.now() ? m.snoozedUntil : null;
      this.ctx.messages.setMarks(row.id, m.pinnedAt, until);
      return true;
    }
    const waiting = this.queue.flagChanges(row.account_id, row.id, mail);
    const id = { msgId: row.id, ...mail, folderId: row.folder_id };
    if ('col' in m) {
      if (row[m.col] === (m.value ? 1 : 0) || waiting.some((o) => o.kind === 'flag' && o.p.col === m.col)) return false;
      this.ctx.messages.setFlagColumn([row.id], m.col, m.value);
      this.queue.addFlag(row.account_id, { ...id, col: m.col, value: m.value, prev: !m.value });
      return true;
    }
    const col = m.flag === '\\Answered' ? 'flag_answered' : 'flag_forwarded';
    if (row[col] === 1) return false;
    this.ctx.messages.setFlagColumn([row.id], col, true);
    this.queue.addRaw(row.account_id, 'replied', { ...id, flag: m.flag });
    return true;
  }

  /** The server has none of these: they are gone for good. */
  private forgetMarks(folderId: FolderId, mails: readonly MailId[]): void {
    const list = this.keptMarks(marksOf(folderId));
    const left = list.filter((m) => !mails.some((x) => sameMail(x, m.mail)));
    if (left.length < list.length) writeNote(this.ctx.db, marksOf(folderId), left.length > 0 ? { list: left } : null);
  }

  /** Mail to read from the server again, by folder. */
  private toFetch = new Map<FolderId, { accountId: string; mails: MailId[] }>();

  /** `mail` null: only a sync of the folder. */
  private fetchAgain(folder: FolderRow, mail: MailId | null): void {
    const mails = mail ? [mail] : [];
    const cur = this.toFetch.get(folder.id);
    if (cur) cur.mails.push(...mails);
    else {
      this.toFetch.set(folder.id, { accountId: folder.account_id, mails });
      if (this.toFetch.size === 1) setImmediate(() => this.fetchNow());
    }
  }

  /** In the background: a sync waits for the queue, so the code that sends the queue must never wait for it. */
  private fetchNow(): void {
    const all = [...this.toFetch];
    this.toFetch.clear();
    if (this.stopped) return;
    for (const [folderId, { accountId, mails }] of all) {
      if (!this.ctx.folders.row(folderId)) continue; // (deleted in the meantime)
      // (The next check for missing mail finds what this cannot read.)
      const missed = () => {
        const f = this.ctx.folders.row(folderId);
        if (f && mails.some((m) => this.rowsLike(folderId, m).length === 0)) askGapCheck(this.ctx, f);
      };
      if (!this.canRun(accountId)) {
        missed();
        continue;
      }
      const session = this.sessions.get(accountId);
      const run = session
        .syncFolderById(folderId)
        .then(async () => {
          const folder = this.ctx.folders.row(folderId);
          const missing = folder ? mails.filter((m) => this.rowsLike(folder.id, m).length === 0) : [];
          if (!folder || missing.length === 0) return;
          const { unsure, alike } = await session.read((c) => fetchMails(this.ctx, c, folder, missing));
          this.forgetMarks(folderId, missing.filter((m) => !unsure.has(m) && !alike.has(m) && this.rowsLike(folderId, m).length === 0));
        })
        .catch((e) => {
          this.ctx.log.info({ err: String((e as Error)?.message ?? e) }, 'reading moved mail again failed');
          if (!this.stopped) missed();
        });
      this.reading.add(run);
      void run.then(() => this.reading.delete(run));
    }
  }
  private reading = new Set<Promise<unknown>>();

  // ---------- the other copies of a Gmail message ----------
  //
  // Gmail shows one message in several folders. A move to Trash takes it out of all of them, so the other
  // rows are hidden at once. Elsewhere two rows with one Message-ID are two messages: they are left alone.

  private copiesOf(row: MessageRow): MessageRow[] {
    if (!row.message_id) return [];
    this.copiesStmt ??= this.ctx.db.prepare(
      `SELECT m.* FROM message m JOIN folder f ON f.id = m.folder_id
        WHERE m.message_id = ? AND m.account_id = ? AND m.folder_id <> ? AND m.date_ms = ? AND m.size IS ?
          AND m.flag_deleted = 0 AND m.flag_draft = 0
          AND (f.role IS NULL OR f.role IN ('inbox','archive','all','flagged'))`,
    );
    return this.copiesStmt.all(row.message_id, row.account_id, row.folder_id, row.date_ms, row.size) as MessageRow[];
  }
  private copiesStmt?: Statement;

  /** The hidden rows that are still the same mail. */
  private hiddenCopies(p: MovePayload): MessageRow[] {
    return (p.copies ?? [])
      .map((c) => this.rowOf({ ...p, msgId: c.id, key: c.key }))
      .filter((r): r is MessageRow => r !== null && r.flag_deleted === 1);
  }

  /** The move did not happen: show the copies again. */
  private showCopies(p: MovePayload, touched: Set<FolderId>): void {
    const rows = this.hiddenCopies(p);
    if (rows.length === 0) return;
    const ids = rows.map((r) => r.id);
    this.ctx.messages.setFlagColumn(ids, 'flag_deleted', false);
    for (const r of rows) touched.add(r.folder_id);
    this.ctx.hub.changed({ folderIds: [...new Set(rows.map((r) => r.folder_id))], added: ids });
  }

  /**
   * This folder is going away (deleted here, or gone from the server). Mail that is on its way into it goes back to
   * where it was, and a move out of it remembers the path, because the row is about to be removed.
   * Returns the folder where mail for it is now, when that is not where it was: its old folder is deleted too.
   */
  leaveFolder(folder: FolderRow): FolderId | null {
    let safe: FolderId | null = null;
    const accountId = folder.account_id;
    const path = this.serverPath(folder);
    const moves = this.queue
      .forAccount(accountId)
      .filter((o): o is MoveOp => o.kind === 'move' && (o.p.destFolderId === folder.id || o.p.srcFolderId === folder.id));
    if (moves.length === 0) return safe;
    const touched = new Set<FolderId>();
    const removed: MessageId[] = [];
    const updated: MessageId[] = [];
    this.queue.atomic(() => {
      for (const op of moves) {
        if (op.p.destFolderId !== folder.id || op.p.destPath !== undefined) continue;
        const next = this.queue.behind(op);
        const found = this.rowOf(op.p);
        const row = !next && found?.folder_id === folder.id ? found : null;
        if (op.p.srcPath !== undefined && !op.inFlight && !op.p.sent) {
          // It has to get out of a folder that is deleted behind it, and this one may never be made on the server.
          const to = this.safePlace(accountId, [folder.id, next?.p.destFolderId]);
          if (to) {
            op.p = { ...op.p, destFolderId: to.id };
            this.queue.persistPayload(op);
            touched.add(folder.id);
            touched.add(to.id);
            if (next) {
              const { marks: _, ...rest } = next.p; // (they belong to the folder that goes)
              next.p = { ...rest, srcFolderId: to.id };
              this.queue.persistPayload(next);
            } else if (row) {
              this.ctx.messages.relocate(row.id, to.id, -row.id);
              updated.push(row.id);
              safe = to.id;
            }
            continue;
          }
        }
        if (next) {
          if (!this.mustStay(op)) this.skipMove(op, next, touched, removed);
          continue;
        }
        if (!this.mustStay(op)) {
          if (row) {
            this.cancelMove(row, op, touched, removed);
            this.markAgain(row, op.p);
            updated.push(row.id);
          } else {
            this.queue.remove(op);
            this.folderOps.emptyOnlyHidden(accountId, op.p.srcFolderId); // (the mail is still there, and has no row)
          }
          continue;
        }
        // The mail may be in this folder on the server already: it has to come out again before the folder goes.
        const src = op.p.srcPath === undefined ? this.ctx.folders.row(op.p.srcFolderId) : null;
        const back = src && src.id !== folder.id ? src : this.safePlace(accountId, [folder.id]);
        if (!back) continue;
        const { msgId, mid, key, date, size } = op.p;
        this.queue.addMove(accountId, {
          msgId, mid, key, date, size, srcFolderId: folder.id, destFolderId: back.id, origUid: null, srcUv: null, after: op.id,
        });
        if (row) {
          this.ctx.messages.relocate(row.id, back.id, -row.id);
          this.arrives(back.id, row.id);
          if (back === src) this.markAgain(row, op.p);
          else safe = back.id;
          touched.add(folder.id);
          touched.add(back.id);
          updated.push(row.id);
        }
      }
      for (const op of this.queue.forAccount(accountId)) {
        if (op.kind !== 'move') continue;
        const from = op.p.srcPath === undefined && op.p.srcFolderId === folder.id;
        const to = op.p.destPath === undefined && op.p.destFolderId === folder.id;
        if (!from && !to) continue;
        op.p = { ...op.p, ...(from ? { srcPath: path } : {}), ...(to ? { destPath: path } : {}) };
        this.queue.persistPayload(op);
      }
    });
    for (const f of touched) this.ctx.folders.recomputeCounts(f);
    const gone = new Set(removed);
    this.ctx.hub.changed({ folderIds: [...touched], updated: updated.filter((id) => !gone.has(id)), removed });
    return safe;
  }

  /** Where mail goes when its folder goes away: Trash, or the Inbox. */
  private safePlace(accountId: string, not: readonly (FolderId | undefined)[]): FolderRow | null {
    const f = [this.ctx.folders.rowByRole(accountId, 'trash'), this.ctx.folders.rowByRole(accountId, 'inbox')];
    return f.find((x) => x && !not.includes(x.id)) ?? null;
  }

  /** A move that was never sent goes to a folder that is about to go: the one behind it starts where this one did. */
  private skipMove(op: MoveOp, next: MoveOp, touched: Set<FolderId>, removed: MessageId[]): void {
    const { srcFolderId, origUid, srcUv, after, marks } = op.p;
    this.queue.remove(op);
    this.tell(next, { srcFolderId, origUid, srcUv, marks });
    if (after !== undefined) {
      next.p = { ...next.p, after };
      this.queue.persistPayload(next);
    }
    if (next.p.destFolderId !== srcFolderId || next.p.destPath !== undefined || this.mustStay(next)) return;
    // From there to there: nothing to send.
    const row = this.rowOf(next.p);
    if (row?.folder_id === srcFolderId) this.cancelMove(row, next, touched, removed);
    else this.queue.remove(next);
  }

  /** The archive folder of every account that needs one (it may have to be made). */
  private archiveFolders(rows: MessageRow[]): Map<string, FolderRow | AppError> {
    const out = new Map<string, FolderRow | AppError>();
    for (const r of rows) {
      if (out.has(r.account_id)) continue;
      const role = this.ctx.folders.row(r.folder_id)?.role;
      if (role === 'archive' || (role === 'all' && this.isGmail(r.account_id))) continue; // nothing to do
      try {
        out.set(r.account_id, this.archiveFolder(r.account_id));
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
  ): Promise<{ moved: MoveEntry[]; skipped: number; from: number }> {
    const shownIn = opts.shownIn ?? this.whereNow(given);
    const archives = action.type === 'archive' ? this.archiveFolders(given) : null;
    // A change that is on its way to the server right now cannot be merged: wait for it.
    await this.settle(given.map((r) => ({ accountId: r.account_id, id: r.id })));
    const from = performance.now();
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
    /** Deleted for good: no undo token for these. */
    let forGood = 0;

    this.queue.atomic(() => {
      const permanent = new Map<FolderId, { src: FolderRow; rows: MessageRow[] }>();
      const plan: { entry: MoveEntry; dest: FolderRow; from: Pick<MovePayload, 'srcFolderId' | 'origUid' | 'srcUv' | 'after' | 'marks'>; copies?: MovePayload['copies'] }[] = [];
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
        const row = original;
        const visible = this.ctx.folders.row(row.folder_id);
        try {
          if (!visible) throw new AppException('NOT_FOUND', 'Folder not found.');
          const last = this.queue.lastMove(row.account_id, row.id, remember(row));
          const settled = last === undefined && shownIn.get(row.id) === visible.id;
          const dest = this.destinationOf(row, visible, !settled, action, archives, opts);
          if (dest === 'forGood') {
            // (A move that still waits goes first; the delete follows the mail.)
            const g = permanent.get(visible.id) ?? { src: visible, rows: [] };
            g.rows.push(row);
            permanent.set(visible.id, g);
            continue;
          }
          if (!dest || dest.id === visible.id) {
            succeeded.push(row.id); // nothing to do
            continue;
          }
          moves.push({ row: original, from: visible, to: dest });
          // Merge with a move that waits: "A to B, then B to C" is "A to C", and "back to A" is nothing at all.
          // A clean-up goes behind it: a flag that was set on another device can still keep the mail, and then it
          // must be where the user was putting it.
          const waiting = last && !this.mustStay(last) && opts.logId === undefined ? last : undefined;
          if (waiting && dest.id === waiting.p.srcFolderId) {
            this.cancelMove(row, waiting, touched, removed);
            updated.push(row.id);
            succeeded.push(row.id);
            back.push(row.id);
            continue;
          }
          let from: (typeof plan)[number]['from'];
          if (waiting) {
            const { srcFolderId, origUid, srcUv, after, marks } = waiting.p;
            from = { srcFolderId, origUid, srcUv, ...(after !== undefined ? { after } : {}), ...(marks ? { marks } : {}) };
            this.showCopies(waiting.p, touched);
            this.queue.remove(waiting);
          } else if (last) {
            from = { srcFolderId: visible.id, origUid: null, srcUv: null, after: last.id };
          } else {
            const srcUv = this.ctx.folders.syncState(visible.id)?.uidvalidity ?? null;
            from = { srcFolderId: visible.id, origUid: row.uid > 0 ? row.uid : null, srcUv };
          }
          if (!waiting && (row.pinned_at !== null || row.snoozed_until !== null)) from.marks = { pinnedAt: row.pinned_at, snoozedUntil: row.snoozed_until };
          const entry: MoveEntry = {
            id: row.id,
            accountId: row.account_id,
            srcFolderId: visible.id,
            destFolderId: dest.id,
            messageIdHeader: row.message_id,
            key: rowKey(row),
            dateMs: row.date_ms,
            size: row.size,
            subject: row.subject,
            restoreGen: this.ctx.folders.generation(visible.id),
            pinnedAt: original.pinned_at,
            snoozedUntil: original.snoozed_until,
          };
          let hidden: MovePayload['copies'];
          if (dest.role === 'trash' && isGmail(row.account_id)) {
            const copies = this.copiesOf(row);
            if (copies.length > 0) {
              hidden = copies.map((c) => ({ id: c.id, key: rowKey(c) }));
              const ids = copies.map((c) => c.id);
              this.ctx.messages.setFlagColumn(ids, 'flag_deleted', true);
              for (const c of copies) {
                withOther.add(c.id);
                touched.add(c.folder_id);
              }
              removed.push(...ids);
            }
          }
          plan.push({ entry, dest, from, ...(hidden ? { copies: hidden } : {}) });
        } catch (e) {
          // A refusal is about this message. Anything else (the database) undoes the whole part.
          if (!(e instanceof AppException)) throw e;
          failed.push({ id: original.id, error: e.appError });
        }
      }

      for (const { entry: e, dest, from, copies } of plan) {
        this.ctx.messages.relocate(e.id, dest.id, -e.id); // placeholder uid until the server answers
        this.arrives(dest.id, e.id);
        if (e.messageIdHeader) this.ctx.recentMoves.set(`${e.accountId}|${e.messageIdHeader}`, this.ctx.now());
        this.queue.addMove(e.accountId, {
          msgId: e.id,
          mid: e.messageIdHeader,
          key: e.key,
          date: e.dateMs,
          size: e.size,
          ...from,
          destFolderId: e.destFolderId,
          ...(copies ? { copies } : {}),
          ...(opts.logId !== undefined ? { logId: opts.logId } : {}),
          ...(opts.by === 'undo' ? { undo: true } : {}),
          ...(opts.undoOf !== undefined ? { undoOf: opts.undoOf } : {}),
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
            ...remember(r),
            folderId: g.src.id,
            uv,
          });
          accounts.add(r.account_id);
        }
        touched.add(g.src.id);
        removed.push(...ids);
        succeeded.push(...ids);
        forGood += ids.length;
      }
      if (moves.length > 0) this.watcher?.moved(moves, opts.by, opts.few === true);
      opts.inTx?.(entries, back, forGood);
      for (const f of touched) this.ctx.folders.recomputeCounts(f);
    });

    result.succeeded.push(...succeeded);
    result.failed.push(...failed);
    if (forGood > 0) result.permanent = true;
    if (touched.size > 0) {
      const gone = new Set(removed);
      this.ctx.hub.changed({ folderIds: [...touched], updated: updated.filter((id) => !gone.has(id)), removed });
    }
    for (const a of accounts) this.kick(a);
    return { moved: entries, skipped, from };
  }

  /**
   * Where the action takes a message that is shown in `src`. Null: it stays. 'forGood': it is deleted permanently.
   * `moving`: its move into `src` was not over when the user chose it, or it came back there since then.
   */
  private destinationOf(
    row: MessageRow,
    src: FolderRow,
    moving: boolean,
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
        // "Delete" pressed twice: it is on its way to Trash, that is enough. (Or it could not leave Trash.)
        if (trash && moving) return null;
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

  /** Mail that an undo said was restored, and it is not: told once, at the end of a pass. */
  private notBack = new Map<
    string,
    { gone: number; refused: Map<string, { count: number; maybe: number }>; copies: Map<string | null, number> }
  >();
  /** Moves back because of an undo, as long as they wait. A refused one can be undone again. */
  private undoing = new WeakMap<MoveOp, { token: string; entry: MoveEntry }>();

  /** `copied`: it is back, and one stays where it was too, because the server does not let us delete it there. */
  private noteNotBack(op: MoveOp, what: 'gone' | 'refused' | 'maybe' | 'copied'): void {
    const { accountId, p } = op;
    const u = this.undoing.get(op);
    let n = this.notBack.get(accountId);
    if (!n) this.notBack.set(accountId, (n = { gone: 0, refused: new Map(), copies: new Map() }));
    if (what === 'gone') {
      n.gone++;
      return;
    }
    const token = p.undoOf !== undefined ? `${CLEANUP_TOKEN}${p.undoOf}` : u?.token;
    if (what === 'copied') {
      n.copies.set(token ?? null, (n.copies.get(token ?? null) ?? 0) + 1);
      return;
    }
    if (token === undefined) return; // (undone before a restart)
    const c = n.refused.get(token) ?? { count: 0, maybe: 0 };
    n.refused.set(token, { count: c.count + 1, maybe: c.maybe + (what === 'maybe' ? 1 : 0) });
    if (p.undoOf !== undefined || !u) return; // (the History knows its mail)
    const rec = this.undoStore.get(token);
    this.undoStore.set(token, { createdAt: this.ctx.now(), entries: [...(rec?.entries ?? []), { ...u.entry, id: p.msgId }] });
  }

  /** What the server refused for now in the pass over the queue that is running (per account). */
  private held = new Map<string, HeldOps>();

  /** One pass over the queue. What the server does not want now is passed over; the next pass starts at the front again. */
  private async runLoop(accountId: string, all: boolean): Promise<void> {
    if (this.stopped) return;
    const paths = new Map<FolderId, string[]>();
    const delimiter = this.ctx.folders.rowsForAccount(accountId).find((f) => f.delimiter)?.delimiter ?? null;
    let resting = this.resting.get(accountId);
    if (!resting) this.resting.set(accountId, (resting = new Resting((op) => this.pauseAfter(op.attempts), this.pauseAfter(1))));
    resting.start(all);
    let held = new HeldOps((op) => this.placesOf(op, paths, delimiter), resting);
    this.held.set(accountId, held);
    for (;;) {
      if (this.stopped || !this.canRun(accountId)) return;
      if (held.full) return this.retryIn(accountId, NEXT_PASS_MS * this.scale);
      // Something new came in while the old changes are tried again: that goes first, in a new pass.
      if (held.retrying && this.rerun.has(accountId)) return this.retryIn(accountId, NEXT_PASS_MS * this.scale);
      paths.clear(); // (a rename that ran changes them)
      const batch = this.queue.nextBatch(accountId, held);
      if (batch.length === 0) {
        if (!held.retrying && resting.anyDue) {
          this.held.set(accountId, (held = held.retry()));
          continue;
        }
        resting.finish(this.queue.forAccount(accountId));
        if (resting.any) this.retryIn(accountId, resting.next());
        return;
      }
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
        const why = isDiskFull(e) ? DISK_FULL_TEXT : String((e as Error)?.message ?? e);
        this.ctx.log.warn({ err: why }, 'queued change failed');
        this.queue.noteFailure(batch, why);
        outcome = 'stalled';
      } finally {
        this.queue.setInFlight(batch, false);
        this.batchDone.delete(accountId);
        release();
      }
      if (outcome === 'stalled') {
        this.retryIn(accountId, this.pauseAfter(Math.min(...batch.map((o) => o.attempts))));
        return;
      }
    }
  }

  /**
   * These wait for their next try. When the server refused only them, for now, the others go on; without a connection,
   * or when we ask too much, everything waits.
   */
  private later(ops: readonly PendingOp[], err: AppError): Outcome {
    this.ctx.log.info({ code: err.code, kind: ops[0]!.kind, ops: ops.length }, 'change kept for later');
    this.queue.noteFailure(ops, err.message, err.code);
    const { accountId } = ops[0]!;
    if (this.sessions.has(accountId)) this.sessions.get(accountId).refreshStatus(); // (it has the reason)
    const tooMuch = isTooMuch(err.details ?? err.message);
    if (tooMuch) this.slowDown.add(accountId);
    if (err.code !== 'SERVER_REJECTED' || tooMuch || !this.canRun(accountId)) return 'stalled';
    this.held.get(accountId)!.refuse(ops, this.queue.forAccount(accountId).at(-1)!.id);
    return 'done';
  }

  /** `paths`: what was looked up already. */
  private placesOf(op: PendingOp, paths: Map<FolderId, string[]>, delimiter: string | null): OpPlaces {
    const pathOf = (id: FolderId): string[] => {
      let p = paths.get(id);
      if (!p) {
        const f = this.ctx.folders.row(id);
        paths.set(id, (p = f ? [this.serverPath(f)] : []));
      }
      return p;
    };
    switch (op.kind) {
      case 'folderCreate':
      case 'folderDelete':
        return { mail: [], folder: [op.p.path], delimiter };
      case 'folderRename':
        return { mail: [], folder: [op.p.fromPath, op.p.toPath], delimiter };
      case 'folderEmpty':
        return { mail: [], folder: pathOf(op.p.folderId), delimiter };
      case 'move': {
        const { srcPath, srcFolderId, destPath, destFolderId } = op.p;
        const mail = [...(srcPath === undefined ? pathOf(srcFolderId) : [srcPath]), ...(destPath === undefined ? pathOf(destFolderId) : [destPath])];
        return { mail, folder: [], delimiter };
      }
      default:
        return { mail: pathOf(op.p.folderId), folder: [], delimiter };
    }
  }

  /** The next pass. (The one that was planned before is not needed: this pass has looked at everything.) */
  private retryIn(accountId: string, ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.retryTimers.get(accountId));
    const t = setTimeout(() => {
      this.retryTimers.delete(accountId);
      this.slowDown.delete(accountId);
      this.kick(accountId);
    }, ms);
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
  private rowOf(p: MailPayload): MessageRow | null {
    const r = this.ctx.messages.row(p.msgId);
    if (!r) return null;
    if (sameMail(remember(r), p)) return r;
    this.ctx.log.info({ messageId: p.msgId }, 'the message is gone and its id belongs to another mail; left alone');
    return null;
  }

  /** Ids of the rows that are still the messages they were before the command. */
  private stillThere(items: readonly { row: MessageRow }[]): MessageId[] {
    return items.filter((i) => this.rowOf({ msgId: i.row.id, ...remember(i.row) })).map((i) => i.row.id);
  }

  /** The row an op is about; looked for in its folder if its id is gone or was given to another mail. */
  private resolveRow(p: MailPayload & { folderId: number }): MessageRow | null {
    return this.rowOf(p) ?? this.rowsLike(p.folderId, p)[0] ?? null;
  }

  /**
   * There is no row for this change, but its folder is being read again (the server numbered it anew, or a move into it
   * was taken back): the row comes with that, so the change waits. Not for ever, the mail can be gone.
   */
  private rowComes(op: FlagOp | DeleteOp | RepliedOp): boolean {
    const reads = this.toFetch.size + this.reading.size > 0 || this.ctx.folders.syncState(op.p.folderId)?.uidnext === null;
    const looked = this.looked.get(op) ?? 0;
    if (!reads || looked >= MAX_LOOKS) return false;
    this.looked.set(op, looked + 1);
    return true;
  }
  private readonly looked = new WeakMap<PendingOp, number>();

  /**
   * The row that is to be deleted for good: the one that was hidden for that, or else the only one that is the same in
   * everything. (An older version did not remember everything: then it is only the hidden one.)
   */
  private rowToDelete(p: DeleteOp['p']): MessageRow | null {
    const r = this.rowOf(p);
    if (r?.flag_deleted === 1) {
      const uv = this.ctx.folders.syncState(r.folder_id)?.uidvalidity ?? null;
      if (p.date !== undefined || p.uv === null || uv === p.uv) return r;
    }
    if (p.date === undefined) return null;
    const like = this.rowsLike(p.folderId, p);
    return like.length === 1 && like[0]!.size === p.size ? like[0]! : null;
  }

  /**
   * imapflow does not throw when a command is refused: it returns `false`. Turn that into an error:
   * a lost connection or a "try again later" answer is temporary (the change waits), any other
   * refusal by the server is final.
   */
  private requireOk(c: ImapFlow, result: unknown, what: string): void {
    if (result !== false) return;
    throw refusal(c, what, takeCommandFailure(c), this.ctx.log);
  }

  /**
   * Send one flag or delete command for these uids of the open folder. When the server refuses it because some of
   * the messages are gone (another client), they are left out and the command is sent again. Returns the uids that
   * are gone; any other refusal is an error.
   */
  private async sendToUids(c: ImapFlow, uids: number[], what: string, send: (set: string) => Promise<unknown>): Promise<Set<number>> {
    const vanished = new Set<number>();
    for (const part of chunk(uids, SERVER_BATCH)) {
      for (let remaining = part; remaining.length > 0; ) {
        clearCommandFailure(c);
        if ((await send(toSequenceSet(remaining))) !== false) break;
        const f = takeCommandFailure(c);
        if (!c.usable) throw refusal(c, what, f, this.ctx.log);
        const found = await c.search({ uid: toSequenceSet(remaining) }, { uid: true });
        if (found === false) throw refusal(c, what, takeCommandFailure(c) ?? f, this.ctx.log);
        const present = new Set(found);
        const still = remaining.filter((u) => present.has(u));
        if (still.length === remaining.length) throw refusal(c, what, f, this.ctx.log);
        for (const u of remaining) if (!present.has(u)) vanished.add(u);
        this.ctx.log.info(
          { what, gone: remaining.length - still.length, left: still.length, code: f?.code, text: f?.text },
          'messages are gone from the server folder; skipped',
        );
        remaining = still;
      }
    }
    return vanished;
  }

  /**
   * Where the message of a queued change is on the server when that change runs. A move that was queued later has not
   * run yet, so the mail is still where that move starts, whatever folder shows it here.
   */
  private spotOf<O extends FlagOp | DeleteOp | RepliedOp>(op: O): Spot<O> | null {
    const row = op.kind === 'delete' ? this.rowToDelete(op.p) : this.resolveRow(op.p);
    if (!row) return null;
    const mv = this.queue.firstMove(op.accountId, row.id, remember(row));
    if (mv) {
      const folder = mv.p.srcPath === undefined ? this.ctx.folders.row(mv.p.srcFolderId) : null;
      const path = mv.p.srcPath ?? (folder ? this.serverPath(folder) : null);
      return path === null ? null : { op, row, folder: null, path, uid: mv.p.origUid, uv: mv.p.srcUv };
    }
    const folder = this.ctx.folders.row(row.folder_id);
    if (!folder || row.uid <= 0) return null;
    return { op, row, folder, path: this.serverPath(folder), uid: row.uid, uv: this.ctx.folders.syncState(folder.id)?.uidvalidity ?? null };
  }

  /** The changes of a batch by server folder. Those whose message is not here any more are forgotten. */
  private byFolder<O extends FlagOp | DeleteOp | RepliedOp>(accountId: string, ops: readonly O[]): Spot<O>[][] {
    const groups = new Map<string, Spot<O>[]>();
    let lost: O[] = [];
    for (const op of ops) {
      const s = this.spotOf(op);
      if (!s) {
        lost.push(op);
        continue;
      }
      const key = `${s.uv}\n${s.path}`;
      const g = groups.get(key);
      if (g) g.push(s);
      else groups.set(key, [s]);
    }
    const waits = lost.filter((o) => this.rowsLike(o.p.folderId, o.p).length === 0 && this.rowComes(o));
    if (waits.length > 0) this.held.get(accountId)!.refuse(waits, waits.at(-1)!.id);
    lost = lost.filter((o) => !waits.includes(o));
    this.dropOps(accountId, lost, [], null);
    // Not deleted, because it is not certain which mail was meant: it is shown, and the user is told.
    const kept = lost.filter((o) => o.kind === 'delete' && this.rowsLike(o.p.folderId, o.p).length > 0).length;
    if (kept > 0) this.ctx.hub.emit({ type: 'pending:dropped', accountId, count: kept, reason: 'uidvalidity' });
    return [...groups.values()];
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
    const mails = new Map<string | null, Remembered[]>();
    for (const o of ops) {
      if (!('msgId' in o.p)) continue;
      const k = o.p.key ?? o.p.mid;
      const l = mails.get(k);
      if (l) l.push(o.p);
      else mails.set(k, [o.p]);
    }
    for (const id of rowIds) {
      const row = this.ctx.messages.row(id);
      // A sync may have removed the row while the command ran, and given its id to a new mail.
      if (!row) continue;
      const m = remember(row);
      if (![...(mails.get(m.key) ?? []), ...(mails.get(m.mid) ?? [])].some((x) => sameMail(x, m))) continue;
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
      return this.later(ops, err);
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
      if (o.kind === 'move') out.push(o.p.origUid ?? 0);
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
    const fail = (items: Spot<FlagOp>[], err: AppError): Outcome =>
      this.batchError(items.map((i) => i.op), err, items.map((i) => i.row.id), () => {
        const ids = this.stillThere(items);
        this.ctx.messages.setFlagColumn(ids, col, !value);
        const folderIds = [...new Set(items.map((i) => i.row.folder_id))];
        for (const f of folderIds) this.ctx.folders.recomputeCounts(f);
        this.ctx.hub.changed({ folderIds, updated: ids });
      });
    for (const items of this.byFolder(accountId, ops)) {
      const { path, uv, folder } = items[0]!;
      let loc: { rebuilt: boolean; gone: typeof items; unsure: typeof items };
      try {
        loc = await this.withRetry(() =>
          this.sessions.get(accountId).run('user', async (c) => {
            const { at, rebuilt, unsure } = await locate(c, path, uv, items.map((i) => ({ ...mailId(i.row), uid: i.uid, item: i })));
            const uidOf = new Map([...at].map(([k, uid]) => [k.item, uid]));
            const vanished = await this.sendToUids(c, [...uidOf.values()], 'change', (set) =>
              value ? c.messageFlagsAdd(set, [imapFlag], { uid: true }) : c.messageFlagsRemove(set, [imapFlag], { uid: true }),
            );
            const open = [...unsure].map((k) => k.item);
            return { rebuilt, gone: items.filter((i) => (uidOf.has(i) ? vanished.has(uidOf.get(i)!) : !open.includes(i))), unsure: open };
          }),
        );
      } catch (e) {
        const outcome = fail(items, reasonOf(e));
        if (outcome === 'stalled') return 'stalled';
        continue;
      }
      if (loc.unsure.length > 0) fail(loc.unsure, notToldError('change'));
      const gone = new Set([...loc.gone, ...loc.unsure]);
      this.queue.removeMany(items.filter((i) => !gone.has(i)).map((i) => i.op));
      // While a move waits, that move finds out what became of the mail.
      const drop = folder ? loc.gone : [];
      this.dropOps(accountId, loc.gone.map((i) => i.op), drop.map((i) => i.row.id), drop.length > 0 ? (loc.rebuilt ? 'uidvalidity' : 'gone') : null);
    }
    return 'done';
  }

  // ----- moves -----

  private async execMoves(accountId: string, ops: MoveOp[]): Promise<Outcome> {
    const p = ops[0]!.p;
    // A path that was written down wins: the folder is not on this PC any more, and its id may be another folder's.
    const src = p.srcPath === undefined ? this.ctx.folders.row(p.srcFolderId) : null;
    const dest = p.destPath === undefined ? this.ctx.folders.row(p.destFolderId) : null;
    const from = p.srcPath ?? (src ? this.serverPath(src) : null);
    const to = p.destPath ?? (dest ? this.serverPath(dest) : null);
    if (from === null || to === null) {
      this.ctx.log.warn({ ops: ops.length }, 'a waiting move has no folder any more; dropped');
      this.settleMoves(accountId, { src, dest }, ops.map((op) => ({ op, out: { is: 'gone' } })), null, null);
      return 'done';
    }
    // The moved message will show up in the destination: it is not "new mail" (the optimistic
    // entry may be old when the move waited a long time in the queue).
    for (const o of ops) if (o.p.mid) this.ctx.recentMoves.set(`${accountId}|${o.p.mid}`, this.ctx.now());

    const copyNotes = new Map<MoveOp, string>();
    // (Hardly any server needs this.)
    const anyCopy = dest !== null && this.ctx.db.prepare('SELECT 1 FROM kv WHERE k >= ? AND k < ? LIMIT 1').get(`copied:${dest.id}:`, `copied:${dest.id};`) !== undefined;
    const copyOf = (op: MoveOp): Mark | undefined => {
      if (!anyCopy || !src || !dest) return undefined;
      // The user took that copy out, and the server has it there until that move runs: then this one needs its own.
      const { key, date, size } = op.p;
      const takes = (o: MoveOp) => o !== op && o.p.after === undefined && o.p.srcPath === undefined && o.p.srcFolderId === dest.id;
      if ([...this.queue.moveOps()].some((o) => takes(o) && o.p.key === key && o.p.date === date && o.p.size === size)) return undefined;
      const k = copyKey(op.p, src, op.p.origUid, op.p.srcUv, dest);
      const mark = readNote<Mark>(this.ctx.db, k);
      if (mark) copyNotes.set(op, k);
      return mark ?? undefined;
    };

    type Item = MoveItem & { op: MoveOp };
    let res: MoveResult<Item>;
    try {
      res = await this.withRetry(() =>
        this.sessions.get(accountId).run('user', (c) =>
          whenRenumbered((again) =>
            moveMails<Item>(c, {
              again,
              from,
              fromUv: p.srcUv,
              to,
              what: 'move',
              log: this.ctx.log,
              items: ops.map((op) => ({
                op,
                accountId,
                mid: op.p.mid,
                key: op.p.key,
                date: op.p.date,
                size: op.p.size,
                subject: this.rowOf(op.p)?.subject,
                uid: op.p.origUid,
                sent: op.p.sent,
                copied: copyOf(op),
                // A clean-up never moves flagged mail, and the flag may have been set on another device since. But
                // when its folder is about to be deleted, Trash is the safe place.
                holdFlagged: op.p.logId !== undefined && op.p.srcPath === undefined,
                // The user wants it somewhere else by now: only find out what became of the first try.
                onlyLook: op.p.srcPath === undefined && this.queue.behind(op) !== undefined && this.queue.behind(op)!.p.logId === undefined,
              })),
              beforeSend: (mark, items, flagsOf) =>
                this.queue.atomic(() => {
                  for (const i of items) {
                    const { op } = i;
                    this.showCopy(op.p);
                    const flags = flagsOf(i);
                    op.p = { ...op.p, sent: { ...mark, ...(flags ? { flags } : {}) }, marked: op.p.marked ?? false };
                    this.queue.persistPayload(op);
                  }
                }),
              beforeRemove: (items) =>
                this.queue.atomic(() => {
                  for (const { op } of items) {
                    if (op.p.sent || op.p.half) continue;
                    op.p = { ...op.p, half: true };
                    this.queue.persistPayload(op);
                  }
                }),
              isOurs: ({ op }) => op.p.marked ?? (op.p.sent !== undefined || op.p.half === true),
              setOurs: (items, marked) =>
                this.queue.atomic(() => {
                  for (const { op } of items) {
                    op.p = { ...op.p, marked };
                    this.queue.persistPayload(op);
                  }
                }),
              nowFlags: ({ op }, flags) => {
                const note = copyNotes.get(op);
                const mark = note === undefined ? null : readNote<Mark>(this.ctx.db, note);
                if (mark) writeNote(this.ctx.db, note!, { ...mark, flags });
                if (!op.p.sent) return;
                op.p = { ...op.p, sent: { ...op.p.sent, flags } };
                this.queue.persistPayload(op);
              },
            }),
          ),
        ),
      );
    } catch (e) {
      const err = reasonOf(e);
      if (shouldKeep(err, ops)) {
        return this.later(ops, err);
      }
      this.ctx.log.warn({ code: err.code, ops: ops.length, reason: err.details ?? err.message }, 'a move failed for good');
      this.settleMoves(
        accountId,
        { src, dest },
        ops.map((op) => ({
          op,
          // Not known what became of a move that was sent: read both folders again.
          out: op.p.sent ? { is: 'moved', uid: null, was: null } : { is: 'home', uid: op.p.origUid, why: 'refused', error: err },
        })),
        p.srcUv,
        null,
      );
      if (src) this.fetchAgain(src, null);
      return 'done';
    }
    const over: { op: MoveOp; out: MoveOutcome }[] = [];
    const later: { op: MoveOp; error: AppError }[] = [];
    for (const [{ op }, out] of res.of) {
      if (out.is === 'later') later.push({ op, error: out.error });
      else over.push({ op, out });
      const note = copyNotes.get(op);
      if (note && (out.is === 'moved' || out.is === 'gone')) writeNote(this.ctx.db, note, null);
    }
    this.settleMoves(accountId, { src, dest }, over, res.srcUv, res.destUv, res.rebuilt);
    if (later.length === 0) return 'done';
    // The server said no, for now: nothing was moved, so these are waiting moves again.
    this.queue.atomic(() => {
      for (const { op } of later) {
        this.showCopy(op.p);
        const { sent: _, half: _h, ...rest } = op.p;
        op.p = rest;
        this.queue.persistPayload(op);
      }
    });
    return this.later(later.map((l) => l.op), later[0]!.error);
  }

  /** The result of these moves is known: the rows, the moves behind them and the History follow it. */
  private settleMoves(
    accountId: string,
    at: { src: FolderRow | null; dest: FolderRow | null },
    list: readonly { op: MoveOp; out: MoveOutcome }[],
    srcUv: number | null,
    destUv: number | null,
    rebuilt = false,
  ): void {
    if (list.length === 0) return;
    // (A folder can be deleted here while the server is at work: its path was written down then.)
    const { srcPath, destPath } = list[0]!.op.p;
    const src = at.src && srcPath === undefined ? this.ctx.folders.row(at.src.id) : null;
    const dest = at.dest && destPath === undefined ? this.ctx.folders.row(at.dest.id) : null;
    const touched = new Set<FolderId>();
    if (src) touched.add(src.id);
    if (dest) touched.add(dest.id);
    const removed: MessageId[] = [];
    const updated: MessageId[] = [];
    const refused: MessageId[] = [];
    /** Refused, and a copy was made all the same. */
    const twice: MessageId[] = [];
    /** Of those that have no row any more when the user is told. */
    const subjects: Record<MessageId, string> = {};
    let error: AppError | undefined;
    let gone = 0;
    this.queue.atomic(() => {
      const undone: MovedMail[] = [];
      const notBack: (MovedMail & { gone: boolean })[] = [];
      /** The mail did not get to where this move takes it. */
      const didNotHappen = (op: MoveOp, isGone: boolean) => {
        const { key, date, size, logId, undo, undoOf } = op.p;
        if (undo && isGone) this.noteNotBack(op, 'gone');
        if (logId !== undefined) undone.push({ accountId, key, date, size, logId });
        if (undoOf !== undefined) notBack.push({ accountId, key, date, size, logId: undoOf, gone: isGone });
      };
      for (const { op, out: end } of list) {
        if (end.is === 'home' && end.why === 'refused' && end.copied && src && dest) this.noteCopy(op, src, srcUv, end.uid, dest, destUv, end.copied.uid);
        // An undo made the copy, and the first one stays as well: the mail is back. Another undo would make more copies.
        const copied = op.p.undo && end.is === 'home' && end.why === 'refused' ? end.copied : undefined;
        const out: MoveOutcome = copied ? { is: 'moved', uid: copied.uid, was: null } : end;
        const next = this.queue.behind(op);
        const found = this.rowOf(op.p);
        // (With a move behind it, the row is in the folder that one goes to.)
        const row = !next && found && (!dest || found.folder_id === dest.id) ? found : null;
        this.queue.remove(op);
        // Where is it? When the server did not tell, it is the mail like it that came since.
        const copy = out.is === 'moved' && out.uid === null && op.p.sent?.copy !== undefined ? op.p.sent : null;
        const to = out.is === 'moved' ? (copy?.copy ?? out.uid) : null;
        const toUv = copy ? copy.uv : destUv;
        this.showCopy(op.p, to);

        if (out.is === 'moved') {
          const copies = this.hiddenCopies(op.p).map((r) => r.id); // Gmail took it out of these too
          this.ctx.messages.deleteMany(copies);
          removed.push(...copies);
          if (src) this.forgetAt(src, out.was, srcUv, op.p, removed);
          if (copied && src) this.fetchAgain(src, { accountId, mid: op.p.mid, key: op.p.key, date: op.p.date, size: op.p.size });
          // (Not when the user moved it on, or when its folder is deleted next.)
          if (copied && !next && op.p.srcPath === undefined) this.noteNotBack(op, 'copied');
          if (next) this.tell(next, { srcFolderId: op.p.destFolderId, srcPath: op.p.destPath, origUid: to, srcUv: toUv });
          else if (row && dest) {
            this.placeAt(row, dest, to, toUv, removed);
            updated.push(row.id);
          }
          continue;
        }

        this.showCopies(op.p, touched);
        if (out.is === 'gone') {
          gone++;
          didNotHappen(op, true);
          for (let o = next; o; ) {
            const behind = this.queue.behind(o);
            didNotHappen(o, true);
            this.showCopies(o.p, touched);
            this.queue.remove(o);
            o = behind;
          }
          if (found && (next || row)) {
            touched.add(found.folder_id);
            this.ctx.messages.deleteById(found.id);
            removed.push(found.id);
          }
          continue;
        }

        // Still where it was.
        if (out.is !== 'home') continue;
        // (Its folder is not here now: what the user put on the mail comes back with it.)
        const marks = !next && row && !src ? this.marksOn(row, op.p.marks) : [];
        if (op.p.srcPath !== undefined) this.folderOps.keepFolder(accountId, op.p.srcPath, marks);
        const there = out.why === 'refused' && out.copied && dest ? out.error : null;
        if (there && dest) {
          this.fetchAgain(dest, { accountId, mid: op.p.mid, key: op.p.key, date: op.p.date, size: op.p.size });
          twice.push(op.p.msgId);
          error ??= there;
        }
        const here = { srcFolderId: op.p.srcFolderId, srcPath: op.p.srcPath, origUid: out.uid, srcUv, marks: op.p.marks };
        if (next && src && next.p.destPath === undefined && next.p.destFolderId === src.id) {
          // That is what the user wants: nothing to send.
          const behind = this.queue.behind(next);
          this.showCopies(next.p, touched);
          this.queue.remove(next);
          if (behind) this.tell(behind, here);
          else if (found?.folder_id === src.id) {
            this.placeBack(found, src, out.uid, srcUv, removed);
            this.showAgain(found);
            updated.push(found.id);
          }
          continue;
        }
        didNotHappen(op, false);
        if (next) {
          this.tell(next, here);
          continue;
        }
        if (src) for (const w of this.watchers) w(src, op.p.msgId);
        if (out.why === 'refused') {
          if (op.p.undo) this.noteNotBack(op, out.notSure ? 'maybe' : 'refused');
          if (!there) refused.push(op.p.msgId);
          error ??= out.error;
        }
        if (!found && src) this.fetchAgain(src, { accountId, mid: op.p.mid, key: op.p.key, date: op.p.date, size: op.p.size });
        if (!row) {
          if (src) this.folderOps.emptyOnlyHidden(accountId, src.id);
          continue;
        }
        // It was to be deleted for good after the move: that does not happen either.
        this.queue.removeMany(this.queue.waiting(accountId, row.id, 'delete'));
        if (!src) {
          // Its folder is not here now: it comes back with the folder.
          subjects[row.id] = row.subject;
          this.ctx.messages.deleteById(row.id);
          removed.push(row.id);
          continue;
        }
        if (out.why === 'flagged') this.ctx.messages.setFlagColumn([row.id], 'flag_flagged', true);
        this.placeBack(row, src, out.uid, srcUv, removed, op.p.marks);
        this.markAgain(row, op.p);
        this.showAgain(row);
        updated.push(row.id);
      }
      if (undone.length > 0) this.watcher?.refused(undone);
      if (notBack.length > 0) this.watcher?.notRestored(notBack);
    });
    for (const f of touched) this.ctx.folders.recomputeCounts(f);
    const away = new Set(removed);
    this.ctx.hub.changed({ folderIds: [...touched], updated: updated.filter((id) => !away.has(id)), removed });
    if (gone > 0) this.ctx.hub.emit({ type: 'pending:dropped', accountId, count: gone, reason: rebuilt ? 'uidvalidity' : 'gone' });
    const kind = dest?.role === 'trash' ? 'delete' : 'move';
    if (error && refused.length > 0) this.ctx.hub.emit({ type: 'action:failed', messageIds: refused, error, accountId, kind, subjects });
    if (error && dest && twice.length > 0) this.ctx.hub.emit({ type: 'action:failed', messageIds: twice, error, accountId, kind, copyIn: dest.id });
  }

  /** This mail is in both folders now: a move from one of them to the other makes no more copies. */
  private noteCopy(op: MoveOp, src: FolderRow, srcUv: number | null, uid: number | null, dest: FolderRow, destUv: number | null, copy: number | null): void {
    const { sent } = op.p; // (none: it is the copy that was made before)
    const flags = sent?.flags ? { flags: sent.flags } : {};
    if (sent && uid !== null) writeNote(this.ctx.db, copyKey(op.p, src, uid, srcUv, dest), { uv: sent.uv, next: sent.next, ...flags });
    if (copy !== null && uid !== null) writeNote(this.ctx.db, copyKey(op.p, dest, copy, destUv, src), { uv: srcUv, next: uid, ...flags });
  }

  /** The move in front is over: this one starts where the mail is now. (`marks`: when it did not leave its folder.) */
  private tell(op: MoveOp, at: Pick<MovePayload, 'srcFolderId' | 'srcPath' | 'origUid' | 'srcUv' | 'marks'>): void {
    const { after: _a, srcPath: _p, half: _h, marks: own, ...rest } = op.p;
    const { srcPath, marks = 'marks' in at ? undefined : own, ...place } = at;
    op.p = { ...rest, ...place, ...(srcPath !== undefined ? { srcPath } : {}), ...(marks ? { marks } : {}) };
    this.queue.persistPayload(op);
  }

  /** A sync may have stored the mail in the folder it just left: remove that row, and only that mail. */
  private forgetAt(folder: FolderRow, uid: number | null, uv: number | null, mail: MovePayload, removed: MessageId[]): void {
    if (uid === null || this.ctx.folders.syncState(folder.id)?.uidvalidity !== uv) return;
    const id = this.ctx.messages.idAt(folder.id, uid);
    if (id === null || id === mail.msgId || !this.rowOf({ ...mail, msgId: id })) return;
    this.ctx.messages.deleteById(id);
    removed.push(id);
  }

  // ----- permanent delete -----

  private async execDeletes(accountId: string, ops: DeleteOp[]): Promise<Outcome> {
    // Gmail: deleting a message from a label folder only removes that label, the message stays in
    // All Mail. To really delete it, it goes to Trash first and is deleted there.
    const trash = this.isGmail(accountId) ? this.ctx.folders.rowByRole(accountId, 'trash') : null;
    for (const items of this.byFolder(accountId, ops)) {
      const { path, uv, folder } = items[0]!;
      if (trash && folder && folder.role !== 'trash' && folder.role !== 'junk') {
        this.toTrashFirst(accountId, trash, items);
        continue;
      }
      const fail = (list: typeof items, err: AppError): Outcome =>
        this.batchError(list.map((i) => i.op), err, list.map((i) => i.row.id), () => this.unhide(this.stillThere(list)));
      let unclear: number;
      let unsure: typeof items;
      try {
        ({ unclear, unsure } = await this.withRetry(() =>
          this.sessions.get(accountId).run('user', async (c) => {
            const found = await locate(c, path, uv, items.map((i) => ({ ...mailId(i.row), uid: i.uid, item: i })), true);
            if (found.wrong.length > 0 && folder) this.sessions.get(accountId).repairFolder(folder.id, found.wrong);
            const opAt = new Map([...found.at].map(([k, uid]) => [uid, k.item.op]));
            const ours: OurMarks = {
              has: (uid) => opAt.get(uid)!.p.marked === true,
              set: (uids, marked) =>
                this.queue.atomic(() => {
                  for (const op of uids.map((u) => opAt.get(u)!)) {
                    const { marked: _m, ...p } = op.p;
                    op.p = marked ? { ...p, marked } : p;
                    this.queue.persistPayload(op);
                  }
                }),
            };
            await deleteOrLeave(c, [...found.at.values()], ours, () => this.sendToUids(c, [...found.at.values()], 'delete', (set) => c.messageDelete(set, { uid: true })));
            return { unclear: found.unclear.length, unsure: [...found.unsure].map((k) => k.item) };
          }),
        ));
      } catch (e) {
        if (fail(items, reasonOf(e)) === 'stalled') return 'stalled';
        continue;
      }
      if (unsure.length > 0) fail(unsure, notToldError('delete'));
      const over = items.filter((i) => !unsure.includes(i));
      // Deleted (or it was gone already): either way the message is finished. What was not clear is in a folder that was
      // rebuilt: its next sync brings it back.
      this.dropOps(accountId, over.map((i) => i.op), over.map((i) => i.row.id), null);
      if (unclear > 0) this.ctx.hub.emit({ type: 'pending:dropped', accountId, count: unclear, reason: 'uidvalidity' });
      this.ctx.hub.touchCounts();
    }
    return 'done';
  }

  /** The delete of these did not happen: show them again. */
  private unhide(ids: MessageId[]): void {
    if (ids.length === 0) return;
    this.ctx.messages.setFlagColumn(ids, 'flag_deleted', false);
    const folderIds = [...new Set(ids.map((id) => this.ctx.messages.row(id)!.folder_id))];
    for (const f of folderIds) this.ctx.folders.recomputeCounts(f);
    this.ctx.hub.changed({ folderIds, added: ids });
  }

  /** Turn "delete for good" into a move to Trash and a delete behind it. The rows stay hidden. */
  private toTrashFirst(accountId: string, trash: FolderRow, items: Spot<DeleteOp>[]): void {
    this.queue.atomic(() => {
      for (const { op, row, uid, uv } of items) {
        const id = { msgId: row.id, ...remember(row) };
        this.queue.remove(op);
        this.ctx.messages.relocate(row.id, trash.id, -row.id);
        this.queue.addMove(accountId, { ...id, srcFolderId: row.folder_id, destFolderId: trash.id, origUid: uid, srcUv: uv });
      }
      for (const { row } of items) {
        this.queue.addDelete(accountId, { msgId: row.id, ...remember(row), folderId: trash.id, uv: null });
      }
    });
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
    // Not twice at the same time. What could not be brought back now can be tried again.
    this.undoStore.delete(token);
    const left = [...rec.entries];
    const keep = (entries: MoveEntry[]) => {
      // (A part that was sent already may have been refused in the meantime: `noteNotBack`.)
      const refused = this.undoStore.get(token)?.entries ?? [];
      if (entries.length > 0) this.undoStore.set(token, { ...rec, entries: [...refused, ...entries] });
    };
    let r: Awaited<ReturnType<ActionService['moveBack']>>;
    try {
      r = await this.moveBack(left, undefined, undefined, token);
    } catch (e) {
      keep(left);
      throw e;
    }
    const open = r.lost.filter((e) => e.unsure);
    keep(open);
    const gone = r.elsewhere.length + r.lost.length - open.length;
    const n = { gone, ...notYet(open) };
    // Nothing to do at all is not an error: the server had refused the move, or the user took them back.
    if (r.restored.length > 0 || (r.inPlace.length > 0 && gone + open.length === 0)) {
      return { restored: r.restored, asked: r.restored.length + gone + open.length, ...n };
    }
    if (open.length > 0) throw notBackNow(n, this.ctx.folders.row(open[0]!.destFolderId)?.name ?? 'the other folder');
    return { restored: [], asked: gone, ...n };
  }

  /**
   * Put moved messages back where they were, in parts, the newest first: what still waits in the queue
   * is cancelled from its end while the server works on its beginning. `left` is used up on the way, so after
   * an error it holds what is still to do.
   *   - A message that is somewhere else by now was moved again: it stays there (`elsewhere`).
   *   - It is already where it would go (the server refused the move, the user took it back): `inPlace`.
   *   - A row that is gone (the folder was rebuilt, an old mail) is looked for, on the server too.
   *   - `lost`: not in the folder it was moved to any more (or `unsure`: could not be looked for).
   * Every message ends in exactly one of these lists or in `restored`.
   * `inTx` runs in the transaction of every part with the entries that are back. `token`: of the undo, when the server
   * refuses the way back.
   */
  async moveBack(
    left: MoveEntry[],
    inTx?: (back: MoveEntry[]) => void,
    undoOf?: number,
    token?: string,
  ): Promise<MovedBack> {
    return this.turns.during(left.map((e) => e.accountId), () => this.putBack(left, inTx, undoOf, token));
  }

  private async putBack(left: MoveEntry[], inTx?: (back: MoveEntry[]) => void, undoOf?: number, token?: string): Promise<MovedBack> {
    // What was refused before in this pass is tried again now: only the new answer counts.
    const again = undoOf !== undefined ? `${CLEANUP_TOKEN}${undoOf}` : token;
    if (again !== undefined) for (const n of this.notBack.values()) n.refused.delete(again);
    const restored: MessageId[] = [];
    const inPlace: MoveEntry[] = [];
    const elsewhere: MoveEntry[] = [];
    const lost: MoveEntry[] = [];
    const mailAt = new Map(left.map((e) => [e.id, mailOf(e)]));
    const taken = new Set<MessageId>();
    let snoozed = false;
    const size = new PartSize();
    while (left.length > 0) {
      const part = left.slice(-size.n);
      for (const e of part) e.unsure = e.still = e.maybe = false;
      let open = part;
      for (let round = 0; open.length > 0; round++) {
        if (this.stopped) throw new AppException('CANCELLED', 'Letterdock is closing.');
        // What the server is doing right now is not known: wait, then look.
        await this.settle(open);
        const found = new Map<MessageId, MoveEntry>();
        const missing: MoveEntry[] = [];
        for (const e of open) {
          const row = this.rowOf({ msgId: e.id, ...mailOf(e) });
          if (!row) missing.push(e);
          else if (row.folder_id === e.destFolderId && row.flag_deleted === 0) found.set(row.id, e);
          else if (row.folder_id === this.targetOf(e)?.id && row.flag_deleted === 0) inPlace.push(e);
          else elsewhere.push(e);
        }
        for (const id of found.keys()) taken.add(id);
        for (const [id, e] of await this.findMoved(missing, mailAt, taken)) found.set(id, e);
        const have = new Set(found.values());
        for (const e of missing) {
          if (have.has(e)) continue;
          const target = e.unsure ? null : this.targetOf(e);
          const back = target && this.rowsLike(target.id, mailOf(e)).find((x) => x.flag_deleted === 0 && !taken.has(x.id));
          if (back) taken.add(back.id); // (one row stands for one message)
          (back ? inPlace : lost).push(e);
        }

        const byTarget = new Map<FolderId, MessageId[]>();
        for (const [id, e] of found) {
          const target = this.targetOf(e);
          if (!target) {
            e.unsure = e.still = true; // there is no folder to put it now
            lost.push(e);
            continue;
          }
          const list = byTarget.get(target.id);
          if (list) list.push(id);
          else byTarget.set(target.id, [id]);
        }
        open = [];
        for (const [destFolderId, ids] of byTarget) {
          const done = new Set<MessageId>();
          const { res, ms } = await this.applyPart(ids, { type: 'move', destFolderId }, {
            by: 'undo',
            ...(undoOf !== undefined ? { undoOf } : {}),
            accept: (row) => row.folder_id === found.get(row.id)!.destFolderId,
            inTx: (moved, back) => {
              for (const m of token === undefined ? [] : moved) {
                this.undoing.set(this.queue.lastMove(m.accountId, m.id)!, { token: token!, entry: found.get(m.id)! });
              }
              for (const id of [...moved.map((m) => m.id), ...back]) done.add(id);
              for (const id of done) {
                const e = found.get(id)!;
                if (destFolderId !== e.srcFolderId) continue;
                const until = e.snoozedUntil && e.snoozedUntil > this.ctx.now() ? e.snoozedUntil : null;
                if (until) snoozed = true;
                if (until || e.pinnedAt) this.ctx.messages.setMarks(id, e.pinnedAt ?? null, until);
              }
              inTx?.([...done].map((id) => found.get(id)!));
            },
          });
          restored.push(...done);
          size.took(ms, ids.length);
          const failed = new Set(res.failed.map((f) => f.id));
          for (const id of ids) {
            if (done.has(id)) continue;
            const e = found.get(id)!;
            // Something happened to it between the look and the change: look again.
            if (!failed.has(id) && round < 3) {
              taken.delete(id);
              open.push(e);
            } else {
              e.unsure = true;
              e.still = this.ctx.messages.row(id)?.folder_id === e.destFolderId;
              lost.push(e);
            }
          }
        }
      }
      left.length -= part.length;
      if (left.length > 0) await breathe();
    }
    if (snoozed) this.onSnoozeRestored?.();
    for (const e of lost) if (e.unsure) e.offline = !this.canRun(e.accountId);
    return { restored, inPlace, elsewhere, lost };
  }

  /** The folder a message goes back to: where it was, or the Inbox when that folder is gone. */
  private targetOf(e: MoveEntry): FolderRow | null {
    const id = e.srcFolderId;
    const f = e.restoreGen === undefined || this.ctx.folders.generation(id) === e.restoreGen ? this.ctx.folders.row(id) : null;
    if (f && f.account_id === e.accountId && f.selectable === 1) return f;
    return this.ctx.folders.rowByRole(e.accountId, 'inbox');
  }

  /**
   * Moved messages whose row is gone: look in the folder they were moved to, then sync that folder, then look
   * for them in all of it on the server. Two entries never get the same row, and a row that is remembered by
   * another entry for a mail that looks the same (`mailAt`) is left to that one.
   */
  private async findMoved(
    missing: MoveEntry[],
    mailAt: ReadonlyMap<MessageId, Remembered>,
    taken: Set<MessageId>,
  ): Promise<Map<MessageId, MoveEntry>> {
    const out = new Map<MessageId, MoveEntry>();
    if (missing.length === 0) return out;
    let open = missing;
    const look = () => {
      open = open.filter((e) => {
        const id = this.rowsLike(e.destFolderId, mailOf(e)).findLast(({ id: x, flag_deleted }) => {
          const other = x === e.id ? undefined : mailAt.get(x);
          return flag_deleted === 0 && !taken.has(x) && !(other && sameMail(other, mailOf(e)));
        })?.id;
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
      const folder = this.ctx.folders.row(folderId);
      const wanted = open.filter((e) => e.destFolderId === folderId);
      if (wanted.length === 0 || !folder) continue;
      if (this.isFolderPending(accountId, folderId)) {
        unsure();
        continue;
      }
      // Without a Message-ID and a date there is nothing to look for.
      for (const e of wanted) if (!e.messageIdHeader && e.dateMs === undefined) e.unsure = true;
      const mails = wanted.map((e): MailId => ({ accountId, ...mailOf(e), subject: e.subject }));
      await session
        .run('user', (c) => fetchMails(this.ctx, c, folder, mails))
        .then(({ unsure, alike }) =>
          mails.forEach((m, i) => {
            if (unsure.has(m) || alike.has(m)) wanted[i]!.unsure = true;
            wanted[i]!.maybe = alike.has(m);
          }),
        )
        .catch((e) => {
          unsure();
          this.ctx.log.info({ err: String((e as Error)?.message ?? e) }, 'undo: looking on the server failed');
        });
      look();
      for (const e of out.values()) e.unsure = false;
    }
    return out;
  }

  // ---------- bulk ----------

  async markAllRead(req: MarkAllReadReq): Promise<{ count: number }> {
    const ids = this.ctx.messages.unreadIds(req.scope);
    let count = 0;
    const size = new PartSize();
    for (const part of inParts(ids, size)) {
      const r = await this.applyPart(part, { type: 'markRead', read: true }, { by: 'app' });
      count += r.res.succeeded.length;
      size.took(r.ms, part.length);
      await breathe();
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
    const generation = this.ctx.folders.generation(folderId);
    const deleted = await this.destroy(folder, (f) => f.id === folderId, ({ back, came }) => {
      // (Its account was removed during the wait.)
      const fresh = this.ctx.folders.row(folderId);
      if (!fresh || this.ctx.folders.generation(folderId) !== generation) throw new AppException('NOT_FOUND', 'Folder not found.');
      return this.folderOps.emptyLocal(fresh, new Set([...back, ...came]));
    });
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
    this.atomic(() => this.repliedInDb(rowId, kind))?.();
  }

  atomic<T>(work: () => T): T {
    return this.queue.atomic(work);
  }

  /** The database part of `markReplied`, for `atomic`. The caller runs what it returns when that is committed (not before). */
  repliedInDb(rowId: MessageId, kind: 'answered' | 'forwarded'): (() => void) | undefined {
    const row = this.ctx.messages.row(rowId);
    if (!row) return undefined;
    // The local mark is the source of truth for the list (DESIGN-SPEC 3.16): a server that refuses
    // the flag (Gmail and custom keywords) never clears it. `.eml` file replies have no row: no mark.
    this.ctx.messages.setFlagColumn([rowId], kind === 'answered' ? 'flag_answered' : 'flag_forwarded', true);
    this.queue.addRaw(row.account_id, 'replied', {
      msgId: row.id,
      ...remember(row),
      folderId: row.folder_id,
      flag: kind === 'answered' ? '\\Answered' : '$Forwarded',
    });
    return () => {
      this.ctx.hub.changed({ folderIds: [row.folder_id], updated: [rowId] });
      this.kick(row.account_id);
    };
  }

  /** Set the Answered / Forwarded flag. Best effort: a final refusal just drops the mark. */
  private async execReplied(accountId: string, ops: RepliedOp[]): Promise<Outcome> {
    const op = ops[0]!;
    const s = this.spotOf(op);
    if (!s) {
      if (this.rowComes(op)) this.held.get(accountId)!.refuse(ops, op.id);
      else this.dropOps(accountId, ops, [], null);
      return 'done';
    }
    try {
      await this.withRetry(() =>
        this.sessions.get(accountId).run('user', async (c) => {
          const { at } = await locate(c, s.path, s.uv, [{ ...mailId(s.row), uid: s.uid }]);
          for (const uid of at.values()) this.requireOk(c, await c.messageFlagsAdd(String(uid), [op.p.flag], { uid: true }), 'change');
        }),
      );
    } catch (e) {
      const err = reasonOf(e);
      if (shouldKeep(err, ops)) {
        return this.later(ops, err);
      }
      this.ctx.log.debug({ code: err.code }, 'mark replied refused; dropped');
    }
    this.queue.removeMany(ops);
    return 'done';
  }
}
