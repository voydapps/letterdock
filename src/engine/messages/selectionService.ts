// "Select all" over a whole folder or search (DESIGN-SPEC 0.8 C6): a snapshot of what the list holds now,
// and one job that changes exactly those messages.
//
// Exactly those: for every message the snapshot keeps its id, what tells it from another mail that gets the
// same id later, and its folder. In the same step as the change each one is checked again. Mail that arrived
// later, or that was moved in the meantime, is not touched. The same selection can be applied again: what
// the first job moved is not in its folder any more, so only the rest is left.
//
// Gmail shows one message in several folders, and a change of one row changes the message. So what the user unticked,
// and what has a mark, is left alone in every folder that shows it.
import { randomUUID } from 'node:crypto';
import type {
  MessageAction,
  MessageId,
  SelectionApplyReq,
  SelectionCut,
  SelectionCreateReq,
  SelectionSnapshot,
} from '../../shared/ipc';
import { AppException, toAppError } from '../../shared/errors';
import type { EngineContext } from '../context';
import { readNote, writeNote } from '../db/folderNotes';
import { excludedFromUnified } from '../db/repos/accountRepo';
import { MARKED_SQL, scopeFilter, type MessageRow } from '../db/repos/messageRepo';
import { chunk } from '../imap/syncDiff';
import type { SearchService } from '../search/searchService';
import { breathe, inParts, PartSize, type ActionService, type MoveEntry } from './actionService';
import { copyKey, rowKey } from './identity';
import type { JobControl, JobEnd, Jobs } from './jobs';

export const SELECTION_KEEP_MS = 10 * 60_000;
/** Selections kept at the same time (one per window is normal). */
const MAX_SELECTIONS = 5;
/** The job that runs now, in the table kv. Still there at the next start: Letterdock was closed in the middle of it. */
const RUNNING = 'select_all';
const LEAVING = new Set<MessageAction['type']>(['move', 'archive', 'delete', 'deletePermanent', 'spam', 'notSpam']);

interface Item {
  id: MessageId;
  accountId: string;
  folderId: number;
  /** The Message-ID, or for mail without one its fingerprint. */
  mid: string | null;
  key: string | null;
  thread: string;
  dateMs: number;
  size: number | null;
}

interface Selection {
  usedAt: number;
  grouped: boolean;
  items: Item[];
  /** Grouped: the conversation of every message of these accounts, because a list row has the id of the newest message in any folder. */
  threadOf: Map<MessageId, string> | null;
}

const threadKey = (accountId: string, threadId: string | null, id: number): string => `${accountId}\n${threadId ?? `m:${id}`}`;

export class SelectionService {
  private kept = new Map<string, Selection>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  /** A job runs that moves or deletes. */
  private moving = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly actions: ActionService,
    private readonly search: SearchService,
    private readonly jobs: Jobs,
  ) {}

  create(req: SelectionCreateReq): SelectionSnapshot {
    if (!req.scope === !req.search) throw new AppException('INVALID_INPUT', 'Give a list or a search.');
    const db = this.ctx.db;
    const cols = `m.id, m.account_id, m.folder_id, m.message_id, m.thread_id, m.date_ms, m.size, m.flag_flagged = 1 OR m.pinned_at IS NOT NULL OR m.snoozed_until IS NOT NULL`;
    // Account by account, so a part touches few folders (their counts are read again after every part). Inbox
    // first: when Gmail shows one message twice, the Inbox row is the one that moves (and comes back).
    const order = `ORDER BY m.account_id, CASE f.role WHEN 'inbox' THEN 0 WHEN 'archive' THEN 2 WHEN 'all' THEN 2 ELSE 1 END, m.date_ms DESC, m.id DESC`;
    let rows: Raw[];
    if (req.scope) {
      const f = scopeFilter(req.scope, req.unreadOnly, excludedFromUnified(db));
      rows = db.prepare(`SELECT ${cols} ${f.from} WHERE ${f.where} ${order}`).raw().all(f.params) as Raw[];
    } else {
      const ids = this.search.allIds(req.search!);
      rows = db
        .prepare(
          `SELECT ${cols} FROM message m JOIN folder f ON f.id = m.folder_id
            WHERE m.id IN (SELECT value FROM json_each(?))${req.unreadOnly ? ' AND m.flag_seen = 0' : ''} ${order}`,
        )
        .raw()
        .all(JSON.stringify(ids)) as Raw[];
    }

    const items: Item[] = [];
    const threads = new Set<string>();
    const flaggedPinnedIds: MessageId[] = [];
    const per = new Map<string, { messages: number; flaggedPinned: number }>();
    const marks = this.markedOnGmail(new Set(rows.map((r) => r[1])));
    for (const [id, accountId, folderId, mid, threadId, dateMs, size, marked] of rows) {
      const thread = req.grouped ? threadKey(accountId, threadId, id) : '';
      items.push({ id, accountId, folderId, mid, key: mid === null ? rowKey(this.ctx.messages.row(id)!) : null, thread, dateMs, size });
      if (req.grouped) threads.add(thread);
      let a = per.get(accountId);
      if (!a) per.set(accountId, (a = { messages: 0, flaggedPinned: 0 }));
      a.messages++;
      if (marked === 1 || (marks.size > 0 && mid !== null && marks.has(copyKey({ account_id: accountId, message_id: mid, date_ms: dateMs, size })))) {
        a.flaggedPinned++;
        flaggedPinnedIds.push(id);
      }
    }
    let threadOf: Selection['threadOf'] = null;
    if (req.grouped) {
      threadOf = new Map();
      const all = db.prepare('SELECT id, account_id, thread_id FROM message WHERE account_id = ?').raw();
      for (const a of per.keys()) {
        for (const [id, acc, t] of all.iterate(a) as Iterable<[number, string, string | null]>) threadOf.set(id, threadKey(acc, t, id));
      }
    }
    const selectionId = randomUUID();
    this.kept.set(selectionId, { usedAt: this.ctx.now(), grouped: req.grouped, items, threadOf });
    this.forgetOld();
    return {
      selectionId,
      messages: items.length,
      conversations: req.grouped ? threads.size : items.length,
      perAccount: [...per].map(([accountId, n]) => ({ accountId, ...n })),
      flaggedPinned: flaggedPinnedIds.length,
      flaggedPinnedIds,
      maxId: (db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM message').get() as { n: number }).n,
    };
  }

  /** The messages with a mark of the Gmail accounts among these. */
  private markedOnGmail(accountIds: ReadonlySet<string>): Set<string> {
    const out = new Set<string>();
    const get = this.ctx.db
      .prepare(`SELECT message_id, date_ms, size FROM message INDEXED BY idx_msg_from WHERE account_id = ? AND flag_deleted = 0 AND message_id IS NOT NULL AND ${MARKED_SQL}`)
      .raw();
    for (const a of accountIds) {
      if (!this.actions.isGmail(a)) continue;
      for (const [mid, date, size] of get.all(a) as [string, number, number | null][]) {
        out.add(copyKey({ account_id: a, message_id: mid, date_ms: date, size }));
      }
    }
    return out;
  }

  private forgetOld(): void {
    const now = this.ctx.now();
    for (const [id, s] of this.kept) if (now - s.usedAt > SELECTION_KEEP_MS) this.kept.delete(id);
    for (const id of this.kept.keys()) {
      if (this.kept.size <= MAX_SELECTIONS) break;
      this.kept.delete(id);
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.kept.size === 0) return;
    this.timer = setTimeout(() => this.forgetOld(), SELECTION_KEEP_MS);
    this.timer.unref?.();
  }

  /** The engine closes. (The jobs are stopped before this.) */
  stop(): void {
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.kept.clear();
  }

  apply(req: SelectionApplyReq): { started: true } {
    // (Its place is that of the click, also when other jobs go first.)
    const turn = this.actions.turns.take(this.kept.get(req.selectionId)?.items.map((i) => i.accountId) ?? null);
    try {
      void this.jobs
        .start(req.jobId, async (ctl) => {
          if (req.action.type === 'delete' || req.action.type === 'deletePermanent') await this.actions.turns.before(turn);
          return this.run(req, ctl);
        })
        .finally(() => turn.end());
    } catch (e) {
      turn.end();
      throw e;
    }
    return { started: true };
  }

  /** The job that was cut off when Letterdock was closed. Told once. */
  cutOff(): SelectionCut | null {
    if (this.moving) return null; // (the note is of the job that runs now)
    const n = readNote<SelectionCut>(this.ctx.db, RUNNING);
    writeNote(this.ctx.db, RUNNING, null);
    return n && n.moved + n.gone > 0 && n.stayed > 0 ? n : null;
  }

  private async run(req: SelectionApplyReq, ctl: JobControl): Promise<JobEnd> {
    this.forgetOld();
    const sel = this.kept.get(req.selectionId);
    if (!sel) throw new AppException('NOT_FOUND', 'This selection is too old. Select the messages again.');
    sel.usedAt = this.ctx.now();
    const { action } = req;
    if (action.type === 'deletePermanent' && req.confirm !== true) {
      throw new AppException('INVALID_INPUT', 'Deleting messages for good must be confirmed first.');
    }
    const { items, left } = this.withoutExcluded(sel, req.excludeIds);
    if (action.type === 'move') this.checkDestination(action.destFolderId, items);
    const todo = await this.stillToDo(sel.grouped ? this.pickPerConversation(items, action) : items, action, req.keepFlaggedPinned === true);

    const byId = new Map(todo.map((i) => [i.id, i]));
    const accept = (row: MessageRow): boolean => {
      const i = byId.get(row.id)!;
      return (
        row.folder_id === i.folderId &&
        (i.mid !== null ? row.message_id === i.mid : row.message_id === null && rowKey(row) === i.key) &&
        !left(row) &&
        !(req.keepFlaggedPinned && this.marked(row))
      );
    };
    const moved: MoveEntry[] = [];
    let total = todo.length;
    let done = 0;
    let failed = 0;
    let error: JobEnd['error'];
    ctl.progress({ done, total, failed });
    /** Of `done`: deleted for good. */
    let goneBefore = 0;
    this.moving = LEAVING.has(action.type);
    const size = new PartSize();
    try {
      for (const part of inParts(todo, size)) {
        if (ctl.cancelled) break;
        try {
          const r = await this.actions.applyPart(part.map((i) => i.id), action, {
            by: 'user',
            accept,
            trashOnly: req.confirm !== true,
            // In the transaction of the part, so it is true after a crash as well.
            inTx: (now, back, goneNow) => {
              const gone = goneBefore + goneNow;
              const moved = done - goneBefore + now.length + back.length;
              writeNote(this.ctx.db, RUNNING, { action: action.type, moved, gone, stayed: total - moved - gone } satisfies SelectionCut);
              goneBefore = gone;
            },
          });
          size.took(r.ms, part.length);
          moved.push(...r.moved);
          done += r.res.succeeded.length;
          failed += r.res.failed.length;
          total -= r.skipped;
          error ??= r.res.failed[0]?.error;
        } catch (e) {
          // Nothing of this part was changed. The rest would most likely fail the same way.
          error = toAppError(e);
          this.ctx.log.warn({ err: error.details ?? error.message }, 'a part of a big change failed');
          failed = total - done;
          break;
        }
        ctl.progress({ done, total, failed });
        await breathe();
      }
    } finally {
      if (this.moving && (!this.closing || done >= total)) writeNote(this.ctx.db, RUNNING, null);
      this.moving = false;
    }
    this.actions.watcher?.userActionDone();
    sel.usedAt = this.ctx.now();
    return {
      done,
      total,
      failed,
      ...(ctl.cancelled && !error && done + failed < total ? { stopped: true } : {}),
      ...(error ? { error } : {}),
      ...(moved.length > 0
        ? {
            undoToken: this.actions.rememberUndo(moved),
            undoCount: moved.length,
            unsure: this.actions.unanswered(new Set(moved.map((m) => m.id)), 'msgId'),
          }
        : {}),
    };
  }

  private marked(row: MessageRow): boolean {
    if (this.actions.isGmail(row.account_id)) return this.ctx.messages.copyMarked(row);
    return row.flag_flagged === 1 || row.pinned_at !== null || row.snoozed_until !== null;
  }

  /**
   * The snapshot without the rows the user unticked. Grouped: a row stands for its whole conversation, as it
   * was when the snapshot was made and as it is now. An id that cannot be matched to a conversation stops the
   * job: acting on something the user unticked would be worse than asking again.
   */
  private withoutExcluded(sel: Selection, excludeIds: MessageId[]): { items: Item[]; left: (row: MessageRow) => boolean } {
    if (excludeIds.length === 0) return { items: sel.items, left: () => false };
    const changed = () => new AppException('INVALID_INPUT', 'The list changed in the meantime. Select the messages again.');
    /** One message in several folders of a Gmail account. */
    const copies = new Set<string>();
    const mailOf = (accountId: string, mid: string | null, dateMs: number, size: number | null): string | null =>
      mid !== null && this.actions.isGmail(accountId) ? copyKey({ account_id: accountId, message_id: mid, date_ms: dateMs, size }) : null;
    const itemMail = (i: Item) => mailOf(i.accountId, i.mid, i.dateMs, i.size);
    const rowMail = (r: MessageRow) => mailOf(r.account_id, r.message_id, r.date_ms, r.size);
    const add = (k: string | null) => k !== null && copies.add(k);
    const isCopy = (k: string | null) => k !== null && copies.has(k);

    if (!sel.grouped) {
      const out = new Set(excludeIds);
      const inside = new Set<MessageId>();
      for (const i of sel.items) {
        if (!out.has(i.id)) continue;
        inside.add(i.id);
        add(itemMail(i));
      }
      // The list may have shown the copy in another folder: a search shows one of them, and so does the snapshot.
      const others = new Set<string>();
      for (const id of out) {
        if (inside.has(id)) continue;
        const row = this.ctx.messages.row(id);
        if (!row) throw changed();
        add(rowMail(row));
        if (row.message_id !== null) others.add(`${row.account_id}\n${row.message_id}`);
      }
      return {
        items: sel.items.filter((i) => !out.has(i.id) && !isCopy(itemMail(i)) && !(i.mid !== null && others.has(`${i.accountId}\n${i.mid}`))),
        left: (row) => isCopy(rowMail(row)),
      };
    }
    const out = new Set<string>();
    for (const id of excludeIds) {
      const then = sel.threadOf!.get(id);
      const row = this.ctx.messages.row(id);
      if (then === undefined && !row) throw changed();
      if (then !== undefined) out.add(then);
      if (row) {
        out.add(threadKey(row.account_id, row.thread_id, row.id));
        add(rowMail(row));
      }
    }
    for (const i of sel.items) if (out.has(i.thread)) add(itemMail(i));
    return {
      items: sel.items.filter((i) => !out.has(i.thread) && !isCopy(itemMail(i))),
      left: (row) => out.has(threadKey(row.account_id, row.thread_id, row.id)) || isCopy(rowMail(row)),
    };
  }

  private checkDestination(folderId: number, items: Item[]): void {
    const dest = this.ctx.folders.row(folderId);
    if (!dest) throw new AppException('NOT_FOUND', 'The destination folder was not found.');
    if (items.some((i) => i.accountId !== dest.account_id)) {
      throw new AppException('INVALID_INPUT', 'Messages can only be moved within the same account.');
    }
  }

  /** The same as for one conversation: "unread" and "flag" mark only the newest message of each. */
  private pickPerConversation(items: Item[], action: MessageAction): Item[] {
    const newestOnly = (action.type === 'markRead' && !action.read) || (action.type === 'flag' && action.flagged);
    if (!newestOnly) return items;
    const best = new Map<string, Item>();
    for (const i of items) {
      const b = best.get(i.thread);
      if (!b || i.dateMs > b.dateMs || (i.dateMs === b.dateMs && i.id > b.id)) best.set(i.thread, i);
    }
    return [...best.values()];
  }

  /**
   * Leave out what is not in its folder any more, and what is to be kept (`keep`: with a mark), so that the total is
   * from the start what will really be changed. (What changes later is seen when its part is done.)
   */
  private async stillToDo(items: Item[], action: MessageAction, keep: boolean): Promise<Item[]> {
    if (!LEAVING.has(action.type) && !keep) return items;
    const now = this.ctx.db.prepare(`SELECT folder_id, ${MARKED_SQL} FROM message WHERE id = ? AND flag_deleted = 0`).raw();
    const onGmail = keep ? this.markedOnGmail(new Set(items.map((i) => i.accountId))) : new Set<string>();
    const kept = (i: Item, marked: number): boolean =>
      marked === 1 || (onGmail.size > 0 && i.mid !== null && onGmail.has(copyKey({ account_id: i.accountId, message_id: i.mid, date_ms: i.dateMs, size: i.size })));
    const out: Item[] = [];
    for (const part of chunk(items, 5000)) {
      for (const i of part) {
        const [folderId, marked] = (now.get(i.id) ?? []) as [number?, number?];
        if (folderId === i.folderId && !(keep && kept(i, marked!))) out.push(i);
      }
      if (items.length > part.length) await breathe();
    }
    return out;
  }
}

type Raw = [number, string, number, string | null, string | null, number, number | null, number];
