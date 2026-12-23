import type {
  EmlOpenRes,
  AccountId,
  ApplyActionRes,
  ComposeMode,
  ConversationActRes,
  ConversationRow,
  Folder,
  FolderId,
  ListScope,
  MarkAllReadScope,
  UndoKind,
  MessageAction,
  MessageHeader,
  MessageId,
  PrepareComposeReq,
} from '../../../shared/ipc';
import { asAppError, call } from './api';
import { useApp } from '../store/app';
import { openIdOf, useList, type ListItem } from '../store/list';
import { useUi } from '../store/ui';
import { countMessages, useUndo } from '../store/undo';
import { LIST_KEEP_PLACE_EVENT } from './shortcuts';
import {
  CHUNK,
  LEAVING,
  allCount,
  allOf,
  askFirst,
  forGoodCount,
  messageCountOf,
  needsQuestion,
  runInParts,
  runSelection,
} from './bulk';
import { toast, toastError } from '../store/toasts';

/**
 * The message window sets this to take over the "message left" feedback (its own Undo panel),
 * because a toast in a window that closes would be lost.
 */
export interface LeaveInfo {
  label: string;
  token?: string;
  /** How many messages the token covers. */
  count: number;
  kind?: UndoKind;
}
let leaveHandler: ((info: LeaveInfo) => void) | null = null;
export function setLeaveHandler(fn: (info: LeaveInfo) => void): () => void {
  leaveHandler = fn;
  return () => {
    if (leaveHandler === fn) leaveHandler = null;
  };
}

export function folderById(id: FolderId): Folder | undefined {
  return useApp.getState().folders.find((f) => f.id === id);
}

function messagesOf(ids: MessageId[]): ListItem[] {
  const set = new Set(ids);
  return useList.getState().items.filter((m) => set.has(m.id));
}

/** The list rows (conversations) these ids stand for, when the list shows conversations. */
function conversationRows(ids: MessageId[]): ListItem[] | null {
  const st = useList.getState();
  if (!st.grouped || ids.length === 0) return null;
  const rows = ids.map((id) => st.items.find((m) => m.id === id));
  return rows.every((r) => !!r?.conv) ? (rows as ListItem[]) : null;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** Short folder name for toasts. */
export function folderTitle(f: Folder | undefined): string {
  if (!f) return 'folder';
  const names: Record<string, string> = {
    inbox: 'Inbox',
    drafts: 'Drafts',
    sent: 'Sent',
    archive: 'Archive',
    all: 'All Mail',
    junk: 'Spam',
    trash: 'Trash',
  };
  return (f.role && names[f.role]) || f.name;
}

function describe(action: MessageAction, n: number, permanent: boolean): string {
  const what = countMessages(n);
  switch (action.type) {
    case 'delete':
      return permanent ? `${what} deleted for good` : `${what} deleted`;
    case 'deletePermanent':
      return `${what} deleted for good`;
    case 'archive':
      return `${what} archived`;
    case 'spam':
      return `${what} moved to Spam`;
    case 'notSpam':
      return `${what} moved to Inbox`;
    case 'move':
      return `Moved ${what} to ${folderTitle(folderById(action.destFolderId))}`;
    default:
      return '';
  }
}

/** The word of the undo toast for a leaving action. */
export function undoKindOf(action: MessageAction): UndoKind {
  return action.type === 'delete' || action.type === 'archive' || action.type === 'spam' ? action.type : 'move';
}

/**
 * After messages left: an action with a token goes on the undo stack (and into the growing toast),
 * the rest gets a plain toast. In a message window the window's own panel takes it.
 */
function reportLeft(action: MessageAction, label: string, token: string | undefined, count: number): void {
  const kind = undoKindOf(action);
  if (leaveHandler) {
    if (token) useUndo.getState().push({ tokens: [token], count, kind });
    leaveHandler({ label, count, ...(token ? { token, kind } : {}) });
  } else if (token) {
    useUndo.getState().push({ tokens: [token], count, kind });
  } else {
    toast(label);
  }
}

/** The message to open after the open one leaves the list: the next one, else the one before. */
export function nextToSelect(ids: MessageId[]): MessageId | null {
  const { items, selectedIds, boxMode } = useList.getState();
  // Ticked rows leaving never opens another mail.
  if (boxMode || selectedIds.length !== 1 || !ids.includes(selectedIds[0]!)) return null;
  const gone = new Set(ids);
  const at = items.findIndex((m) => m.id === selectedIds[0]);
  for (let i = at + 1; i < items.length; i++) if (!gone.has(items[i]!.id)) return items[i]!.id;
  for (let i = at - 1; i >= 0; i--) if (!gone.has(items[i]!.id)) return items[i]!.id;
  return null;
}

/**
 * For rows that leave in bulk (there is no "next mail" to open): call before they are removed, then
 * run the result after. The focus goes to the row that moved into the first removed place, without
 * opening or selecting it. A single open mail does nothing here: its neighbour is opened instead.
 */
function keepPlace(ids: MessageId[], openedNext: boolean): () => void {
  const { items, selectedIds, focusId, boxMode } = useList.getState();
  const gone = new Set(ids);
  const single = !boxMode && selectedIds.length === 1 && gone.has(selectedIds[0]!);
  const at = items.findIndex((m) => gone.has(m.id));
  const mine = (focusId !== null && gone.has(focusId)) || selectedIds.some((id) => gone.has(id));
  if ((single && openedNext) || at < 0 || !mine) return () => undefined;
  return () => {
    const rest = useList.getState().items;
    const row = rest[Math.min(at, rest.length - 1)];
    if (!row) return;
    useList.getState().setFocus(row.id);
    const tell = () => window.dispatchEvent(new CustomEvent(LIST_KEEP_PLACE_EVENT, { detail: row.id }));
    // A narrow window has to draw the list again before it can take the focus.
    if (useUi.getState().mode === 'narrow') setTimeout(tell, 0);
    else tell();
  };
}

/**
 * Take rows off the screen after a delete, archive, move, spam, snooze or mute. When the open mail
 * is among them, Settings say what comes next: nothing (the focus moves to the row that slid into
 * the gap) or the next message.
 */
export function leaveRows(ids: MessageId[]): void {
  const next = useApp.getState().settings?.afterRemove === 'next' ? nextToSelect(ids) : null;
  const restore = keepPlace(ids, next !== null);
  const list = useList.getState();
  list.removeLocal(ids);
  if (next !== null) list.openNext(next);
  else if (useUi.getState().mode === 'narrow' && openIdOf(useList.getState()) === null) useUi.setState({ readerOpen: false });
  restore();
}

/**
 * Run an action on messages. Read and flag changes show instantly. Moves, deletes and spam
 * remove the rows at once, show an Undo toast, and come back by themselves if the server says no
 * (the engine then sends action:failed and messages:changed).
 */
export interface ApplyOptions {
  /** `deletePermanent` only: the user said yes in the confirm dialog. */
  confirm?: boolean;
  /** The user said yes to the question about a big action. */
  agreed?: boolean;
  keepFlaggedPinned?: boolean;
}

export async function applyToRealMessages(ids: MessageId[], action: MessageAction, opts: ApplyOptions = {}): Promise<boolean> {
  if (ids.length === 0) return false;
  if (action.type === 'deletePermanent' && !opts.confirm) return askPermanent(ids, null);
  const list = useList.getState();
  const msgs = messagesOf(ids);

  if (!LEAVING.includes(action.type)) {
    const before = new Map(msgs.map((m) => [m.id, m]));
    if (action.type === 'markRead') list.patch(ids, { seen: action.read });
    if (action.type === 'flag') list.patch(ids, { flagged: action.flagged });
    const revert = () => {
      const l = useList.getState();
      for (const [id, m] of before) l.patch([id], { seen: m.seen, flagged: m.flagged });
    };
    try {
      const res = await call('messages.apply', { messageIds: ids, action });
      if (res.failed.length > 0) {
        revert();
        toastError(res.failed[0]!.error.message);
        return res.succeeded.length > 0;
      }
      return true;
    } catch (e) {
      revert();
      toastError(asAppError(e).message);
      return false;
    }
  }

  const permanent =
    action.type === 'deletePermanent' ||
    (action.type === 'delete' && msgs.length > 0 && msgs.every((m) => folderById(m.folderId)?.role === 'trash'));
  leaveRows(ids);

  let res: ApplyActionRes;
  try {
    res = await call('messages.apply', { messageIds: ids, action, ...(opts.confirm ? { confirm: true } : {}) });
  } catch (e) {
    toastError(asAppError(e).message);
    void useList.getState().refresh();
    return false;
  }
  if (res.failed.length > 0) {
    toastError(res.failed[0]!.error.message);
    void useList.getState().refresh();
  }
  if (res.succeeded.length === 0) return false;
  const label = describe(action, res.succeeded.length, permanent || (action.type === 'delete' && !res.undoToken));
  reportLeft(action, label, res.undoToken, res.undoCount ?? res.succeeded.length);
  if (action.type === 'move') {
    const dest = folderById(action.destFolderId);
    if (dest) useUi.getState().rememberFolder(dest.accountId, dest.id);
  }
  return true;
}

/**
 * Run an action on the selected rows. With conversations on, the ids are rows of the list and the
 * action changes the messages of each conversation that are in the folder being viewed (3.10.3).
 * Otherwise they are message ids. Many rows are asked about first and sent in parts (0.8 C6).
 */
export async function applyToMessages(ids: MessageId[], action: MessageAction, opts: ApplyOptions = {}): Promise<boolean> {
  if (action.type === 'deletePermanent' && !opts.confirm) return askPermanent(ids, conversationRows(ids));
  const all = allOf(ids);
  const permanent = action.type === 'deletePermanent' || (action.type === 'delete' && ids.length > 0 && allInTrash(ids));
  if (!permanent && !opts.agreed && LEAVING.includes(action.type) && (needsQuestion(action, messageCountOf(ids)) || (action.type === 'delete' && forGoodCount(ids) > 0))) {
    const dest = action.type === 'move' ? folderTitle(folderById(action.destFolderId)) : '';
    const forGood = action.type === 'delete' && forGoodCount(ids) > 0;
    askFirst(ids, action, dest, (rest, keepFlaggedPinned) => {
      // The question named the mail that is deleted for good: that yes is the engine's `confirm`.
      void applyToMessages(rest, action, { agreed: true, keepFlaggedPinned, ...(forGood ? { confirm: true } : {}) });
    });
    return false;
  }
  if (action.type === 'move' && (all || ids.length > CHUNK)) rememberDestination(action.destFolderId);
  if (all) {
    return runSelection(all, action, {
      permanent,
      ...(opts.confirm ? { confirm: true } : {}),
      ...(opts.keepFlaggedPinned ? { keepFlaggedPinned: true } : {}),
    });
  }
  if (ids.length > CHUNK) {
    return runInParts(ids, action, {
      permanent,
      ...(opts.confirm ? { confirm: true } : {}),
      retry: (again) => {
        const listed = new Set(useList.getState().items.map((m) => m.id));
        void applyToMessages(again.filter((id) => listed.has(id)), action, { ...opts, agreed: true });
      },
    });
  }
  const rows = conversationRows(ids);
  if (rows) return applyToConversations(rows, action, opts);
  return applyToRealMessages(ids, action, opts);
}

function rememberDestination(id: FolderId): void {
  const dest = folderById(id);
  if (dest) useUi.getState().rememberFolder(dest.accountId, dest.id);
}

/** True when a delete of these rows is for good: they are all in Trash. */
function allInTrash(ids: MessageId[]): boolean {
  if (allOf(ids)) {
    const scope = useList.getState().scope;
    return scope?.kind === 'folder' && folderById(scope.folderId)?.role === 'trash';
  }
  const msgs = messagesOf(ids);
  return msgs.length > 0 && msgs.every((m) => folderById(m.folderId)?.role === 'trash');
}

/**
 * Shift+Delete, step 1: ask the engine what would be deleted (no `confirm`, so nothing changes), then
 * open the confirm dialog with that number. Step 2 is the dialog's button, which sends the same action
 * with `confirm: true` (DESIGN-SPEC 3.10.3). Returns false: nothing was deleted yet.
 */
async function askPermanent(ids: MessageId[], rows: ListItem[] | null): Promise<boolean> {
  const action: MessageAction = { type: 'deletePermanent' };
  try {
    let requires: boolean | undefined;
    let count = ids.length;
    const all = allOf(ids);
    if (all || ids.length > CHUNK) {
      // Too many for a dry run: the number is already known.
      requires = true;
      count = all ? allCount(all) : messageCountOf(ids);
    } else if (rows) {
      const scope = useList.getState().scope;
      if (!scope) return false;
      const res = await call('conversations.act', { threadIds: rows.map((r) => r.conv!.threadId), scope, action });
      requires = res.requiresConfirm;
      count = res.messageCount;
    } else {
      requires = (await call('messages.apply', { messageIds: ids, action })).requiresConfirm;
    }
    if (!requires) {
      // The engine did not ask (it always should): show what is really there.
      void useList.getState().refresh();
      return false;
    }
    if (count === 0) {
      toast('There is nothing to delete here.');
      return false;
    }
    useUi.getState().set({ confirmPermanent: { ids, count } });
    return false;
  } catch (e) {
    toastError(asAppError(e).message);
    return false;
  }
}

/** How many messages a delete-for-good of these list rows removes (a conversation counts its messages in this folder). */
export function permanentCount(ids: MessageId[]): number {
  return messageCountOf(ids);
}


function patchRows(ids: MessageId[], header: Partial<MessageHeader>, conv: (c: ConversationRow) => Partial<ConversationRow>): void {
  const set = new Set(ids);
  useList.setState((s) => ({
    items: s.items.map((m) => (set.has(m.id) ? { ...m, ...header, ...(m.conv ? { conv: { ...m.conv, ...conv(m.conv) } } : {}) } : m)),
  }));
}

/**
 * Delete or archive a conversation opened from a search result. There is no list row, so the views are named
 * here (lib/foundScopes); in each the engine picks the messages as for "Delete conversation" in that list.
 * One toast and one Undo for all of them.
 */
export async function actOnFoundConversation(threadId: string, scopes: ListScope[], action: { type: 'delete' | 'archive' }): Promise<void> {
  const tokens: string[] = [];
  let done = 0;
  let count = 0;
  let failed: string | null = null;
  try {
    for (const scope of scopes) {
      const res = await call('conversations.act', { threadIds: [threadId], scope, action });
      failed ??= res.failed[0]?.error.message ?? null;
      done += res.succeeded.length;
      if (res.undoToken) {
        tokens.push(res.undoToken);
        count += res.undoCount ?? res.messageCount;
      }
    }
  } catch (e) {
    failed = asAppError(e).message;
  }
  if (failed) toastError(failed);
  if (tokens.length > 0) useUndo.getState().push({ tokens, count, kind: undoKindOf(action) });
  else if (done > 0) toast(describe(action, done, action.type === 'delete'));
  else if (!failed) toast(action.type === 'delete' ? 'There is nothing to delete here.' : 'There is nothing to archive here.');
  void useList.getState().refresh();
}

async function applyToConversations(rows: ListItem[], action: MessageAction, opts: ApplyOptions = {}): Promise<boolean> {
  const list = useList.getState();
  const scope = list.scope;
  if (!scope) return false;
  const ids = rows.map((r) => r.id);
  const threadIds = rows.map((r) => r.conv!.threadId);

  if (!LEAVING.includes(action.type)) {
    const before = new Map(rows.map((m) => [m.id, m]));
    if (action.type === 'markRead') {
      patchRows(ids, { seen: action.read }, (c) => ({ unreadCount: action.read ? 0 : Math.max(1, c.unreadCount) }));
    }
    if (action.type === 'flag') patchRows(ids, { flagged: action.flagged }, () => ({ hasFlag: action.flagged }));
    const revert = () => {
      useList.setState((s) => ({ items: s.items.map((m) => before.get(m.id) ?? m) }));
    };
    try {
      const res = await call('conversations.act', { threadIds, scope, action });
      if (res.failed.length > 0) {
        revert();
        toastError(res.failed[0]!.error.message);
        return res.succeeded.length > 0;
      }
      return true;
    } catch (e) {
      revert();
      toastError(asAppError(e).message);
      return false;
    }
  }

  const permanent =
    action.type === 'deletePermanent' ||
    (action.type === 'delete' && rows.length > 0 && rows.every((m) => folderById(m.folderId)?.role === 'trash'));
  leaveRows(ids);

  let res: ConversationActRes;
  try {
    res = await call('conversations.act', { threadIds, scope, action, ...(opts.confirm ? { confirm: true } : {}) });
  } catch (e) {
    toastError(asAppError(e).message);
    void useList.getState().refresh();
    return false;
  }
  if (res.failed.length > 0) {
    toastError(res.failed[0]!.error.message);
    void useList.getState().refresh();
  }
  if (res.succeeded.length === 0) return false;
  const n = res.messageCount;
  const gone = permanent || (action.type === 'delete' && !res.undoToken);
  // Deleted for good is not part of the undo toast: it names the conversations.
  const label =
    gone && !(rows.length === 1 && n <= 1)
      ? `${rows.length === 1 ? 'Conversation' : `${rows.length} conversations`} deleted for good (${countMessages(n)})`
      : describe(action, n, gone);
  if (res.undoToken) useUndo.getState().push({ tokens: [res.undoToken], count: res.undoCount ?? n, kind: undoKindOf(action) });
  else toast(label);
  if (action.type === 'move') {
    const dest = folderById(action.destFolderId);
    if (dest) useUi.getState().rememberFolder(dest.accountId, dest.id);
  }
  return true;
}

/** One message of a conversation was marked read inside the open conversation: update its list row. */
export function noteThreadRead(threadId: string): void {
  useList.setState((s) => ({
    items: s.items.map((m) => {
      if (m.conv?.threadId !== threadId) return m;
      const unreadCount = Math.max(0, m.conv.unreadCount - 1);
      return { ...m, seen: unreadCount === 0, conv: { ...m.conv, unreadCount } };
    }),
  }));
}

/** Delete: asks first when the messages are already in Trash (that is final). */
export function deleteMessages(ids: MessageId[]): void {
  if (ids.length === 0) return;
  if (allInTrash(ids)) useUi.getState().set({ confirmPermanent: { ids, count: permanentCount(ids) } });
  else void applyToMessages(ids, { type: 'delete' });
}

/** Shift+Delete: delete for good, from any folder, after a confirmation. There is no Undo. */
export function deleteMessagesPermanently(ids: MessageId[]): void {
  if (ids.length === 0) return;
  void applyToMessages(ids, { type: 'deletePermanent' });
}

/** "Save as .eml...": the raw message into a file the user picks (needs a connection). */
export async function saveAsEml(messageId: MessageId): Promise<void> {
  try {
    const r = await call('messages.saveEml', { messageId });
    if (r.saved) {
      const path = r.path;
      toast(path ? `Saved to ${path}` : 'Message saved.', {
        duration: 8000,
        ...(path
          ? {
              actionLabel: 'Show in folder',
              onAction: () => void call('app.showItemInFolder', { path }).catch((e) => toastError(asAppError(e).message)),
            }
          : {}),
      });
    }
  } catch (e) {
    toastError(asAppError(e).message);
  }
}

export function moveMessages(ids: MessageId[], destFolderId: FolderId): Promise<boolean> {
  return applyToMessages(ids, { type: 'move', destFolderId });
}

/** Folder role of a message ("junk" decides between Spam and Not spam). */
export function roleOf(m: MessageHeader): Folder['role'] | undefined {
  return folderById(m.folderId)?.role;
}

export async function markAllRead(scope: MarkAllReadScope, what: string): Promise<void> {
  try {
    const r = await call('messages.markAllRead', { scope });
    toast(
      r.count === 0
        ? `Nothing to mark in ${what}.`
        : `${plural(r.count, 'message', 'messages')} in ${what} marked as read.`,
    );
    void useList.getState().refresh();
  } catch (e) {
    toastError(asAppError(e).message);
  }
}

export async function emptyFolder(folderId: FolderId): Promise<boolean> {
  try {
    const r = await call('folders.empty', { folderId });
    toast(r.deleted === 0 ? 'Nothing to delete.' : `${plural(r.deleted, 'message', 'messages')} deleted for good.`);
    void useList.getState().refresh();
    return true;
  } catch (e) {
    toastError(asAppError(e).message);
    return false;
  }
}

// ---------- compose ----------
export function openCompose(req: PrepareComposeReq): void {
  call('compose.openWindow', req).catch((e) => toastError(asAppError(e).message));
}

/** Account the user is looking at, for "New mail" (undefined = let the engine choose). */
export function currentAccountId(): AccountId | undefined {
  const { view } = useUi.getState();
  if (view.kind === 'account') return view.accountId;
  if (view.kind === 'folder') return folderById(view.folderId)?.accountId;
  if (view.kind === 'search') return view.accountId ?? undefined;
  return undefined;
}

export function newMessage(): void {
  const accountId = currentAccountId();
  openCompose({ mode: 'new', ...(accountId ? { accountId } : {}) });
}

/**
 * The message to reply to in a conversation: the newest one that is not yours; if every message is
 * yours, the newest one (3.10.3).
 */
export async function replyTargetOf(c: ConversationRow): Promise<MessageId> {
  if (!c.latest.fromMe || c.count < 2) return c.latest.id;
  const scope = useList.getState().scope ?? undefined;
  const res = await call('conversations.get', { threadId: c.threadId, accountId: c.accountId, ...(scope ? { scope } : {}) });
  const real = res.messages.filter((m) => !m.isDraft);
  const theirs = real.filter((m) => !m.fromMe);
  return (theirs[theirs.length - 1] ?? real[real.length - 1])?.header.id ?? c.latest.id;
}

export function composeFrom(mode: Exclude<ComposeMode, 'new'>, id: MessageId | undefined): void {
  if (id === undefined) {
    toast('Select a message first.');
    return;
  }
  const row = conversationRows([id])?.[0];
  if (row?.conv && row.conv.latest.fromMe && row.conv.count > 1) {
    replyTargetOf(row.conv)
      .then((target) => openCompose({ mode, sourceMessageId: target }))
      .catch((e) => toastError(asAppError(e).message));
    return;
  }
  openCompose({ mode, sourceMessageId: id });
}

/**
 * Reply, Reply all or Forward of a message from an opened .eml file. The engine builds the draft at
 * once (so the file window may close afterwards), then the compose window opens on it.
 */
export function composeFromEml(token: string, mode: Exclude<ComposeMode, 'new'>): void {
  call('eml.compose', { token, mode })
    .then((r) => call('compose.openWindow', { mode, draftId: r.draftId }))
    .catch((e) => toastError(asAppError(e).message));
}

/** Shows what opening .eml files gave back: one toast per problem, and the "first 5 of 8" notice (DESIGN-SPEC 3.14.4). */
export function reportEmlResult(res: EmlOpenRes): void {
  for (const e of res.errors) toastError(e.message);
  if (res.notice) toast(res.notice);
}

/** Ctrl+O and the "Open .eml file..." command: the Windows file picker, then the chosen files open (3.14.2). */
export function pickEmlFiles(): void {
  call('eml.pickFiles').then(reportEmlResult, (e) => toastError(asAppError(e).message));
}

/** Files dropped on the main window (3.14.2). Main checks every path again. */
export function openDroppedFiles(files: File[]): void {
  const paths = files.map((f) => window.api.pathForFile(f));
  if (paths.length === 0) return;
  call('eml.openPaths', { paths }).then(reportEmlResult, (e) => toastError(asAppError(e).message));
}

/** Open a draft from the Drafts folder in the compose window. */
export function editDraft(id: MessageId): void {
  openCompose({ mode: 'new', draftMessageId: id });
}

/** Open a message in its own window (DESIGN-SPEC 3.9). Drafts open in compose instead. */
export function openInWindow(m: MessageHeader): void {
  if (m.draft || roleOf(m) === 'drafts') {
    editDraft(m.id);
    return;
  }
  call('message.openWindow', { messageId: m.id }).catch((e) => toastError(asAppError(e).message));
}

export function describeError(e: unknown): string {
  return asAppError(e).message;
}
