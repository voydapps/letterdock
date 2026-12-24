// Folder changes in the offline queue (ARCHITECTURE 5.6): create, rename, delete, empty.
//
// Like message actions, a folder change is done on this PC at once (optimistic) and written to the
// pending queue; the server follows in order when the account is online. This file holds
//   - the local half (change the database, queue the op, merge it with waiting ops),
//   - the server half (send one op, handle conflicts),
//   - `project`: the folder list from the server with the waiting changes applied, so that a folder
//     refresh cannot undo them.
//
// Rules that keep this simple:
//   - A local folder keeps its row id for its whole life. Ops and moves refer to the id, so a move
//     into a folder that is still only local is sent after the create (queue order) and uses the
//     real path then.
//   - A folder is "pending" while a create or rename op for it waits.
//   - Ops carry the path the SERVER has when the op runs (`fromPath`, `path`).
//   - A new op is merged into the newest waiting folder op only (so order never changes).
import type { ImapFlow, SearchObject } from 'imapflow';
import type { AppError, FolderId, FolderRole, MessageId } from '../../shared/ipc';
import { AppException } from '../../shared/errors';
import type { EngineContext } from '../context';
import { moveNotesAt } from '../db/folderNotes';
import type { FolderRow, ListedFolder } from '../db/repos/folderRepo';
import { hasUnknown, knownMail, uidsOf } from '../imap/gapCheck';
import { deleteOrLeave, lookAt, type OurMarks } from '../imap/moveMails';
import type { SessionManager } from '../imap/sessionManager';
import { mailId } from '../messages/identity';
import { chunk, toSequenceSet } from '../imap/syncDiff';
import {
  pathBefore,
  reasonOf,
  shouldKeep,
  type FolderCreateOp,
  type FolderDeleteOp,
  type FolderEmptyOp,
  type FolderOp,
  type FolderRenameOp,
  type KnownMail,
  type PendingQueue,
  type WaitingMark,
} from '../messages/pendingQueue';

export type FolderOutcome = 'done' | 'stalled';

/** What FolderOps needs from the action service. */
export interface FolderOpsHost {
  withRetry<T>(fn: () => Promise<T>): Promise<T>;
  /** The folder is going away: put mail back that is on its way into it, and let moves out of it remember the path. */
  leaveFolder(folder: FolderRow): FolderId | null;
  /** The mail of this folder is about to be removed here: what the user put on it. Waiting changes leave the queue. */
  takeMarks(folder: FolderRow): WaitingMark[];
  /** The folder with this path comes back: its mail gets these. Null: it is gone for good. */
  keepMarks(accountId: string, path: string, marks: readonly WaitingMark[] | null): void;
  /** Keep this change for later: 'done' = go on with the others, 'stalled' = everything waits. */
  later(ops: readonly FolderOp[], err: AppError): FolderOutcome;
  /** `requireOk` of the action service: a `false` answer from imapflow becomes an error. */
  requireOk(c: unknown, result: unknown, what: string): void;
  kick(accountId: string): void;
}

/** A change that is refused only in words, without a code, waits this long. Then it is taken back. */
const WORDS_WAIT_MS = 10 * 60_000;

/**
 * Does this refusal of a folder change pass? A change that waits holds up every other folder change, so only clear
 * answers count: "too many folders" does not pass, "too many requests" does. `names`: of the folder. The answer may
 * repeat them, and they say nothing about the refusal.
 */
function isNotNow(text: string, names: readonly string[]): 'code' | 'words' | null {
  const code = /^\[([A-Z-]+)/i.exec(text)?.[1]?.toUpperCase() ?? '';
  if (/^(INUSE|UNAVAILABLE|TRYAGAIN|SERVERBUG|THROTTLED)$/.test(code)) return 'code';
  if (code !== '' && code !== 'LIMIT') return null;
  let said = text;
  for (const n of names) {
    const name = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (n !== '') said = said.replace(new RegExp(`(?<![\\p{L}\\p{N}])${name}(?![\\p{L}\\p{N}])`, 'giu'), '');
  }
  const passes = /too many (\w+ ){0,2}(requests|commands|operations|connections)|rate.?limit|throttl|(try|retry)( again)? (later|in )|temporarily|temporary (error|failure|problem)|(server|system|mailbox|is|too) busy\b|(server|service) (is )?unavailable/i.test(said);
  return passes ? 'words' : null;
}

const leafOf = (path: string, delimiter: string | null): string =>
  delimiter && path.includes(delimiter) ? path.slice(path.lastIndexOf(delimiter) + delimiter.length) : path;

/** What the path is after `from` was renamed to `to`. */
const renamed = (path: string, from: string, to: string, delimiter: string | null): string =>
  path === from ? to : delimiter && path.startsWith(from + delimiter) ? to + path.slice(from.length) : path;

/** `path` is this folder, or in it. */
const within = (path: string, folder: string, delimiter: string | null): boolean =>
  path === folder || (delimiter !== null && path.startsWith(folder + delimiter));

const parentPath = (path: string, delimiter: string | null): string | null => {
  if (!delimiter) return null;
  const i = path.lastIndexOf(delimiter);
  return i > 0 ? path.slice(0, i) : null;
};

/** Empty was pressed for other mail than the server has there now. */
const folderChanged = () => new AppException('SERVER_REJECTED', 'The folder changed on the server. Look at it, then empty it again.');

/** Why a folder was not deleted on the server although the user asked for it. */
const NOT_EMPTY = { code: 'SERVER_REJECTED' as const, details: 'folder not empty' };
/** It cannot be found out if the folder holds mail that the user has not seen. */
const NOT_CHECKED = { code: 'SERVER_REJECTED' as const, details: 'folder not checked' };

const NS_KEY = (accountId: string) => `nsprefix:${accountId}`;

export class FolderOps {
  /** Counts finished folder ops per account (see PendingOpsApi.folderGen). */
  private gens = new Map<string, number>();
  /** The last final refusal per folder, for the call that is waiting for the result. */
  private errors = new Map<string, AppError>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
    private readonly queue: PendingQueue,
    private readonly host: FolderOpsHost,
  ) {}

  // ---------- small helpers ----------

  gen(accountId: string): number {
    return this.gens.get(accountId) ?? 0;
  }

  private bump(accountId: string): void {
    this.gens.set(accountId, this.gen(accountId) + 1);
  }

  /** The error that made the server refuse this op for good (read once). A new change of the folder forgets it. */
  takeError(key: string | number): AppError | undefined {
    const k = String(key);
    const e = this.errors.get(k);
    this.errors.delete(k);
    return e;
  }

  private waitingCreate(accountId: string, folderId: FolderId): FolderCreateOp | undefined {
    return this.queue
      .folderOps(accountId)
      .find((o): o is FolderCreateOp => o.kind === 'folderCreate' && o.p.folderId === folderId);
  }

  /** Created or renamed here, not yet on the server. */
  isPending(accountId: string, folderId: FolderId): boolean {
    return this.queue
      .folderOps(accountId)
      .some((o) => (o.kind === 'folderCreate' || o.kind === 'folderRename') && o.p.folderId === folderId);
  }

  private delimiterFor(accountId: string): string | null {
    return this.ctx.folders.rowsForAccount(accountId).find((r) => r.delimiter)?.delimiter ?? null;
  }

  /** The namespace prefix for top-level folders, remembered from the last time we were connected. */
  private prefixFor(accountId: string): string {
    const r = this.ctx.db.prepare('SELECT v FROM kv WHERE k = ?').get(NS_KEY(accountId)) as
      | { v: string }
      | undefined;
    return r?.v ?? '';
  }

  saveNamespacePrefix(accountId: string, prefix: string): void {
    this.ctx.db
      .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(NS_KEY(accountId), prefix);
  }

  topLevelPrefix(accountId: string): string {
    return this.prefixFor(accountId);
  }

  /**
   * A mail is back in this folder on the server, and it has no row here yet. An Empty that waits could not tell it from
   * old mail that was never downloaded: it deletes only what it hid.
   */
  emptyOnlyHidden(accountId: string, folderId: FolderId): void {
    for (const o of this.queue.folderOps(accountId)) {
      if (o.kind !== 'folderEmpty' || o.p.folderId !== folderId || o.p.next == null) continue;
      o.p = { ...o.p, next: null };
      this.queue.persistPayload(o);
    }
  }

  /** There is mail that the user cannot know. */
  holdsNew(): AppException {
    return new AppException(
      NOT_EMPTY.code,
      'The folder was not deleted, because it holds mail that you have not seen here yet. Open it to look, then try again. If you see no new mail there, delete it on the website of your mail provider.',
      { details: NOT_EMPTY.details },
    );
  }

  /** A mail could not be moved out of the folder: deleting it would delete that mail for good. */
  cannotLeave(): AppException {
    return new AppException(NOT_EMPTY.code, 'The folder was not deleted, because a message in it could not be moved out.', { details: NOT_EMPTY.details });
  }

  private changed(accountId: string): void {
    this.ctx.hub.emit({ type: 'folders:changed', accountId });
    this.ctx.hub.touchCounts();
  }

  /**
   * A folder change is over, and the folder has another path on the server (`real`) than the changes behind it say
   * (`planned`): it got another name, or its rename was refused. They are gone through once, and every folder is
   * followed in both lists: they and the rows here get the real paths. A folder that would get a name which another one
   * has on the server at that time would become one with it: it gets a number behind its name (returned).
   */
  private replan(accountId: string, planned: string, real: string, delimiter: string | null): { op: 'create' | 'rename'; name: string; now: string }[] {
    const d = delimiter;
    const ops = this.queue.folderOps(accountId);
    const rows = this.ctx.folders.rowsForAccount(accountId);
    // The folders that the server has now. (Those that are deleted here since are in the changes only.)
    const all = new Map<string, { plan: string; real: string }>();
    const onServer = (path: string, before: readonly FolderOp[]): void => {
      const at = pathBefore(before, path, d);
      if (at !== null) all.set(at, { plan: at, real: renamed(at, planned, real, d) });
    };
    for (const r of rows) onServer(r.path, ops);
    ops.forEach((o, i) => o.kind === 'folderDelete' && onServer(o.p.path, ops.slice(0, i)));
    let list = [...all.values()];

    const join = (above: string | null, leaf: string): string => (above === null ? leaf : above + d + leaf);
    const now = (plan: string | null): string | null => {
      if (plan === null) return null;
      const f = list.find((x) => x.plan === plan);
      return f ? f.real : join(now(parentPath(plan, d)), leafOf(plan, d));
    };
    const used = new Set([...rows.map((r) => r.path), ...ops.flatMap((o) => this.pathsIn(o)), ...list.map((f) => f.real)].flatMap((p) => (d ? p.split(d) : [p])));
    const numbered: { op: 'create' | 'rename'; name: string; now: string }[] = [];
    /** Where the folder goes: `path`, or with a number when that is taken. */
    const free = (op: 'create' | 'rename', path: string, taken: (p: string) => boolean): string => {
      if (!taken(path)) return path;
      const name = leafOf(path, d);
      let n = 2;
      while (used.has(`${name} (${n})`)) n++;
      used.add(`${name} (${n})`);
      numbered.push({ op, name, now: `${name} (${n})` });
      return join(parentPath(path, d), `${name} (${n})`);
    };
    for (const o of ops) {
      if (o.kind === 'folderEmpty') continue;
      const before = JSON.stringify(o.p);
      if (o.kind === 'folderCreate') {
        const plan = o.p.path;
        const to = free('create', join(now(parentPath(plan, d)), leafOf(plan, d)), (p) => list.some((f) => f.real === p));
        o.p = { ...o.p, path: to };
        list.push({ plan, real: to });
      } else if (o.kind === 'folderDelete') {
        const plan = o.p.path;
        o.p = { ...o.p, path: now(plan)! };
        list = list.filter((f) => f.plan !== plan);
      } else {
        const { fromPath, toPath } = o.p;
        const from = now(fromPath)!;
        const to = free('rename', join(parentPath(from, d), leafOf(toPath, d)), (p) => list.some((f) => within(f.real, p, d) && !within(f.real, from, d)));
        o.p = { ...o.p, fromPath: from, toPath: to };
        list = list.map((f) => ({ plan: renamed(f.plan, fromPath, toPath, d), real: renamed(f.real, from, to, d) }));
      }
      if (JSON.stringify(o.p) !== before) this.queue.persistPayload(o);
    }
    const paths = rows.map((r) => ({ id: r.id, path: now(r.path)! }));
    if (new Set(paths.map((x) => x.path)).size === paths.length) this.ctx.folders.setPaths(paths.filter((x, i) => x.path !== rows[i]!.path), d);
    else {
      this.ctx.log.error({ accountId, folders: rows.length }, 'two folders got the same name; the list of the server decides');
      this.rediscover(accountId);
    }
    // (Only what is still there under this name.)
    const names = new Set(this.ctx.folders.rowsForAccount(accountId).map((r) => leafOf(r.path, d)));
    return numbered.filter((x) => names.has(x.now));
  }

  /** Is there a folder with this path here, or one below it? */
  takenHere(accountId: string, path: string, delimiter: string | null): boolean {
    return this.ctx.folders.rowsForAccount(accountId).some((r) => within(r.path, path, delimiter));
  }

  /** Remove a folder row and its messages from this PC. */
  private removeLocal(row: FolderRow): MessageId[] {
    const ids = this.ctx.messages.idsForFolder(row.id);
    this.ctx.db.transaction(() => {
      this.ctx.folders.delete(row.id);
      this.ctx.messages.ftsDeleteMany(ids);
    })();
    this.ctx.hub.changed({ folderIds: [row.id], removed: ids });
    return ids;
  }

  /** Local-only folders below a local-only folder. */
  private localChildren(accountId: string, row: FolderRow): FolderRow[] {
    if (!row.delimiter) return [];
    const prefix = row.path + row.delimiter;
    return this.ctx.folders
      .rowsForAccount(accountId)
      .filter((r) => r.path.startsWith(prefix) && this.waitingCreate(accountId, r.id));
  }

  // ---------- local half ----------

  /** Create: a local row with the wanted path, and the create op behind it. */
  createLocal(
    accountId: string,
    parent: FolderRow | null,
    leaf: string,
    role: FolderRole | null = null,
  ): FolderRow {
    const delimiter = parent?.delimiter ?? this.delimiterFor(accountId);
    const prefix = parent ? '' : this.prefixFor(accountId);
    const path = parent ? (delimiter ? `${parent.path}${delimiter}${leaf}` : leaf) : `${prefix}${leaf}`;
    if (this.ctx.folders.rowByPath(accountId, path)) {
      throw new AppException('INVALID_INPUT', 'A folder with this name already exists.');
    }
    const row = this.ctx.db.transaction(() => {
      const r = this.ctx.folders.insertLocal(accountId, { path, name: leaf, delimiter, role });
      this.queue.addRaw(accountId, 'folderCreate', { folderId: r.id, path });
      this.errors.delete(String(r.id)); // (a row number is given out again)
      return r;
    })();
    this.changed(accountId);
    this.host.kick(accountId);
    return row;
  }

  /** Rename: the row (and its children) change at once; the server follows. */
  renameLocal(row: FolderRow, newPath: string): void {
    const accountId = row.account_id;
    this.errors.delete(String(row.id));
    const create = this.waitingCreate(accountId, row.id);
    this.ctx.db.transaction(() => {
      if (create && !create.inFlight && this.onlyItsOwn(row, newPath)) {
        // Create then rename = create with the final name.
        for (const o of this.queue.folderOps(accountId)) {
          if (o.inFlight || o.kind !== 'folderCreate' || !within(o.p.path, row.path, row.delimiter)) continue;
          o.p = { ...o.p, path: renamed(o.p.path, row.path, newPath, row.delimiter) };
          this.queue.persistPayload(o);
        }
        this.ctx.folders.renamePath(accountId, row.path, newPath, row.delimiter);
      } else {
        const last = this.openRename(row, newPath);
        if (last) {
          if (last.p.fromPath === newPath) this.queue.remove(last); // renamed back
          else {
            last.p = { ...last.p, toPath: newPath };
            this.queue.persistPayload(last);
          }
        } else {
          this.queue.addRaw(accountId, 'folderRename', {
            folderId: row.id,
            fromPath: row.path,
            toPath: newPath,
          });
        }
        this.ctx.folders.renamePath(accountId, row.path, newPath, row.delimiter);
      }
    })();
    this.changed(accountId);
    this.host.kick(accountId);
  }

  /**
   * Delete: the folder and its messages disappear at once; the server follows.
   * Returns the key for `takeError`, null = the server has nothing to do.
   */
  deleteLocal(row: FolderRow): string | null {
    const accountId = row.account_id;
    const create = this.waitingCreate(accountId, row.id);
    if (create && !create.inFlight && !this.carries(row)) {
      // Create then delete = nothing. The folder was never on the server.
      for (const child of this.localChildren(accountId, row)) this.cancelLocalNew(child);
      this.cancelLocalNew(row);
      this.changed(accountId);
      return null;
    }
    this.host.leaveFolder(row);
    let key = '';
    this.queue.atomic(() => {
      // Rename then delete = delete the original. Only when nothing is between the two, and the old name is free here.
      // Else the rename is sent, and then the folder is deleted under its new name.
      let last = this.openRename(row);
      if (last && this.takenHere(accountId, last.p.fromPath, row.delimiter)) last = null;
      let path = row.path;
      if (last) {
        path = last.p.fromPath;
        this.queue.remove(last);
        this.ctx.folders.renamePath(accountId, row.path, path, row.delimiter); // (also the folders in it)
      }
      key = `del:${accountId}:${path}`;
      this.errors.delete(key);
      // Empty ops of this folder are pointless now.
      for (const o of this.queue.folderOps(accountId)) {
        if (o.kind === 'folderEmpty' && !o.inFlight && o.p.folderId === row.id) this.queue.remove(o);
      }
      const { uidvalidity: uv, uidnext: next } = this.ctx.folders.syncState(row.id)!;
      const known = (from: number): number[] => this.ctx.messages.flagRows(row.id, from).map((r) => r.uid);
      // (Not synced yet: the only mail that the user can know is what was moved into it from here.)
      const seen = uv === null
        ? null
        : next === null
          ? { uv, next: 1, known: known(1), here: { from: 1, uids: '' } }
          : { uv, next, known: known(next), here: knownMail(this.ctx, row, this.ctx.accounts.get(accountId)?.syncDays ?? 0) };
      const marks = this.host.takeMarks(row);
      this.queue.addRaw(accountId, 'folderDelete', { path, delimiter: row.delimiter, seen, ...(marks.length > 0 ? { marks } : {}) });
      this.removeLocal(row);
    });
    this.changed(accountId);
    this.host.kick(accountId);
    return key;
  }

  /** A folder that only exists here: forget it, its create and the moves into it. */
  private cancelLocalNew(row: FolderRow): FolderId | null {
    const accountId = row.account_id;
    const mailTo = this.host.leaveFolder(row);
    const ops = this.queue
      .folderOps(accountId)
      .filter((o) => o.kind !== 'folderDelete' && 'folderId' in o.p && o.p.folderId === row.id);
    this.queue.removeMany(ops);
    this.removeLocal(row);
    return mailTo;
  }

  /**
   * Empty (Trash / Junk): hide every row at once (a sync must not bring them back) and queue one op
   * that deletes the folder content on the server. Moves into the folder that are still waiting
   * stay in the queue before the op, so they are sent first and then deleted with the rest.
   * `keep`: the user had moved these out, and the server did not take them, or they came here after he said "empty".
   * They stay, and they are shown.
   */
  emptyLocal(row: FolderRow, keep: ReadonlySet<MessageId>): number {
    const accountId = row.account_id;
    this.errors.delete(String(row.id));
    const inside = this.ctx.messages.idsForFolder(row.id);
    const all = inside.filter((id) => !keep.has(id));
    const total = this.ctx.messages.list({
      scope: { kind: 'folder', folderId: row.id },
      cursor: null,
      limit: 1,
    }).total ?? 0;
    const visible = Math.max(0, total - (inside.length - all.length));
    const were = this.stillHidden(row.id, all);
    this.ctx.db.transaction(() => {
      this.ctx.messages.setFlagColumn(all, 'flag_deleted', true);
      const { uidvalidity: uv, uidnext: next } = this.ctx.folders.syncState(row.id)!;
      // (Is one of them not here yet, only on the server? Then only what was hidden is deleted.)
      const known = [...keep].every((id) => this.ctx.messages.row(id)?.folder_id === row.id);
      this.queue.addRaw(accountId, 'folderEmpty', { folderId: row.id, ids: all, uv, next: known ? next : null, ...(were.length > 0 ? { were } : {}) });
    })();
    this.ctx.folders.recomputeCounts(row.id);
    this.ctx.hub.changed({ folderIds: [row.id], removed: all });
    this.host.kick(accountId);
    return visible;
  }

  // ---------- project the waiting changes onto a server folder list ----------

  project(accountId: string, listed: ListedFolder[]): ListedFolder[] {
    const ops = this.queue.folderOps(accountId);
    if (ops.length === 0) return listed;
    let out = listed.map((l) => ({ ...l }));
    for (const o of ops) {
      switch (o.kind) {
        case 'folderCreate': {
          const there = out.find((l) => l.path === o.p.path);
          if (there) {
            there.selectable = true; // (a name that only stands above other folders becomes a real folder)
            break;
          }
          const row = this.ctx.folders.row(o.p.folderId);
          const delimiter = row?.delimiter ?? this.delimiterFor(accountId);
          out.push({
            path: o.p.path,
            name: leafOf(o.p.path, delimiter),
            delimiter,
            role: row?.role ?? null,
            subscribed: true,
            selectable: true,
          });
          break;
        }
        case 'folderRename': {
          const { fromPath, toPath } = o.p;
          out = out.map((l) => {
            const d = l.delimiter;
            if (l.path === fromPath) return { ...l, path: toPath, name: leafOf(toPath, d) };
            if (d && l.path.startsWith(fromPath + d)) return { ...l, path: toPath + l.path.slice(fromPath.length) };
            return l;
          });
          break;
        }
        case 'folderDelete':
          out = out.filter((l) => l.path !== o.p.path);
          break;
        default:
          break;
      }
    }
    return out;
  }

  // ---------- server half ----------

  async exec(accountId: string, op: FolderOp): Promise<FolderOutcome> {
    try {
      switch (op.kind) {
        case 'folderCreate':
          return await this.execCreate(accountId, op);
        case 'folderRename':
          return await this.execRename(accountId, op);
        case 'folderDelete':
          return await this.execDelete(accountId, op);
        case 'folderEmpty':
          return await this.execEmpty(accountId, op);
      }
    } catch (e) {
      const err = reasonOf(e);
      // (imapflow throws when a folder command is refused, also for a passing reason.)
      const notNow = err.code === 'SERVER_REJECTED' ? isNotNow(err.details ?? '', this.namesIn(op)) : null;
      const waits = notNow === 'code' || (notNow === 'words' && this.mayWait(op));
      return this.failed(accountId, op, waits ? { ...err, retryable: true } : err);
    }
  }

  /** When a change was refused in words for the first time (since the app started, performance.now()). */
  private wordsSince = new WeakMap<FolderOp, number>();
  private mayWait(op: FolderOp): boolean {
    const since = this.wordsSince.get(op) ?? performance.now();
    this.wordsSince.set(op, since);
    return performance.now() - since < WORDS_WAIT_MS * (this.ctx.actionPauseScale ?? 1);
  }

  /** The paths and names that this change sends to the server. */
  private namesIn(op: FolderOp): string[] {
    const d = this.delimiterFor(op.accountId);
    const paths = this.pathsIn(op);
    return [...paths, ...paths.map((p) => leafOf(p, d))];
  }
  private pathsIn(op: FolderOp): string[] {
    if (op.kind === 'folderRename') return [op.p.toPath, op.p.fromPath];
    if (op.kind !== 'folderEmpty') return [op.p.path];
    const row = this.ctx.folders.row(op.p.folderId);
    return row ? [row.path] : [];
  }

  /**
   * The rename of this folder that waits, when it can still be changed or cancelled: no folder change behind it is
   * about one of its paths (or `newPath`).
   */
  private openRename(row: FolderRow, newPath?: string): FolderRenameOp | null {
    const ops = this.queue.folderOps(row.account_id);
    const i = ops.findLastIndex((o) => o.kind === 'folderRename' && o.p.folderId === row.id);
    const op = ops[i];
    if (op?.kind !== 'folderRename' || op.inFlight) return null;
    const mine = [op.p.fromPath, op.p.toPath, ...(newPath === undefined ? [] : [newPath])];
    return this.areAbout(ops.slice(i + 1), mine, row.delimiter) ? null : op;
  }

  /**
   * May the create of this new folder get the name `newPath`? Not when any other waiting change is about the old or the
   * new name: a create stands where it was made, and the name can be in use there. Then a rename goes behind them.
   */
  private onlyItsOwn(row: FolderRow, newPath: string): boolean {
    const own = new Set([row.id, ...this.localChildren(row.account_id, row).map((r) => r.id)]);
    const others = this.queue.folderOps(row.account_id).filter((o) => o.kind !== 'folderCreate' || !own.has(o.p.folderId));
    const create = this.waitingCreate(row.account_id, row.id);
    return create?.p.path === row.path && !this.areAbout(others, [row.path, newPath], row.delimiter);
  }

  /**
   * A new folder that got its name by a waiting rename, and folders of the server are in it: they get their name by the
   * same rename, so it has to be sent.
   */
  private carries(row: FolderRow): boolean {
    const own = new Set([row.id, ...this.localChildren(row.account_id, row).map((r) => r.id)]);
    const ops = this.queue.folderOps(row.account_id);
    if (!ops.some((o) => o.kind === 'folderRename' && o.p.folderId === row.id)) return false;
    return (
      this.ctx.folders.rowsForAccount(row.account_id).some((r) => !own.has(r.id) && within(r.path, row.path, row.delimiter)) ||
      this.areAbout(ops.filter((o) => !('folderId' in o.p && own.has(o.p.folderId))), [row.path], row.delimiter)
    );
  }

  /** Is one of these changes about one of the paths, or a folder above or below it? */
  private areAbout(ops: readonly FolderOp[], paths: readonly string[], d: string | null): boolean {
    return ops.some((o) => this.pathsIn(o).some((p) => paths.some((m) => within(p, m, d) || within(m, p, d))));
  }

  /** Read the folder list from the server again, in the background. `back`: a folder that comes back, with its mail. */
  private rediscover(accountId: string, back?: { path: string; delimiter: string | null }): void {
    const session = this.sessions.get(accountId);
    const below = back?.delimiter ? back.path + back.delimiter : null;
    void session
      .discoverFolders()
      .then(async () => {
        if (!back) return;
        for (const f of this.ctx.folders.rowsForAccount(accountId)) {
          if (f.selectable !== 1 || (f.path !== back.path && !(below && f.path.startsWith(below)))) continue;
          await session.syncFolderById(f.id, 'sync').catch(() => undefined); // (it is in the log already)
        }
      })
      .catch((e) => this.ctx.log.warn({ accountId, err: String((e as Error)?.message ?? e) }, 'reading the folder list failed'));
  }

  /** The op ended for good (done, dropped or refused). */
  private finish(op: FolderOp): void {
    this.queue.remove(op);
    this.bump(op.accountId);
    this.changed(op.accountId);
  }

  private failed(accountId: string, op: FolderOp, err: AppError): FolderOutcome {
    if (shouldKeep(err, [op])) {
      return this.host.later([op], err);
    }
    this.ctx.log.warn({ code: err.code, kind: op.kind }, 'server refused a folder change; undoing');
    this.refused(accountId, op, err);
    return 'done';
  }

  private notify(
    accountId: string,
    op: 'create' | 'rename' | 'delete' | 'empty',
    folderName: string,
    reason: 'exists' | 'gone' | 'refused' | 'notEmpty' | 'notChecked',
    resolvedName?: string,
    mailTo: FolderId | null = null,
  ): void {
    this.ctx.hub.emit({ type: 'folder:conflict', accountId, op, folderName, reason, resolvedName, ...(mailTo !== null ? { mailTo } : {}) });
  }

  private tellNumbers(accountId: string, list: ReturnType<FolderOps['replan']>): void {
    for (const x of list) this.notify(accountId, x.op, x.name, 'exists', x.now);
  }

  /** Undo the local half of a change the server refused for good. */
  private refused(accountId: string, op: FolderOp, err: AppError): void {
    switch (op.kind) {
      case 'folderCreate': {
        const row = this.ctx.folders.row(op.p.folderId);
        this.errors.set(String(op.p.folderId), err);
        this.finish(op);
        let mailTo: FolderId | null = null;
        if (row) {
          for (const r of [...this.localChildren(accountId, row), row]) mailTo = this.cancelLocalNew(r) ?? mailTo;
          this.changed(accountId);
        }
        this.notify(accountId, 'create', leafOf(op.p.path, row?.delimiter ?? null), 'refused', undefined, mailTo);
        break;
      }
      case 'folderRename': {
        const row = this.ctx.folders.row(op.p.folderId);
        this.errors.set(String(op.p.folderId), err);
        this.finish(op);
        const { fromPath, toPath } = op.p;
        const d = row?.delimiter ?? this.delimiterFor(accountId);
        const others = this.queue.atomic(() => this.replan(accountId, toPath, fromPath, d));
        this.changed(accountId);
        // (Deleted here since: only when other folders were to go along, and stay.)
        if (row || this.takenHere(accountId, fromPath, d)) this.notify(accountId, 'rename', leafOf(toPath, d), 'refused');
        this.tellNumbers(accountId, others);
        break;
      }
      case 'folderDelete':
        this.errors.set(`del:${accountId}:${op.p.path}`, err);
        this.queue.atomic(() => {
          this.host.keepMarks(accountId, op.p.path, op.p.marks ?? []);
          this.finish(op);
        });
        // The folder is still on the server, with all its mail.
        this.rediscover(accountId, op.p);
        this.notify(accountId, 'delete', leafOf(op.p.path, op.p.delimiter), err.details === NOT_EMPTY.details ? 'notEmpty' : err.details === NOT_CHECKED.details ? 'notChecked' : 'refused');
        break;
      case 'folderEmpty': {
        this.errors.set(String(op.p.folderId), err);
        this.finish(op);
        const row = this.ctx.folders.row(op.p.folderId);
        if (row) {
          const were = new Set(op.p.were);
          const ids = this.stillHidden(row.id, op.p.ids).filter((id) => !were.has(id));
          this.ctx.messages.setFlagColumn(ids, 'flag_deleted', false);
          this.ctx.folders.recomputeCounts(row.id);
          this.ctx.hub.changed({ folderIds: [row.id], added: ids });
        }
        this.ctx.hub.emit({
          type: 'action:failed',
          messageIds: op.p.ids.slice(0, 200),
          error: err,
          accountId,
          kind: 'delete',
        });
        this.notify(accountId, 'empty', row?.name ?? '', 'refused');
        break;
      }
    }
  }

  private async listPaths(accountId: string): Promise<Set<string>> {
    return this.host.withRetry(() =>
      this.sessions.get(accountId).run('user', async (c) => {
        const all = await c.list();
        return new Set(all.map((e) => e.path));
      }),
    );
  }

  private async execCreate(accountId: string, op: FolderCreateOp): Promise<FolderOutcome> {
    const row = this.ctx.folders.row(op.p.folderId);
    const wanted = op.p.path;
    const delimiter = row?.delimiter ?? this.delimiterFor(accountId);
    // Deleted here since: it is made all the same when a change behind this one needs it (see `carries`).
    if (!row && !this.areAbout(this.queue.folderOps(accountId).filter((o) => o !== op), [wanted], delimiter)) {
      this.finish(op);
      return 'done';
    }
    const path = await this.host.withRetry(() =>
      this.sessions.get(accountId).run('user', async (c) => {
        const all = await c.list();
        const have = all.find((e) => e.path === wanted && !e.flags.has('\\Noselect') && !e.flags.has('\\NonExistent'));
        if (have) return have.path; // it exists already (made elsewhere): use it
        const res = await c.mailboxCreate(wanted);
        await c.mailboxSubscribe(res.path).catch(() => undefined);
        return res.path;
      }),
    );
    // (Some servers put a prefix in front. The row can have another name by now: a rename waits behind this.)
    const others = this.queue.atomic(() => {
      this.finish(op);
      return path === wanted ? [] : this.replan(accountId, wanted, path, delimiter);
    });
    this.tellNumbers(accountId, others);
    return 'done';
  }

  private async execRename(accountId: string, op: FolderRenameOp): Promise<FolderOutcome> {
    // Deleted here since: it is renamed all the same, because the delete behind this one has the new name.
    const row = this.ctx.folders.row(op.p.folderId);
    const { fromPath, toPath } = op.p;
    const delimiter = row?.delimiter ?? this.delimiterFor(accountId);
    const res = await this.host.withRetry(() =>
      this.sessions.get(accountId).run('user', async (c) => {
        const all = new Set((await c.list()).map((e) => e.path));
        // (Done already, and the answer was lost?)
        if (!all.has(fromPath)) return all.has(toPath) ? { gone: false as const, to: toPath } : { gone: true as const };
        let to = toPath;
        if (to !== fromPath && all.has(to)) {
          // The wanted name is taken on the server: keep ours, with a number.
          const base = parentPath(toPath, delimiter);
          const leaf = leafOf(toPath, delimiter);
          for (let n = 2; ; n++) {
            const candidate = `${base !== null ? base + delimiter : ''}${leaf} (${n})`;
            if (!all.has(candidate) && !this.ctx.folders.rowByPath(accountId, candidate)) {
              to = candidate;
              break;
            }
          }
        }
        if (to !== fromPath) await c.mailboxRename(fromPath, to);
        return { gone: false as const, to };
      }),
    );
    if (res.gone) {
      // The folder is not on the server any more. Drop the change and the local folder.
      this.finish(op);
      if (!row) return 'done';
      for (const o of this.queue.folderOps(accountId)) {
        if (!o.inFlight && 'folderId' in o.p && o.p.folderId === row.id) this.queue.remove(o);
      }
      const mailTo = this.host.leaveFolder(row);
      this.removeLocal(row);
      this.changed(accountId);
      this.notify(accountId, 'rename', leafOf(fromPath, delimiter), 'gone', undefined, mailTo);
      return 'done';
    }
    const others = this.queue.atomic(() => {
      this.finish(op);
      const made = res.to === toPath ? [] : this.replan(accountId, toPath, res.to, delimiter);
      moveNotesAt(this.ctx.db, accountId, (p) => renamed(p, fromPath, res.to, delimiter));
      // Moves out of a folder that is not here any more remember its path on the server.
      const now = (p: string | undefined) => p !== undefined && renamed(p, fromPath, res.to, delimiter);
      for (const o of this.queue.forAccount(accountId)) {
        if (o.kind !== 'move' || (o.p.srcPath === undefined && o.p.destPath === undefined)) continue;
        const [srcPath, destPath] = [now(o.p.srcPath), now(o.p.destPath)];
        o.p = { ...o.p, ...(srcPath !== false ? { srcPath } : {}), ...(destPath !== false ? { destPath } : {}) };
        this.queue.persistPayload(o);
      }
      return made;
    });
    if (res.to !== toPath) {
      this.changed(accountId);
      if (row) this.notify(accountId, 'rename', leafOf(toPath, delimiter), 'exists', leafOf(res.to, delimiter));
      this.tellNumbers(accountId, others);
    }
    return 'done';
  }

  /**
   * A mail could not leave this folder (`path`: on the server now): when its delete runs, nothing is deleted. `marks`:
   * of that mail.
   */
  keepFolder(accountId: string, path: string, marks: readonly WaitingMark[] = []): void {
    for (const o of this.queue.folderOps(accountId)) {
      if (o.kind === 'folderRename') path = renamed(path, o.p.fromPath, o.p.toPath, this.delimiterFor(accountId));
      if (o.kind !== 'folderDelete' || o.inFlight || (o.p.keep && marks.length === 0)) continue;
      const below = o.p.delimiter ? o.p.path + o.p.delimiter : null;
      if (o.p.path !== path && !(below && path.startsWith(below))) continue;
      const mine = o.p.path === path ? [...(o.p.marks ?? []), ...marks] : (o.p.marks ?? []);
      o.p = { ...o.p, keep: true, ...(mine.length > 0 ? { marks: mine } : {}) };
      this.queue.persistPayload(o);
    }
  }

  /**
   * Deleting a folder deletes its mail for good. Right before that the folder is compared with what the user could
   * know of it: when there is mail that was never shown here, or mail that should have left it, nothing is deleted.
   * The same when the two cannot be compared.
   */
  private async execDelete(accountId: string, op: FolderDeleteOp): Promise<FolderOutcome> {
    const { path, seen, keep } = op.p;
    const no = (why: typeof NOT_EMPTY, text: string) => new AppException(why.code, text, { details: why.details });
    await this.host.withRetry(() =>
      this.sessions.get(accountId).run('user', async (c) => {
        const at = (await c.list()).find((e) => e.path === path);
        if (!at) return; // already gone
        if (keep) throw this.cannotLeave();
        if (!at.flags.has('\\Noselect') && !at.flags.has('\\NonExistent')) {
          const { exists, uidValidity, uidNext } = await c.mailboxOpen(path, { readOnly: true });
          if (exists > 0) {
            if (uidValidity === undefined) {
              throw no(
                NOT_CHECKED,
                'The folder was not deleted. Letterdock cannot check on this mail server if it holds mail that you have not seen. Delete it on the website of your mail provider.',
              );
            }
            const here = seen?.here;
            if (seen !== null && !here) {
              throw no(
                NOT_CHECKED,
                'The folder was not deleted, because an older version of Letterdock did not write down which mail you had seen in it. Look at the folder, then delete it again.',
              );
            }
            if (!seen || !here || Number(uidValidity) !== seen.uv || (await this.holdsUnseen(c, { ...seen, here }, uidNext))) {
              throw this.holdsNew();
            }
          }
          await c.mailboxClose();
        }
        await c.mailboxDelete(path);
      }),
    );
    this.host.keepMarks(accountId, path, null);
    this.finish(op);
    this.rediscover(accountId);
    return 'done';
  }

  /** Is there mail in the open folder that is not in `seen`? Without an answer of the server it throws. */
  private async holdsUnseen(
    c: ImapFlow,
    seen: { next: number; known: number[]; here: KnownMail },
    /** (Not every server tells it.) */
    uidNext: number | undefined,
  ): Promise<boolean> {
    const search = async (q: SearchObject): Promise<number[]> => {
      const found = await c.search(q, { uid: true });
      this.host.requireOk(c, found, 'request');
      return found || [];
    };
    if (!uidNext || uidNext > seen.next) {
      const known = new Set(seen.known);
      if ((await search({ uid: `${seen.next}:*` })).some((u) => u >= seen.next && !known.has(u))) return true; // ("5:*" always holds the last mail)
    }
    return hasUnknown(search, seen.here, seen.next);
  }

  /**
   * Of the rows that Empty Trash hid, the ones that are still hidden in this folder. (The id of a deleted row can be
   * another mail's by now; that one is not hidden.)
   */
  private stillHidden(folderId: number, ids: readonly number[]): number[] {
    return ids.filter((id) => {
      const r = this.ctx.messages.row(id);
      return r?.folder_id === folderId && r.flag_deleted === 1;
    });
  }

  private async execEmpty(accountId: string, op: FolderEmptyOp): Promise<FolderOutcome> {
    const row = this.ctx.folders.row(op.p.folderId);
    if (!row) {
      this.finish(op);
      return 'done';
    }
    const path = this.queue.serverPath(accountId, row.path, row.delimiter);
    const exists = await this.host.withRetry(() =>
      this.sessions.get(accountId).run('user', async (c) => {
        if (!(await c.list()).some((e) => e.path === path)) return false;
        const mb = await c.mailboxOpen(path);
        if (mb.exists === 0) return true;
        // Mail that came into the folder after the user emptied it stays.
        const { next } = op.p;
        const uv = op.p.uv ?? this.ctx.folders.syncState(row.id)?.uidvalidity ?? null;
        if (uv !== null && Number(mb.uidValidity) !== uv) {
          throw folderChanged();
        }
        const all = await c.search({ all: true }, { uid: true });
        this.host.requireOk(c, all, 'request');
        // Mail that he took out, and the server has it here until that move runs, stays. Its number is not known: then
        // nobody can tell it from old mail, and only what was hidden goes.
        const outgoing = (): { known: boolean; waits: Set<number> } => {
          const out = { known: next != null, waits: new Set<number>() };
          for (const { p } of this.queue.moveOps()) {
            if (p.srcPath !== undefined || p.srcFolderId !== row.id) continue;
            if (p.origUid === null || p.srcUv !== Number(mb.uidValidity)) out.known = false;
            else out.waits.add(p.origUid);
          }
          return out;
        };
        // The number decides what goes and what stays, so it must be the one of that mail. (Below `next` all goes that is
        // not shown, whatever mail it is.)
        const mustBe = this.ctx.messages
          .serverRows(row.id)
          .filter((r) => (r.flag_deleted === 0 ? next != null && r.uid < next : next == null || r.uid >= next || !outgoing().known));
        const { other } = await lookAt(c, mustBe.map((r) => ({ ...mailId(r), uid: r.uid })));
        if (other.size > 0) {
          this.sessions.get(accountId).repairFolder(row.id, [...other].map((m) => m.uid));
          throw folderChanged();
        }
        const hidden = new Set(this.stillHidden(row.id, op.p.ids).map((id) => this.ctx.messages.row(id)!.uid));
        // Neither does mail go that is shown here: the user took it out before, and the server refused that move.
        const shown = new Set(this.ctx.messages.serverRows(row.id).filter((r) => r.flag_deleted === 0).map((r) => r.uid));
        const { known, waits } = outgoing();
        // Mail that this PC does not have goes too when it was there then. (An older version did not write down `next`.)
        const uids = (all || []).filter((u) => !waits.has(u) && (hidden.has(u) || (known && u < next! && !shown.has(u))));
        const marked = op.p.marked?.uv === Number(mb.uidValidity) ? uidsOf(op.p.marked.uids) : new Set<number>();
        const ours: OurMarks = {
          has: (u) => marked.has(u),
          set: (list, on) => {
            for (const u of list) if (on) marked.add(u); else marked.delete(u);
            op.p = { ...op.p, marked: { uv: Number(mb.uidValidity), uids: toSequenceSet([...marked].sort((a, b) => a - b)) } };
            this.queue.persistPayload(op);
          },
        };
        for (const part of chunk(uids, 5000)) {
          await deleteOrLeave(c, part, ours, async () => this.host.requireOk(c, await c.messageDelete(toSequenceSet(part), { uid: true }), 'delete'));
        }
        return true;
      }),
    );
    this.finish(op);
    // The hidden rows are really gone now. Mail that arrived meanwhile stays until the next sync.
    const ids = this.stillHidden(row.id, op.p.ids);
    this.ctx.messages.deleteMany(ids);
    this.ctx.folders.recomputeCounts(row.id);
    this.ctx.hub.changed({ folderIds: [row.id], removed: ids });
    if (!exists) this.notify(accountId, 'empty', row.name, 'gone');
    return 'done';
  }
}
