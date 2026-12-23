// Big actions on many ticked rows (DESIGN-SPEC 0.8 C6): the confirm question, sending in parts with
// a progress line and Stop, and "Select all" over rows that are not loaded (a job in the engine).
import { create } from 'zustand';
import type {
  ApplyActionRes,
  ConversationActRes,
  JobProgress,
  MessageAction,
  MessageId,
  SelectionSnapshot,
  UndoKind,
} from '../../../shared/ipc';
import { asAppError, call } from './api';
import { LIST_KEEP_PLACE_EVENT } from './shortcuts';
import { useApp } from '../store/app';
import { hideRows, useList, type AllSelected, type ListItem } from '../store/list';
import { useUi } from '../store/ui';
import { countMessages, useUndo } from '../store/undo';
import { toast, toastError } from '../store/toasts';

/** Rows sent in one call. The engine takes 1,000 at most. */
export const CHUNK = 500;
/** A delete of more messages than this asks first. */
export const ASK_DELETE_OVER = 100;
/** Archive, spam and move of more messages than this ask first. */
export const ASK_MOVE_OVER = 500;
/** More messages than this show a progress line with Stop. */
const PROGRESS_OVER = 500;
/** More messages than this: the question warns that it takes time. */
const SLOW_OVER = 1000;

export const LEAVING: MessageAction['type'][] = [
  'move',
  'archive',
  'delete',
  'deletePermanent',
  'spam',
  'notSpam',
];

const messagesInRow = (m: ListItem) => m.conv?.folderMessageIds.length ?? 1;

export interface BulkQuestion {
  /** Accounts and their message counts. Shown only when there is more than one. */
  perAccount: { name: string; count: number; flaggedPinned: number }[];
  total: number;
  flaggedPinned: number;
  title: (count: number) => string;
  button: string;
  /** Of them: messages of an account without a Trash folder, so they are deleted for good. */
  forGood: number;
  /** Of `forGood`: flagged or pinned, so they stay when the user keeps those. */
  forGoodFlagged: number;
  onYes: (keepFlaggedPinned: boolean) => void;
}

/** The parts of a "Select all" that sit in accounts without a Trash folder. */
function withoutTrash(ids: MessageId[]): SelectionSnapshot['perAccount'] {
  const folders = useApp.getState().folders;
  return (allOf(ids)?.snap.perAccount ?? []).filter(
    (a) => !folders.some((f) => f.accountId === a.accountId && f.role === 'trash'),
  );
}

/** "Select all" delete: how many of the messages have no Trash folder to go to. */
export function forGoodCount(ids: MessageId[]): number {
  return withoutTrash(ids).reduce((n, a) => n + a.messages, 0);
}

interface BulkState {
  question: BulkQuestion | null;
  progress: { jobId: string; verb: string; done: number; total: number } | null;
  stopping: boolean;
  ask: (q: BulkQuestion | null) => void;
  stop: () => void;
  /** A `job:progress` event of the engine. */
  event: (e: JobProgress) => void;
}

// Jobs that are waited for, by id: several can run at once (a server search beside a clean-up).
const listeners = new Map<string, (e: JobProgress) => void>();

/** Hear every `job:progress` of one job. Returns the way to stop listening. */
export function watchJob(jobId: string, on: (e: JobProgress) => void): () => void {
  listeners.set(jobId, on);
  return () => void listeners.delete(jobId);
}

export const useBulk = create<BulkState>((set, get) => ({
  question: null,
  progress: null,
  stopping: false,
  ask: (question) => set({ question }),
  stop: () => {
    const p = get().progress;
    if (!p || get().stopping) return;
    set({ stopping: true });
    if (listeners.has(p.jobId)) {
      call('job.cancel', { jobId: p.jobId }).catch((e) => toastError(asAppError(e).message));
    }
  },
  event: (e) => {
    const p = get().progress;
    if (p?.jobId === e.jobId && !e.finished)
      set({ progress: { ...p, done: e.done, total: e.total } });
    listeners.get(e.jobId)?.(e);
  },
}));

/** True when these ids are the ticked rows of a "Select all" that reaches past the loaded rows. */
export function allOf(ids: MessageId[]): AllSelected | null {
  const { all, selectedIds } = useList.getState();
  if (!all) return null;
  if (ids === selectedIds) return all;
  if (ids.length < 2 || ids.length !== selectedIds.length) return null;
  const ticked = new Set(selectedIds);
  return ids.every((id) => ticked.has(id)) ? all : null;
}

export const allCount = (all: AllSelected) => Math.max(0, all.snap.messages - all.excludedMessages);

/** Of them: flagged or pinned. (What the user unticked stays anyway: it is not in `allCount` either.) */
function allKept(all: AllSelected): number {
  const off = new Set(
    useList
      .getState()
      .items.filter((m) => all.excluded.has(m.id))
      .flatMap((m) => m.conv?.folderMessageIds ?? [m.id]),
  );
  return all.snap.flaggedPinnedIds.filter((id) => !off.has(id)).length;
}

function rowsOf(ids: MessageId[]): ListItem[] {
  const set = new Set(ids);
  return useList.getState().items.filter((m) => set.has(m.id));
}

/** How many messages these list rows (or the whole "Select all") stand for. */
export function messageCountOf(ids: MessageId[]): number {
  const all = allOf(ids);
  if (all) return allCount(all);
  const rows = rowsOf(ids);
  return rows.reduce((n, m) => n + messagesInRow(m), 0) + (ids.length - rows.length);
}

const isFlaggedOrPinned = (m: ListItem) => m.flagged || !!m.pinned || !!m.conv?.hasFlag;

export function needsQuestion(action: MessageAction, count: number): boolean {
  if (action.type === 'delete') return count > ASK_DELETE_OVER;
  if (
    action.type === 'archive' ||
    action.type === 'spam' ||
    action.type === 'notSpam' ||
    action.type === 'move'
  ) {
    return count > ASK_MOVE_OVER;
  }
  return false;
}

function questionWords(
  action: MessageAction,
  dest: string,
): { title: (n: number) => string; button: string } {
  const m = (n: number) => countMessages(n);
  switch (action.type) {
    case 'archive':
      return { title: (n) => `Archive ${m(n)}?`, button: 'Archive' };
    case 'spam':
      return { title: (n) => `Move ${m(n)} to Spam?`, button: 'Move to Spam' };
    case 'notSpam':
      return { title: (n) => `Move ${m(n)} to Inbox?`, button: 'Move' };
    case 'move':
      return { title: (n) => `Move ${m(n)} to ${dest}?`, button: 'Move' };
    default:
      return { title: (n) => `Move ${m(n)} to Trash?`, button: 'Move to Trash' };
  }
}

export const takesLong = (count: number) => count > SLOW_OVER;

/**
 * Show the question before a big action. `run` gets the rows to act on (without the flagged and
 * pinned ones when the user keeps them) and whether they are kept.
 */
export function askFirst(
  ids: MessageId[],
  action: MessageAction,
  dest: string,
  run: (ids: MessageId[], keepFlaggedPinned: boolean) => void,
): void {
  const forGood = action.type === 'delete' ? forGoodCount(ids) : 0;
  const all = allOf(ids);
  const accounts = useApp.getState().accounts;
  const name = (id: string) => accounts.find((a) => a.id === id)?.displayName ?? 'Account';
  const counts = new Map<string, number>();
  const kept = new Map<string, number>();
  let flaggedPinned = 0;
  let rows: ListItem[] = [];
  if (all) {
    for (const a of all.snap.perAccount) {
      counts.set(a.accountId, a.messages);
      kept.set(a.accountId, a.flaggedPinned);
    }
    flaggedPinned = allKept(all);
  } else {
    rows = rowsOf(ids);
    for (const m of rows) {
      counts.set(m.accountId, (counts.get(m.accountId) ?? 0) + messagesInRow(m));
      if (isFlaggedOrPinned(m)) {
        flaggedPinned += messagesInRow(m);
        kept.set(m.accountId, (kept.get(m.accountId) ?? 0) + messagesInRow(m));
      }
    }
  }
  const total = messageCountOf(ids);
  useBulk.getState().ask({
    // Unticked rows are not taken off the account numbers of the snapshot: show them only when they add up.
    perAccount:
      all && all.excludedMessages > 0
        ? []
        : [...counts].map(([id, count]) => ({
            name: name(id),
            count,
            flaggedPinned: kept.get(id) ?? 0,
          })),
    total,
    flaggedPinned: Math.min(flaggedPinned, total),
    forGood,
    forGoodFlagged: forGood > 0 ? withoutTrash(ids).reduce((n, a) => n + a.flaggedPinned, 0) : 0,
    ...questionWords(action, dest),
    onYes: (keep) => {
      const kept = keep && !all ? new Set(rows.filter(isFlaggedOrPinned).map((m) => m.id)) : null;
      run(kept ? ids.filter((id) => !kept.has(id)) : ids, keep);
    },
  });
}

function verbOf(action: MessageAction, permanent: boolean): string {
  if (permanent) return 'Deleting';
  switch (action.type) {
    case 'delete':
      return 'Moving to Trash';
    case 'archive':
      return 'Archiving';
    case 'spam':
      return 'Moving to Spam';
    case 'markRead':
    case 'flag':
      return 'Marking';
    default:
      return 'Moving';
  }
}

const DONE_WORDS: Record<UndoKind, string> = {
  delete: 'moved to Trash',
  archive: 'archived',
  spam: 'moved to Spam',
  move: 'moved',
};

function busy(): boolean {
  if (!useBulk.getState().progress) return false;
  toast('Wait until the current task is done.');
  return true;
}

function begin(jobId: string, verb: string, total: number): void {
  if (total <= PROGRESS_OVER) return;
  useBulk.setState({ progress: { jobId, verb, done: 0, total }, stopping: false });
  useUndo.setState({ announce: `${verb}, ${countMessages(total)}` });
}

const end = () => useBulk.setState({ progress: null, stopping: false });

/** The rows leave at once; focus goes to the row that moved into the first removed place. */
function takeAway(ids: MessageId[]): void {
  const { items, removeLocal } = useList.getState();
  const gone = new Set(ids);
  const at = items.findIndex((m) => gone.has(m.id));
  removeLocal(ids);
  const rest = useList.getState().items;
  const row = rest[Math.min(Math.max(0, at), rest.length - 1)];
  if (row) {
    useList.getState().setFocus(row.id);
    window.dispatchEvent(new CustomEvent(LIST_KEEP_PLACE_EVENT, { detail: row.id }));
  }
  if (useUi.getState().mode === 'narrow' && useList.getState().heldId === null)
    useUi.setState({ readerOpen: false });
}

interface Outcome {
  tokens: string[];
  done: number;
  /** How many of them the tokens put back. */
  undoable: number;
  failed: number;
  total: number;
  stopped: boolean;
  error: string | null;
  retry: (() => void) | null;
  /** Part of it was deleted for good: what has no undo. */
  forGood?: boolean;
}

function report(action: MessageAction, permanent: boolean, o: Outcome): void {
  if (o.done > 0 && permanent) toast(`${countMessages(o.done)} deleted for good`);
  else if (o.done > 0 && o.tokens.length > 0) {
    const kind: UndoKind =
      action.type === 'delete' || action.type === 'archive' || action.type === 'spam'
        ? action.type
        : 'move';
    const gone = o.forGood ? o.done - o.undoable : 0;
    const note =
      gone > 0
        ? `${countMessages(o.undoable)} moved to Trash. ${countMessages(gone)} deleted for good.`
        : o.stopped
          ? `${countMessages(o.done)} ${DONE_WORDS[kind]}.`
          : null;
    useUndo.getState().push({
      tokens: o.tokens,
      count: o.undoable,
      kind,
      ...(note ? { note: o.stopped ? `${note} Stopped.` : note } : {}),
    });
  } else if (o.done > 0 && o.forGood) toast(`${countMessages(o.done)} deleted for good`);
  // A long read or flag change has no toast: say that it ended.
  if (o.total > PROGRESS_OVER && !LEAVING.includes(action.type)) {
    useUndo.setState({ announce: `${countMessages(o.done)} changed.` });
  }
  if (o.failed > 0 || o.error) {
    const moved = LEAVING.includes(action.type) ? 'moved' : 'changed';
    const text =
      o.failed > 0
        ? `${o.done.toLocaleString('en-US')} ${moved}. ${o.failed.toLocaleString('en-US')} failed.`
        : o.error!;
    toastError(text, o.retry ? { actionLabel: 'Try again', onAction: o.retry } : {});
  }
}

/** Ticked rows that are loaded: send them in parts, as one undo step. */
export async function runInParts(
  ids: MessageId[],
  action: MessageAction,
  opts: { confirm?: boolean; permanent: boolean; retry: (ids: MessageId[]) => void },
): Promise<boolean> {
  if (busy()) return false;
  const list = useList.getState();
  const rows = rowsOf(ids);
  const byId = new Map(rows.map((m) => [m.id, m]));
  const grouped =
    list.grouped && !!list.scope && rows.length === ids.length && rows.every((m) => !!m.conv);
  const scope = list.scope;
  const leaving = LEAVING.includes(action.type);
  const total = messageCountOf(ids);
  const jobId = `parts-${Date.now()}`;
  const out: Outcome = {
    tokens: [],
    done: 0,
    undoable: 0,
    failed: 0,
    total,
    stopped: false,
    error: null,
    retry: null,
  };
  const again: MessageId[] = [];
  const partOfMore = ids.length > CHUNK ? { partOfMore: true } : {};

  begin(jobId, verbOf(action, opts.permanent), total);
  if (leaving) {
    const gone = new Set(ids);
    hideRows((id) => gone.has(id));
    takeAway(ids);
  } else if (action.type === 'markRead') list.patch(ids, { seen: action.read });
  else if (action.type === 'flag') list.patch(ids, { flagged: action.flagged });

  try {
    for (let i = 0; i < ids.length; i += CHUNK) {
      if (useBulk.getState().stopping) {
        out.stopped = true;
        break;
      }
      const part = ids.slice(i, i + CHUNK);
      try {
        const res: ApplyActionRes | ConversationActRes = grouped
          ? await call('conversations.act', {
              threadIds: part.map((id) => byId.get(id)!.conv!.threadId),
              scope: scope!,
              action,
              ...(opts.confirm ? { confirm: true } : {}),
              ...partOfMore,
            })
          : await call('messages.apply', {
              messageIds: part,
              action,
              ...(opts.confirm ? { confirm: true } : {}),
              ...partOfMore,
            });
        const changed = grouped ? (res as ConversationActRes).messageCount : res.succeeded.length;
        out.done += changed;
        if (res.undoToken) {
          out.tokens.push(res.undoToken);
          out.undoable += res.undoCount ?? changed;
        }
        if (res.failed.length > 0) {
          out.failed += res.failed.length;
          out.error = res.failed[0]!.error.message;
          again.push(...part);
        }
      } catch (e) {
        out.failed += part.reduce(
          (n, id) => n + (byId.has(id) ? messagesInRow(byId.get(id)!) : 1),
          0,
        );
        out.error = asAppError(e).message;
        again.push(...part);
      }
      const p = useBulk.getState().progress;
      if (p?.jobId === jobId) useBulk.setState({ progress: { ...p, done: out.done } });
    }
  } finally {
    hideRows(null);
    end();
  }
  // What was not moved comes back.
  if (leaving || out.failed > 0) await useList.getState().refresh();
  if (again.length > 0) out.retry = () => opts.retry(again);
  report(action, opts.permanent, out);
  return out.done > 0;
}

/** True when another big action runs; says so. */
export function jobBusy(): boolean {
  return busy();
}

/**
 * Start an engine job and wait for its end, with the progress toast (and Stop) when it is big.
 * An Error: the job never started.
 */
export async function waitForJob(
  jobId: string,
  verb: string,
  total: number,
  start: () => Promise<unknown>,
): Promise<JobProgress | Error> {
  let settle: (e: JobProgress | Error) => void = () => undefined;
  const ended = new Promise<JobProgress | Error>((resolve) => (settle = resolve));
  const stopListening = watchJob(jobId, (e) => e.finished && settle(e));
  begin(jobId, verb, total);
  start().catch((e) => settle(new Error(asAppError(e).message)));
  try {
    return await ended;
  } finally {
    stopListening();
    if (useBulk.getState().progress?.jobId === jobId) end();
  }
}

/** "Select all" past the loaded rows: one job in the engine, followed by `job:progress` events. */
export async function runSelection(
  all: AllSelected,
  action: MessageAction,
  opts: { confirm?: boolean; permanent: boolean; keepFlaggedPinned?: boolean },
): Promise<boolean> {
  if (busy()) return false;
  const jobId = crypto.randomUUID();
  const leaving = LEAVING.includes(action.type);
  const { snap, excluded } = all;
  const total = Math.max(0, allCount(all) - (opts.keepFlaggedPinned ? allKept(all) : 0));
  const req = {
    jobId,
    selectionId: snap.selectionId,
    action,
    excludeIds: [...excluded],
    ...(opts.keepFlaggedPinned ? { keepFlaggedPinned: true } : {}),
    ...(opts.confirm ? { confirm: true } : {}),
  };

  // A delete can also remove mail for good (accounts without a Trash folder): say what happens.
  const folders = useApp.getState().folders;
  const forGood =
    action.type === 'delete' && !opts.permanent
      ? snap.perAccount
          .filter((a) => !folders.some((f) => f.accountId === a.accountId && f.role === 'trash'))
          .reduce((n, a) => n + a.messages - (opts.keepFlaggedPinned ? a.flaggedPinned : 0), 0)
      : 0;
  const permanent = opts.permanent || (forGood > 0 && forGood >= total);

  const run = async (): Promise<boolean> => {
    if (busy()) return false;
    const list = useList.getState();
    const ticked = list.selectedIds;
    if (leaving) {
      hideRows((id) => id <= snap.maxId && !excluded.has(id));
      list.clearSelection();
      takeAway(ticked);
    } else if (action.type === 'markRead') list.patch(ticked, { seen: action.read });
    else if (action.type === 'flag') list.patch(ticked, { flagged: action.flagged });
    let end_: JobProgress | Error;
    try {
      end_ = await waitForJob(jobId, verbOf(action, permanent || forGood > 0), total, () =>
        call('selection.apply', req),
      );
    } finally {
      hideRows(null);
    }
    await useList.getState().refresh();
    if (end_ instanceof Error) {
      toastError(end_.message);
      return false;
    }
    report(action, permanent, {
      forGood: forGood > 0,
      tokens: end_.undoToken ? [end_.undoToken] : [],
      done: end_.done,
      undoable: end_.undoCount ?? end_.done,
      failed: end_.failed,
      total,
      stopped: !!end_.stopped,
      error: end_.error?.message ?? null,
      // The snapshot is kept for a while: the same job again takes what is still there.
      retry: end_.failed > 0 ? () => void run() : null,
    });
    return end_.done > 0;
  };
  return run();
}
