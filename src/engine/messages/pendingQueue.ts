// The queue of changes that are done locally but not yet on the server (ARCHITECTURE 5.6).
//
// Every read / flag / move / delete is written here FIRST (table `pending_op`), then sent to the
// server by ActionService, which removes the entry when the server confirmed. If the PC is offline
// or the server is down, the entry simply stays: it survives an app restart and is sent in the
// original order when the account is back online.
//
// This file only holds the data and the merge rules. It does no network work.
import type { AppError } from '../../shared/ipc';
import type { Statement } from 'better-sqlite3';
import type { Db } from '../db/connection';
import { isDiskFull, noteDbError } from '../db/dbErrors';
import { toAppError } from '../../shared/errors';
import type { Mark } from '../imap/moveMails';
import type { HeldOps } from './heldOps';
import { sameMail, type Remembered } from './identity';

export type FlagColumn = 'flag_seen' | 'flag_flagged';

/**
 * The message a change is about: its row id, and what tells it from another mail, because SQLite uses the ids of
 * deleted rows again. (Ops of older versions have no date and size, or only the Message-ID.)
 */
export interface MailPayload extends Remembered {
  msgId: number;
}

/** Set a flag on one message. The message is found again by id when the op runs. */
export interface FlagPayload extends MailPayload {
  folderId: number;
  col: FlagColumn;
  value: boolean;
  /** Value before the first queued change = what the server still has. */
  prev: boolean;
}

/**
 * Move one message. The life of a move:
 *   waiting : nothing was sent. A new wish for the same mail replaces it, an undo cancels it.
 *   running : `inFlight`. Everybody waits until it is over and looks again.
 *   sent    : `sent` is written right before the command goes out. The server may have done it (the connection
 *             broke, the app crashed). It is never cancelled: what the user wants next is a second move behind it
 *             (`after`), and the first one, when its result is known, tells the second where the mail is.
 * It ends only with what the server says: moved, still there, or gone (imap/moveMails.ts).
 */
export interface MovePayload extends MailPayload {
  srcFolderId: number;
  destFolderId: number;
  /** Uid in the source folder on the SERVER. Null: not known (see `after`), the mail is looked for. */
  origUid: number | null;
  /** UIDVALIDITY of the source folder that `origUid` belongs to. */
  srcUv: number | null;
  /** The move in front of this one (`pending_op.id`): the mail is where that one leaves it. */
  after?: number;
  /**
   * The numbers of the target folder right before the command went out. `copy`: the uid there of a mail like this one
   * that came since. It is not shown while this waits: the row of this mail is shown there (`leaving`).
   */
  sent?: Mark & { copy?: number };
  /**
   * The copy was made before, and now the first one is taken away: on the server it can be marked as deleted already, so
   * this cannot be cancelled here any more.
   */
  half?: true;
  /** The first one was marked as deleted by us (imap/moveMails.ts, OurMarks). Not set: an older version did not write it down. */
  marked?: boolean;
  /**
   * Set when the folder is not on this PC any more: its path on the server. From then on the ids above mean
   * nothing (SQLite gives them to new folders).
   */
  srcPath?: string;
  destPath?: string;
  /**
   * Gmail, move to Trash: the rows of the same mail in other folders. They are hidden (`flag_deleted`) as
   * long as this waits, shown again when it is cancelled or refused, and removed when the server did it.
   */
  copies?: { id: number; key: string }[];
  /**
   * The pin and the snooze that this mail had in its source folder. They end with a move; when the move does not
   * happen, and the user did not take it back, the mail gets them again.
   */
  marks?: { pinnedAt: number | null; snoozedUntil: number | null };
  /** The clean-up that made this move (`cleanup_log.id`): a refused move is taken out of its History entry. */
  logId?: number;
  /** This move is an undo: the user was told "restored". */
  undo?: true;
  /** The clean-up that this move takes back. */
  undoOf?: number;
}

/** Delete one message for good. */
export interface DeletePayload extends MailPayload {
  folderId: number;
  uv: number | null;
  /** It was marked as deleted by us, and it is not known if it is gone (imap/moveMails.ts, OurMarks). */
  marked?: true;
}

/** Create a folder. The local row (`folderId`) already exists; `path` is what to create on the server. */
export interface FolderCreatePayload {
  folderId: number;
  path: string;
}

/** Rename a folder. `fromPath` is what the server has when this op runs, `toPath` the wanted path. */
export interface FolderRenamePayload {
  folderId: number;
  fromPath: string;
  toPath: string;
}

/** The mail of a folder that the user can know (imap/gapCheck.ts, knownMail). */
export interface KnownMail {
  /** From this UID on the folder is here. What is older was never downloaded: the user can know that, the app says so. */
  from: number;
  /** The mail that is here, or left out on purpose, as a UID set. */
  uids: string;
  /** The server did not give out these (a UID set): nobody has seen them, whatever their date is. */
  missed?: string;
  /** Set when it was never checked what is left out on purpose: that is then all mail older than this time. */
  since?: number;
}

/** Delete a folder. The local row is already gone; `path` is the folder on the server. */
export interface FolderDeletePayload {
  path: string;
  delimiter: string | null;
  /**
   * What the user could know of the folder when it was deleted. Any other mail in the folder on the server stops the
   * delete. Null: the folder was never read. (An older version did not write down `seen`, or `here`.)
   */
  seen?: {
    uv: number;
    next: number;
    /** From `next` on. */
    known: number[];
    /** Below `next`. */
    here?: KnownMail;
  } | null;
  /** A mail that should have left the folder is still in it: do not delete. */
  keep?: true;
  /** What the user had put on mail in it, for when the server does not delete it. */
  marks?: WaitingMark[];
}

/** Something that the user put on a mail whose row is gone for the moment. It is set when the mail is stored again. */
export type WaitingMark = { mail: Remembered } & (
  | { col: FlagColumn; value: boolean }
  | { flag: RepliedPayload['flag'] }
  | { pinnedAt: number | null; snoozedUntil: number | null }
);

/** Delete every message of a folder (Trash / Junk). The local rows are hidden until it ran. */
export interface FolderEmptyPayload {
  folderId: number;
  /** The rows that were hidden when the op was queued (they are removed when it ran). */
  ids: number[];
  /** Those of `ids` that were hidden before (marked as deleted by another program): they stay hidden when it is refused. */
  were?: number[];
  /** The folder as it was then: mail that comes later (from `next` on) is not deleted, except these rows. */
  uv?: number | null;
  next?: number | null;
  /** Those that were marked as deleted by us, as a UID set (imap/moveMails.ts, OurMarks), in the folder with this UIDVALIDITY. */
  marked?: { uv: number; uids: string };
}

/** Set the Answered or Forwarded flag on the source of a reply or forward. Best effort. */
export interface RepliedPayload extends MailPayload {
  folderId: number;
  flag: '\\Answered' | '$Forwarded';
}

interface Base {
  id: number;
  accountId: string;
  createdAt: number;
  /** Failed tries of any kind (spaces the retries out). */
  attempts: number;
  /**
   * Failed tries with an UNKNOWN error since the app started. Only these can end in a revert. A server
   * that cannot be reached, or a timeout, never counts, however often it happens.
   */
  unknownTries: number;
  lastError: string | null;
  /** Being sent to the server right now. Never changed or merged while true. */
  inFlight: boolean;
  /** It was sent before (or perhaps: before a restart), and the server may have done it although nobody heard so. */
  maybeDone: boolean;
}
export type FlagOp = Base & { kind: 'flag'; p: FlagPayload };
export type MoveOp = Base & { kind: 'move'; p: MovePayload };
export type DeleteOp = Base & { kind: 'delete'; p: DeletePayload };
export type FolderCreateOp = Base & { kind: 'folderCreate'; p: FolderCreatePayload };
export type FolderRenameOp = Base & { kind: 'folderRename'; p: FolderRenamePayload };
export type FolderDeleteOp = Base & { kind: 'folderDelete'; p: FolderDeletePayload };
export type FolderEmptyOp = Base & { kind: 'folderEmpty'; p: FolderEmptyPayload };
export type RepliedOp = Base & { kind: 'replied'; p: RepliedPayload };
export type FolderOp = FolderCreateOp | FolderRenameOp | FolderDeleteOp | FolderEmptyOp;
export type PendingOp = FlagOp | MoveOp | DeleteOp | RepliedOp | FolderOp;

const KINDS = new Set<string>([
  'flag',
  'move',
  'delete',
  'replied',
  'folderCreate',
  'folderRename',
  'folderDelete',
  'folderEmpty',
]);

export function isFolderOp(o: PendingOp): o is FolderOp {
  return o.kind.startsWith('folder');
}

/** The message an op is about (folder ops have none). */
function msgIdOf(o: PendingOp): number | null {
  switch (o.kind) {
    case 'flag':
    case 'move':
    case 'delete':
    case 'replied':
      return o.p.msgId;
    default:
      return null;
  }
}

const MAX_BATCH = 500;

/** Errors that mean "the user must fix something": keep the changes and wait, never revert. */
const WAIT_CODES = new Set(['AUTH_FAILED', 'OAUTH_REAUTH_REQUIRED', 'OAUTH_NOT_CONFIGURED', 'TLS_ERROR']);
/** An unknown (INTERNAL) error that keeps coming back is treated as final after this many tries. */
const MAX_UNKNOWN_TRIES = 6;

/** A failed send: keep the changes and try again later (true), or is the refusal final (false)? */
export function shouldKeep(err: AppError, ops: readonly { unknownTries: number }[]): boolean {
  return (
    WAIT_CODES.has(err.code) ||
    (err.retryable && !(err.code === 'INTERNAL' && ops.some((o) => o.unknownTries + 1 >= MAX_UNKNOWN_TRIES)))
  );
}

/** Why a command failed. Not that our disk is full: the server has nothing to do with that, so it goes on to the queue. */
export function reasonOf(e: unknown): AppError {
  if (isDiskFull(e)) throw e;
  return toAppError(e);
}

export class PendingQueue {
  /** Oldest first: the row ids only grow, so every list is sorted by `id`. */
  private ops = new Map<string, PendingOp[]>();
  /** The same ops by message id, so a look-up does not walk through 50,000 waiting moves. */
  private byMsg = new Map<string, Map<number, PendingOp[]>>();
  /** Accounts that changed inside `atomic()`; null outside of it. */
  private dirty: Set<string> | null = null;
  /** What `atomic()` took out: when it fails, the same objects come back (the one that is being sent counts its tries). */
  private out: PendingOp[] = [];

  constructor(
    private readonly db: Db,
    private readonly now: () => number,
    private readonly onChange: (accountId: string) => void = () => undefined,
  ) {
    this.load();
  }

  /** `known`: op objects that may be in use (being sent); they are kept, with the payload of the table. */
  private load(known?: ReadonlyMap<number, PendingOp>): void {
    const rows = this.db
      .prepare(
        'SELECT id, account_id, kind, payload_json, created_at, attempts, last_error FROM pending_op ORDER BY id',
      )
      .all() as {
      id: number;
      account_id: string;
      kind: string;
      payload_json: string;
      created_at: number;
      attempts: number;
      last_error: string | null;
    }[];
    const del = this.db.prepare('DELETE FROM pending_op WHERE id = ?');
    for (const r of rows) {
      let p: unknown;
      try {
        p = JSON.parse(r.payload_json);
      } catch {
        p = null;
      }
      if (!p || !KINDS.has(r.kind)) {
        del.run(r.id); // unreadable leftover (older version): drop it
        continue;
      }
      const old = known?.get(r.id);
      if (old && old.accountId === r.account_id && old.kind === r.kind) {
        (old as { p: unknown }).p = p;
        this.push(old);
        continue;
      }
      this.push({
        id: r.id,
        accountId: r.account_id,
        kind: r.kind,
        p,
        createdAt: r.created_at,
        attempts: r.attempts,
        unknownTries: 0,
        lastError: r.last_error,
        inFlight: false,
        maybeDone: true,
      } as PendingOp);
    }
  }

  private push(op: PendingOp): void {
    this.list(op.accountId).push(op);
    const m = msgIdOf(op);
    if (m === null) return;
    let idx = this.byMsg.get(op.accountId);
    if (!idx) this.byMsg.set(op.accountId, (idx = new Map()));
    const same = idx.get(m);
    if (same) same.push(op);
    else idx.set(m, [op]);
  }

  /** The waiting and running ops about one message, oldest first. */
  private about(accountId: string, msgId: number): readonly PendingOp[] {
    return this.byMsg.get(accountId)?.get(msgId) ?? [];
  }

  /**
   * Change the database and this queue together: all of it, or nothing. One "changed" per account at the
   * end instead of one per op.
   */
  atomic<T>(fn: () => T): T {
    if (this.dirty) return this.db.transaction(fn)();
    const dirty = (this.dirty = new Set<string>());
    try {
      return this.db.transaction(fn)();
    } catch (e) {
      // The table went back to what it was: so does the list in memory.
      const known = new Map<number, PendingOp>();
      for (const o of this.out) known.set(o.id, o);
      for (const l of this.ops.values()) for (const o of l) known.set(o.id, o);
      this.ops.clear();
      this.byMsg.clear();
      this.load(known);
      throw e;
    } finally {
      this.dirty = null;
      this.out = [];
      for (const a of dirty) this.onChange(a);
    }
  }

  private changed(accountId: string): void {
    if (this.dirty) this.dirty.add(accountId);
    else this.onChange(accountId);
  }

  // ---------- reading ----------

  /** The live list of an account (oldest first). Do not change it from outside. */
  private list(accountId: string): PendingOp[] {
    let l = this.ops.get(accountId);
    if (!l) {
      l = [];
      this.ops.set(accountId, l);
    }
    return l;
  }

  forAccount(accountId: string): readonly PendingOp[] {
    return this.ops.get(accountId) ?? [];
  }

  /** The moves of every account. */
  *moveOps(): Iterable<MoveOp> {
    for (const l of this.ops.values()) for (const o of l) if (o.kind === 'move') yield o;
  }

  count(accountId: string): number {
    return this.ops.get(accountId)?.length ?? 0;
  }

  /** Accounts that have queued changes. */
  accountsWithOps(): string[] {
    return [...this.ops.entries()].filter(([, l]) => l.length > 0).map(([a]) => a);
  }

  /**
   * Message ids whose flags are ahead of the server (a sync must not overwrite them): a queued flag
   * change, a queued delete, the hidden copies of a mail that moves to Trash, and what Empty Trash hid.
   */
  messageIdsWithFlagOps(accountId: string): Set<number> {
    const s = new Set<number>();
    for (const op of this.ops.get(accountId) ?? []) {
      if (op.kind === 'flag' || op.kind === 'delete') s.add(op.p.msgId);
      else if (op.kind === 'move') for (const c of op.p.copies ?? []) s.add(c.id);
      else if (op.kind === 'folderEmpty') for (const id of op.p.ids) s.add(id);
    }
    return s;
  }

  private moves(accountId: string, msgId: number, who?: Remembered): MoveOp[] {
    return this.about(accountId, msgId).filter((o): o is MoveOp => o.kind === 'move' && (!who || sameMail(o.p, who)));
  }

  /** The first move of this message: where the mail is on the server until that one ran. */
  firstMove(accountId: string, msgId: number, who?: Remembered): MoveOp | undefined {
    return this.moves(accountId, msgId, who)[0];
  }

  /** The last one: what the user wants. */
  lastMove(accountId: string, msgId: number, who?: Remembered): MoveOp | undefined {
    return this.moves(accountId, msgId, who).at(-1);
  }

  /** The move that waits for the result of this one. */
  behind(op: MoveOp): MoveOp | undefined {
    return this.moves(op.accountId, op.p.msgId).find((o) => o.p.after === op.id);
  }

  /** The star, read and "answered" changes of this message that are not over yet. */
  flagChanges(accountId: string, msgId: number, who: Remembered): (FlagOp | RepliedOp)[] {
    return this.about(accountId, msgId).filter((o): o is FlagOp | RepliedOp => (o.kind === 'flag' || o.kind === 'replied') && sameMail(o.p, who));
  }

  /** Waiting changes of one kind about this message. */
  waiting<K extends 'delete' | 'flag'>(accountId: string, msgId: number, kind: K): Extract<PendingOp, { kind: K }>[] {
    return this.about(accountId, msgId).filter((o): o is Extract<PendingOp, { kind: K }> => o.kind === kind && !o.inFlight);
  }

  /**
   * The path the SERVER has for a local folder path right now. A folder renamed on this PC keeps
   * its old name on the server until the rename op ran, and ops queued before that rename must
   * still use the old name. Waiting renames are undone, newest first.
   */
  serverPath(accountId: string, path: string, delimiter: string | null): string {
    return walkBack(this.folderOps(accountId), path, delimiter).path;
  }

  hasInFlight(accountId: string, msgIds: number[]): boolean {
    if (!this.byMsg.has(accountId)) return false;
    return msgIds.some((id) => this.about(accountId, id).some((o) => o.inFlight));
  }

  // ---------- adding (with merging) ----------

  /**
   * Queue "set flag". An earlier waiting change of the same flag on the same message is merged:
   * - back to what the server has            -> both disappear ("cancelled")
   * - another value                          -> the waiting op takes the new value ("merged")
   */
  addFlag(accountId: string, p: FlagPayload): 'added' | 'merged' | 'cancelled' {
    const same = this.about(accountId, p.msgId).find(
      (o): o is FlagOp => o.kind === 'flag' && !o.inFlight && o.p.col === p.col && sameMail(o.p, p),
    );
    if (same) {
      if (same.p.prev === p.value && !same.maybeDone) {
        this.remove(same);
        return 'cancelled';
      }
      same.p = { ...same.p, value: p.value, folderId: p.folderId };
      this.persistPayload(same);
      this.changed(accountId);
      return 'merged';
    }
    this.insert(accountId, 'flag', p);
    return 'added';
  }

  addMove(accountId: string, p: MovePayload): MoveOp {
    return this.insert(accountId, 'move', p) as MoveOp;
  }

  /** Queue "delete for good". Waiting flag changes of that message are pointless now: drop them. */
  addDelete(accountId: string, p: DeletePayload): DeleteOp {
    const stale = this.about(accountId, p.msgId).filter((o) => o.kind === 'flag' && !o.inFlight && sameMail(o.p, p));
    for (const o of stale) this.removeQuiet(o);
    const op = this.insert(accountId, 'delete', p) as DeleteOp;
    return op;
  }

  /** Queue a folder change or a "replied" mark. Merging is done by the caller (FolderOps). */
  addRaw<K extends 'folderCreate' | 'folderRename' | 'folderDelete' | 'folderEmpty' | 'replied'>(
    accountId: string,
    kind: K,
    p: Extract<PendingOp, { kind: K }>['p'],
  ): Extract<PendingOp, { kind: K }> {
    return this.insert(accountId, kind, p) as Extract<PendingOp, { kind: K }>;
  }

  /** Waiting folder ops (not started), oldest first. */
  folderOps(accountId: string): FolderOp[] {
    return (this.ops.get(accountId) ?? []).filter((o): o is FolderOp => isFolderOp(o));
  }

  private insertStmt?: Statement;
  private deleteStmt?: Statement;

  private insert(accountId: string, kind: PendingOp['kind'], p: PendingOp['p']): PendingOp {
    const createdAt = this.now();
    this.insertStmt ??= this.db.prepare(
      'INSERT INTO pending_op (account_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)',
    );
    const res = this.insertStmt.run(accountId, kind, JSON.stringify(p), createdAt);
    const op = {
      id: Number(res.lastInsertRowid),
      accountId,
      kind,
      p,
      createdAt,
      attempts: 0,
      unknownTries: 0,
      lastError: null,
      inFlight: false,
      maybeDone: false,
    } as PendingOp;
    this.push(op);
    this.changed(accountId);
    return op;
  }

  // ---------- changing ----------

  /** Save a changed payload (e.g. a move whose destination was changed before it ran). */
  persistPayload(op: PendingOp): void {
    this.payloadStmt ??= this.db.prepare('UPDATE pending_op SET payload_json = ? WHERE id = ?');
    this.payloadStmt.run(JSON.stringify(op.p), op.id);
  }
  private payloadStmt?: Statement;

  private removeQuiet(op: PendingOp): void {
    const l = this.ops.get(op.accountId);
    if (!l) return;
    let lo = 0;
    let hi = l.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (l[mid]!.id < op.id) lo = mid + 1;
      else hi = mid;
    }
    if (l[lo] !== op) return; // removed before: its number may belong to another op by now
    l.splice(lo, 1);
    if (this.dirty) this.out.push(op);
    this.deleteStmt ??= this.db.prepare('DELETE FROM pending_op WHERE id = ?');
    this.deleteStmt.run(op.id);
    const m = msgIdOf(op);
    const idx = this.byMsg.get(op.accountId);
    if (m === null || !idx) return;
    const rest = (idx.get(m) ?? []).filter((o) => o !== op);
    if (rest.length > 0) idx.set(m, rest);
    else idx.delete(m);
  }

  remove(op: PendingOp): void {
    if (!this.dirty) return this.removeMany([op]);
    this.removeQuiet(op);
    this.changed(op.accountId);
  }

  removeMany(ops: readonly PendingOp[]): void {
    if (ops.length === 0) return;
    // (When the disk is full, they must stay in the list too.)
    this.atomic(() => {
      for (const o of ops) this.removeQuiet(o);
      for (const a of new Set(ops.map((o) => o.accountId))) this.changed(a);
    });
  }

  setInFlight(ops: readonly PendingOp[], value: boolean): void {
    for (const o of ops) {
      o.inFlight = value;
      o.maybeDone ||= value;
    }
  }

  /** A try failed for a temporary reason: count it and keep the op. */
  noteFailure(ops: readonly PendingOp[], message: string, code?: AppError['code']): void {
    for (const o of ops) {
      o.attempts += 1;
      if (code === 'INTERNAL') o.unknownTries += 1;
      o.lastError = message;
    }
    try {
      const upd = this.db.prepare('UPDATE pending_op SET attempts = ?, last_error = ? WHERE id = ?');
      for (const o of ops) upd.run(o.attempts, message, o.id);
    } catch (e) {
      // (The disk can be full, and that can be why it failed.) The next try must be planned all the same: the numbers
      // in memory are enough for that.
      noteDbError(e);
    }
  }

  /** The row of this message is in this folder now: that is where a change that waits looks for it. */
  flagsFollow(accountId: string, msgId: number, who: Remembered, folderId: number): void {
    for (const o of this.flagChanges(accountId, msgId, who)) {
      if (o.inFlight || o.p.folderId === folderId) continue;
      (o as { p: MailPayload & { folderId: number } }).p = { ...o.p, folderId };
      this.persistPayload(o);
    }
  }

  /** Forget everything of an account (the account was removed; the table rows cascade away). */
  dropAccount(accountId: string): void {
    this.ops.delete(accountId);
    this.byMsg.delete(accountId);
  }

  // ---------- batching ----------

  /**
   * The next group of ops to send together: the first op that is not running plus the ops right
   * behind it that can share one server command. Order is never changed, but what has to wait (`held`)
   * is passed over, with everything that depends on it.
   */
  nextBatch(accountId: string, held?: HeldOps): PendingOp[] {
    const l = this.ops.get(accountId) ?? [];
    const batch: PendingOp[] = [];
    for (let i = 0; i < l.length && batch.length < MAX_BATCH; i++) {
      const o = l[i]!;
      if (held?.any && held.waits(o)) continue;
      if (o.inFlight || (batch.length > 0 && !sameBatch(batch[0]!, o))) break;
      batch.push(o);
    }
    return batch;
  }
}

/** What the folder with this path is called before these changes. `made`: one of them creates it. */
function walkBack(ops: readonly FolderOp[], path: string, delimiter: string | null): { path: string; made: boolean } {
  let cur = path;
  for (let i = ops.length - 1; i >= 0; i--) {
    const o = ops[i]!;
    if (o.kind === 'folderCreate' && o.p.path === cur) return { path: cur, made: true }; // what had this name before was another folder
    if (o.kind !== 'folderRename') continue;
    const { fromPath, toPath } = o.p;
    if (cur === toPath) cur = fromPath;
    else if (delimiter && cur.startsWith(toPath + delimiter)) {
      cur = fromPath + cur.slice(toPath.length);
    }
  }
  return { path: cur, made: false };
}

/** The same; null: these changes create it. */
export function pathBefore(ops: readonly FolderOp[], path: string, delimiter: string | null): string | null {
  const r = walkBack(ops, path, delimiter);
  return r.made ? null : r.path;
}

function sameBatch(a: PendingOp, b: PendingOp): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'flag': {
      const x = b as FlagOp;
      return a.p.col === x.p.col && a.p.value === x.p.value;
    }
    case 'move': {
      const x = b as MoveOp;
      return (
        a.p.srcFolderId === x.p.srcFolderId &&
        a.p.destFolderId === x.p.destFolderId &&
        a.p.srcUv === x.p.srcUv &&
        a.p.srcPath === x.p.srcPath &&
        a.p.destPath === x.p.destPath &&
        a.p.sent?.uv === x.p.sent?.uv &&
        a.p.sent?.next === x.p.sent?.next &&
        a.p.after === undefined &&
        x.p.after === undefined
      );
    }
    case 'delete':
      return true;
    default:
      return false; // folder changes and "replied" marks are sent one at a time
  }
}
