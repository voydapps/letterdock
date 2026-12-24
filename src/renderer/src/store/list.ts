import { create } from 'zustand';
import type {
  AppError,
  ConversationRow,
  SearchRes,
  FolderId,
  ListScope,
  MessageHeader,
  MessageId,
  PageCursor,
  SelectionSnapshot,
} from '../../../shared/ipc';
import { asAppError, call } from '../lib/api';
import { useApp } from './app';
import { scopeOf, useUi, type View } from './ui';

export const PAGE = 50;

/** "Select all" past the loaded rows: a snapshot held by the engine, minus what the user unticked. */
export interface AllSelected {
  snap: SelectionSnapshot;
  /** Row ids the user unticked. */
  excluded: Set<MessageId>;
  /** How many messages those rows stand for (a conversation counts its messages). */
  excludedMessages: number;
}

// Rows a running job is moving: a reload in the middle of it must not put them back on screen.
let hidden: ((id: MessageId) => boolean) | null = null;
export function hideRows(test: ((id: MessageId) => boolean) | null): void {
  hidden = test;
}
const visible = <T extends { id: MessageId }>(rows: T[]): T[] => (hidden ? rows.filter((m) => !hidden!(m.id)) : rows);

const messagesInRow = (m: ListItem): number => m.conv?.folderMessageIds.length ?? 1;

/** With "Select all" on, every loaded row of the snapshot is ticked unless it was unticked. */
function syncAll(s: Pick<ListState, 'all' | 'items'>): Partial<ListState> {
  const all = s.all;
  if (!all) return {};
  return { selectedIds: s.items.filter((m) => m.id <= all.snap.maxId && !all.excluded.has(m.id)).map((m) => m.id) };
}

/** True when every loaded row is ticked (the header check box, the "select all" banner). */
export function allLoadedTicked(s: Pick<ListState, 'boxMode' | 'selectedIds' | 'items'>): boolean {
  if (!s.boxMode || s.items.length === 0 || s.selectedIds.length < s.items.length) return false;
  const ticked = new Set(s.selectedIds);
  return s.items.every((m) => ticked.has(m.id));
}

/**
 * A row of the list. With "Group messages into conversations" on, each row is a conversation: it
 * looks like the newest message of the conversation (same id, subject, date) and carries the whole
 * `ConversationRow` in `conv`. Selection, keys, grouping by date and drag work on it like on a message.
 */
export type ListItem = MessageHeader & { conv?: ConversationRow };

/** Turn a conversation into a list row. `folderId` is the folder being viewed (0 in combined views). */
export function conversationItem(row: ConversationRow, folderId: number): ListItem {
  return {
    id: row.latest.id,
    accountId: row.accountId,
    folderId,
    uid: 0,
    messageIdHeader: null,
    subject: row.latest.title,
    from: row.latest.from,
    to: row.latest.to ?? [],
    cc: [],
    date: row.latest.date,
    snippet: row.latest.snippet,
    seen: row.unreadCount === 0,
    flagged: row.hasFlag,
    answered: row.answered === true,
    draft: false,
    hasAttachments: row.hasAttachment,
    size: null,
    bodyCached: true,
    threadId: row.threadId,
    ...(row.forwarded ? { forwarded: true as const } : {}),
    ...(row.pinned ? { pinned: true } : {}),
    ...(row.muted ? { muted: true } : {}),
    ...(row.snoozeReturnedAt ? { snoozeReturnedAt: row.snoozeReturnedAt } : {}),
    conv: row,
  };
}

/** Views that can show conversations (not search, Outbox or Scheduled). */
export function canGroup(view: View): boolean {
  return ['all', 'unread', 'flagged', 'account', 'folder'].includes(view.kind);
}

/** True when the list shows conversations for this view (setting on and a view that supports it). */
export function wantsGrouped(view: View): boolean {
  return !!useApp.getState().settings?.groupConversations && canGroup(view);
}

export interface SearchInfo {
  query: string;
  accountId: string | null;
  parsedFilters: string[];
  totalApprox: number;
  coverage: { messagesIndexed: number; bodiesIndexed: number };
  /** Set after "Search on server": how many new messages the server added. */
  serverAdded: number | null;
}

interface ListState {
  key: string;
  scope: ListScope | null;
  /** Set instead of `scope` while a search is on screen. */
  search: SearchInfo | null;
  serverSearching: boolean;
  searchSort: 'rank' | 'date';
  setSearchSort: (sort: 'rank' | 'date') => void;
  unreadOnly: boolean;
  /** Rows are conversations (see ListItem). */
  grouped: boolean;
  /** Set instead of `scope` while the Snoozed view is on screen (DESIGN-SPEC 3.13.2). */
  snoozed: { accountId: string | null } | null;
  items: ListItem[];
  /** The first `pinnedCount` items are the pinned ones (the "Pinned" group, DESIGN-SPEC 3.13.6). */
  pinnedCount: number;
  nextCursor: PageCursor | null;
  canLoadOlder: boolean;
  endReached: boolean;
  /** The server had nothing to give yet, and the start is not reached: not asked again until the user wants it. */
  olderPaused: boolean;
  loadOlderAgain: () => Promise<void>;
  total: number | null;
  loading: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  error: AppError | null;

  selectedIds: MessageId[];
  anchorId: MessageId | null;
  focusId: MessageId | null;
  selectMode: boolean;
  /**
   * Rows are being ticked (check box, x, select mode). `selectedIds` then holds only the ticked rows:
   * it is what actions apply to, and nothing is opened by it. The open mail is `heldId`.
   * When false, one selected row is the open mail (read it through `openIdOf`).
   */
  boxMode: boolean;
  heldId: MessageId | null;
  /**
   * Rows of an unread-only list that were read while open. They stay on screen (shown as read) while
   * they are selected, and leave the list when the selection moves on or the view changes.
   */
  stickyIds: MessageId[];
  /** "Select all 2,340" is on. `selectedIds` then holds the loaded rows of it. */
  all: AllSelected | null;
  /** Opened by itself after the open mail left: not marked read until the user touches it. */
  autoId: MessageId | null;
  /** Open a row without the user asking for it. */
  openNext: (id: MessageId) => void;

  load: (view: View, unreadOnly: boolean, grouped?: boolean) => Promise<void>;
  loadMore: () => Promise<void>;
  /** Re-read what is loaded; `extra` asks for that many more rows (used when paging by a sort key). */
  refresh: (extra?: number) => Promise<void>;
  patch: (ids: MessageId[], p: Partial<ListItem>) => void;
  /** Drop rows from the screen right away (optimistic move / delete). */
  removeLocal: (ids: MessageId[]) => void;
  searchOnServer: () => Promise<void>;

  selectOnly: (id: MessageId) => void;
  /** Ctrl+click and select mode: add or remove a row. */
  toggle: (id: MessageId) => void;
  /** The row's check box (or x, or a tap in select mode): never opens, a mail that is only open does not join. */
  tick: (id: MessageId) => void;
  rangeTo: (id: MessageId) => void;
  /** Ticks every loaded row. */
  selectAll: () => void;
  /** Ticks everything the snapshot holds, loaded or not. */
  selectEverything: (snap: SelectionSnapshot) => void;
  /** Ticks or unticks exactly these rows on top of `base` (press-and-drag on the tick strip). */
  paint: (base: MessageId[], ids: MessageId[], on: boolean) => void;
  /** Shift+click on a tick strip: ticks from the last ticked (or open) row to this one. */
  tickRange: (id: MessageId) => void;
  clearSelection: () => void;
  setSelectMode: (on: boolean) => void;
  setFocus: (id: MessageId | null) => void;
}

let seq = 0;

// `grouped` stays the last element: load() compares keys without it to keep the selection when the setting flips.
const scopeKey = (scope: ListScope, unreadOnly: boolean, sortKey: string, grouped = false) =>
  JSON.stringify([scope, unreadOnly, sortKey, grouped]);

/** Sort and direction of the conversation list, as one string (part of the list key). */
function currentSortKey(): string {
  const { sort, direction } = useUi.getState().listSort;
  return `${sort}:${direction}`;
}

/** The folder a conversation list is about (0 when it mixes folders). */
function scopeFolderId(scope: ListScope): number {
  return scope.kind === 'folder' ? scope.folderId : 0;
}

interface Page {
  items: ListItem[];
  nextCursor: PageCursor | null;
  canLoadOlderFromServer: boolean;
  total: number | null;
  /** First page only: pinned items (not repeated in `items`). */
  pinned?: ListItem[];
}

/** One page of messages or of conversations. */
async function fetchPage(
  scope: ListScope,
  cursor: PageCursor | null,
  limit: number,
  unreadOnly: boolean,
  grouped: boolean,
): Promise<Page> {
  // `nextCursor` goes back unchanged, together with the same sort and direction (it carries the sort key).
  const { sort, direction } = useUi.getState().listSort;
  if (grouped) {
    const res = await call('conversations.list', { scope, cursor, limit, unreadOnly, sort, direction });
    const folderId = scopeFolderId(scope);
    const { pinned, ...rest } = res;
    return {
      ...rest,
      items: res.items.map((r) => conversationItem(r, folderId)),
      ...(pinned && pinned.length > 0 ? { pinned: pinned.map((r) => conversationItem(r, folderId)) } : {}),
    };
  }
  return call('messages.list', { scope, cursor, limit, unreadOnly, sort, direction });
}

/** Cursor for "the page after this row". A conversation pages by its newest message id. */
function cursorAfter(m: ListItem | undefined): PageCursor | null {
  if (!m) return null;
  return { date: m.date, id: m.conv ? Math.max(...m.conv.messageIds, m.id) : m.id };
}
const SEARCH_LIMIT = 300;

/** Results arrive best match first; "Newest first" re-sorts them here. */
function orderSearch(items: MessageHeader[], sort: 'rank' | 'date'): MessageHeader[] {
  const rankOf = (m: MessageHeader) => (m as MessageHeader & { rank?: number }).rank ?? 0;
  return sort === 'date'
    ? [...items].sort((a, b) => b.date - a.date || b.id - a.id)
    : [...items].sort((a, b) => rankOf(a) - rankOf(b));
}

async function runSearch(query: string, accountId: string | null): Promise<SearchRes> {
  const res = await call('search.local', { query, ...(accountId ? { accountId } : {}), limit: SEARCH_LIMIT });
  return { ...res, items: [...res.items].sort((a, b) => a.rank - b.rank) };
}

/** Folders on the server that `sync.loadOlder` should be called for, for this scope. */
function olderFolderIds(scope: ListScope): FolderId[] {
  const { folders, accounts } = useApp.getState();
  const enabled = new Set(accounts.filter((a) => a.enabled).map((a) => a.id));
  switch (scope.kind) {
    case 'folder':
      return [scope.folderId];
    case 'accountInbox':
      return folders.filter((f) => f.accountId === scope.accountId && f.role === 'inbox').map((f) => f.id);
    case 'unifiedInbox':
    case 'unifiedUnread':
      return folders.filter((f) => f.role === 'inbox' && enabled.has(f.accountId)).map((f) => f.id);
    default:
      return [];
  }
}

/** True when the list only shows unread mail: Unread view, "Filter: Unread", or a search with is:unread. */
function isUnreadFiltered(s: Pick<ListState, 'scope' | 'unreadOnly' | 'search'>): boolean {
  if (s.search) return /(^|\s)is:unread(\s|$)/i.test(s.search.query);
  return s.unreadOnly || s.scope?.kind === 'unifiedUnread';
}

/**
 * Put back the open row of an unread-only list when a reload no longer has it (it was read, so the
 * server no longer lists it as unread). It goes back right after the row that was above it.
 * Rows read through a multi-selection are not "open", so they leave at once.
 */
function withSticky(
  cur: Pick<ListState, 'items' | 'pinnedCount' | 'selectedIds' | 'stickyIds' | 'scope' | 'unreadOnly' | 'search' | 'boxMode' | 'heldId'>,
  items: ListItem[],
  pinnedCount: number,
): { items: ListItem[]; pinnedCount: number; stickyIds: MessageId[] } {
  if (!isUnreadFiltered(cur)) return { items, pinnedCount, stickyIds: [] };
  const open = openIdOf(cur);
  const want = new Set(cur.stickyIds.filter((id) => cur.selectedIds.includes(id) || id === open));
  if (open !== null) want.add(open);
  const have = new Set(items.map((m) => m.id));
  const out = items.slice();
  let pinned = pinnedCount;
  const kept: MessageId[] = [];
  cur.items.forEach((row, idx) => {
    if (!want.has(row.id)) return;
    if (have.has(row.id)) return;
    let at = 0;
    for (let j = idx - 1; j >= 0; j--) {
      const k = out.findIndex((m) => m.id === cur.items[j]!.id);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    const asRead: ListItem = { ...row, seen: true, ...(row.conv ? { conv: { ...row.conv, unreadCount: 0 } } : {}) };
    out.splice(at, 0, asRead);
    have.add(row.id);
    if (idx < cur.pinnedCount && at <= pinned) pinned++;
    kept.push(row.id);
  });
  return { items: out, pinnedCount: pinned, stickyIds: kept };
}

/** The new "unticked" list after rows were ticked or unticked under "Select all". */
function withExcluded(s: ListState, ids: MessageId[], on: boolean): AllSelected | null {
  const all = s.all;
  if (!all) return null;
  const excluded = new Set(all.excluded);
  let n = all.excludedMessages;
  const rows = new Map(s.items.map((m) => [m.id, m]));
  for (const id of ids) {
    const row = rows.get(id);
    if (!row || id > all.snap.maxId || excluded.has(id) !== on) continue;
    if (on) excluded.delete(id);
    else excluded.add(id);
    n += (on ? -1 : 1) * messagesInRow(row);
  }
  return { snap: all.snap, excluded, excludedMessages: n };
}

/** Ticking ends: the open mail (if any) is the selection again. */
function leaveBoxMode(s: ListState): Partial<ListState> {
  const open = s.boxMode ? s.heldId : null;
  return { boxMode: false, heldId: null, all: null, selectedIds: open !== null ? [open] : [], anchorId: open };
}

/** Outside select mode, unticking (or losing) the last ticked row ends the ticking. */
function settle(s: ListState): Partial<ListState> {
  if (!s.boxMode || s.selectedIds.length > 0) return {};
  // With nothing ticked on screen "Select all" ends too: there would be nothing to act on by.
  if (!s.selectMode) return leaveBoxMode(s);
  return s.all ? { all: null } : {};
}

/** Drop sticky rows that are no longer selected or open (the user moved on). */
function dropSticky(s: ListState): Partial<ListState> {
  if (s.stickyIds.length === 0) return {};
  const open = openIdOf(s);
  const keep = new Set(s.stickyIds.filter((id) => s.selectedIds.includes(id) || id === open));
  const gone = new Set(s.stickyIds.filter((id) => !keep.has(id)));
  if (gone.size === 0) return {};
  return {
    items: s.items.filter((m) => !gone.has(m.id)),
    pinnedCount: s.items.slice(0, s.pinnedCount).filter((m) => !gone.has(m.id)).length,
    stickyIds: [...keep],
    focusId: s.focusId !== null && gone.has(s.focusId) ? null : s.focusId,
    anchorId: s.anchorId !== null && gone.has(s.anchorId) ? null : s.anchorId,
  };
}

export const useList = create<ListState>((set, get) => ({
  key: '',
  scope: null,
  search: null,
  serverSearching: false,
  searchSort: 'rank',
  setSearchSort(sort) {
    set((cur) => ({ searchSort: sort, items: orderSearch(cur.items, sort) }));
  },
  unreadOnly: false,
  grouped: false,
  snoozed: null,
  items: [],
  pinnedCount: 0,
  nextCursor: null,
  canLoadOlder: false,
  endReached: false,
  olderPaused: false,
  loadOlderAgain: () => {
    set({ olderPaused: false });
    return get().loadMore();
  },
  total: null,
  loading: false,
  loadingMore: false,
  refreshing: false,
  error: null,
  selectedIds: [],
  anchorId: null,
  focusId: null,
  selectMode: false,
  boxMode: false,
  heldId: null,
  stickyIds: [],
  all: null,
  autoId: null,
  openNext: (id) => {
    get().selectOnly(id);
    set({ autoId: id });
  },

  async load(view, unreadOnly, groupedArg) {
    if (view.kind === 'search') return loadSearch(view.query, view.accountId, set, get);
    if (view.kind === 'snoozed') return loadSnoozed(view.accountId, set, get);
    const scope = scopeOf(view);
    const grouped = groupedArg ?? wantsGrouped(view);
    const key = scopeKey(scope, unreadOnly, currentSortKey(), grouped);
    const mine = ++seq;
    const prev = get();
    const sameScope = prev.key === key;
    // Turning the setting on or off keeps the same mail selected: the conversation that holds the
    // selected message, or the newest message of the selected conversation.
    const baseKey = (k: string) => k.slice(0, k.lastIndexOf(','));
    const toggled = !sameScope && prev.key !== '' && baseKey(prev.key) === baseKey(key) && !prev.search;
    const carryIds = toggled
      ? prev.items
          .filter((m) => (prev.boxMode ? m.id === prev.heldId : prev.selectedIds.includes(m.id)))
          .flatMap((m) => (m.conv ? m.conv.messageIds : [m.id]))
      : [];
    set({
      key,
      scope,
      search: null,
      snoozed: null,
      unreadOnly,
      grouped,
      loading: true,
      error: null,
      ...(sameScope
        ? {}
        : {
            items: [],
            pinnedCount: 0,
            nextCursor: null,
            canLoadOlder: false,
            endReached: false,
            olderPaused: false,
            total: null,
            selectedIds: [],
            anchorId: null,
            focusId: null,
            selectMode: false,
            boxMode: false,
            heldId: null,
            stickyIds: [],
            all: null,
          }),
    });
    try {
      const res = await fetchPage(scope, null, PAGE, unreadOnly, grouped);
      if (mine !== seq) return;
      const pinned = res.pinned ?? [];
      const all = visible(pinned.length > 0 ? [...pinned, ...res.items] : res.items);
      const carried = carryIds.length
        ? all.find((m) => (m.conv ? m.conv.messageIds.some((i) => carryIds.includes(i)) : carryIds.includes(m.id)))
        : undefined;
      const merged = sameScope ? withSticky(get(), all, pinned.length) : { items: all, pinnedCount: pinned.length, stickyIds: [] };
      // Selected rows that are not on the reloaded page must not be counted (or acted on).
      const pageIds = new Set(merged.items.map((m) => m.id));
      const onPage = (id: MessageId | null) => id !== null && pageIds.has(id);
      const kept = get().selectedIds.filter(onPage);
      const held = get().heldId;
      set({
        ...merged,
        selectedIds: kept,
        heldId: onPage(held) ? held : null,
        nextCursor: res.nextCursor,
        canLoadOlder: res.canLoadOlderFromServer,
        total: res.total,
        loading: false,
        ...(carried ? { selectedIds: [carried.id], anchorId: carried.id, focusId: carried.id } : {}),
      });
      set(syncAll(get()));
      set(settle(get()));
    } catch (e) {
      if (mine !== seq) return;
      set({ loading: false, error: asAppError(e) });
    }
  },

  async loadMore() {
    const s = get();
    if (!s.scope || s.loading || s.loadingMore || s.error) return;
    const scope = s.scope;
    const mine = seq;
    if (s.nextCursor) {
      set({ loadingMore: true });
      try {
        const res = await fetchPage(scope, s.nextCursor, PAGE, s.unreadOnly, s.grouped);
        if (mine !== seq) return;
        const have = new Set(get().items.map((m) => m.id));
        set({
          items: [...get().items, ...visible(res.items).filter((m) => !have.has(m.id))],
          nextCursor: res.nextCursor,
          canLoadOlder: res.canLoadOlderFromServer,
          loadingMore: false,
        });
        set(syncAll(get()));
      } catch (e) {
        if (mine === seq) set({ loadingMore: false, error: asAppError(e) });
      }
      return;
    }
    if (s.canLoadOlder && !s.endReached && !s.olderPaused) {
      set({ loadingMore: true });
      try {
        let fetched = 0;
        let reachedStart = true;
        for (const folderId of olderFolderIds(scope)) {
          const r = await call('sync.loadOlder', { folderId });
          fetched += r.fetched;
          reachedStart &&= r.reachedStart;
        }
        if (mine !== seq) return;
        if (fetched === 0) {
          // Nothing came: the end only when every folder says so.
          set({ loadingMore: false, ...(reachedStart ? { endReached: true } : { olderPaused: true }) });
          return;
        }
        // Sender and Subject sorts page by a sort key the UI never builds, and oldest-first puts the
        // older mail at the top: read the list again from the top, one page longer. Newest-first date
        // order can continue after the last row.
        const ls = useUi.getState().listSort;
        if (ls.sort !== 'date' || ls.direction === 'asc') {
          const before = get().items.length;
          await get().refresh(PAGE);
          if (mine !== seq) return;
          // Nothing new shows (the Unread filter, for one): the end only when the server says so.
          const nothing = reachedStart ? { endReached: true } : { olderPaused: true };
          set((cur) => ({ loadingMore: false, ...(cur.items.length <= before ? nothing : {}) }));
          return;
        }
        const last = get().items[get().items.length - 1];
        const res = await fetchPage(scope, cursorAfter(last), PAGE, s.unreadOnly, s.grouped);
        if (mine !== seq) return;
        const have = new Set(get().items.map((m) => m.id));
        const fresh = visible(res.items).filter((m) => !have.has(m.id));
        set({
          items: [...get().items, ...fresh],
          nextCursor: res.nextCursor,
          canLoadOlder: res.canLoadOlderFromServer,
          endReached: fresh.length === 0 && !res.nextCursor && reachedStart,
          olderPaused: fresh.length === 0 && !res.nextCursor && !reachedStart,
          loadingMore: false,
        });
        set(syncAll(get()));
      } catch (e) {
        if (mine === seq) set({ loadingMore: false, error: asAppError(e) });
      }
    }
  },

  /** Re-read everything already loaded (called when messages:changed arrives). */
  async refresh(extra = 0) {
    const s = get();
    if (s.search) {
      if (s.loading) return;
      const mine = seq;
      try {
        const res = await runSearch(s.search.query, s.search.accountId);
        if (mine !== seq) return;
        set((cur) => {
          const m = withSticky(cur, visible(orderSearch(res.items, cur.searchSort)), 0);
          const ids = new Set(m.items.map((x) => x.id));
          return {
            items: m.items,
            stickyIds: m.stickyIds,
            search: cur.search && { ...cur.search, parsedFilters: res.parsedFilters, totalApprox: res.totalApprox },
            selectedIds: cur.selectedIds.filter((id) => ids.has(id)),
            heldId: cur.heldId !== null && ids.has(cur.heldId) ? cur.heldId : null,
            focusId: cur.focusId !== null && ids.has(cur.focusId) ? cur.focusId : null,
          };
        });
        set(syncAll(get()));
        set(settle(get()));
      } catch {
        /* the next event retries */
      }
      return;
    }
    if (s.snoozed) {
      if (s.loading) return;
      const mine = seq;
      try {
        const items = await readSnoozed(s.snoozed.accountId);
        if (mine !== seq) return;
        const ids = new Set(items.map((m) => m.id));
        set((cur) => ({
          items,
          total: items.length,
          selectedIds: cur.selectedIds.filter((id) => ids.has(id)),
          heldId: cur.heldId !== null && ids.has(cur.heldId) ? cur.heldId : null,
          focusId: cur.focusId !== null && ids.has(cur.focusId) ? cur.focusId : null,
        }));
        set(settle(get()));
      } catch {
        /* the next event retries */
      }
      return;
    }
    if (!s.scope || s.loading) return;
    const scope = s.scope;
    const mine = seq;
    const want = Math.max(PAGE, s.items.length) + extra;
    const grouped = s.grouped;
    set({ refreshing: true });
    try {
      let items: ListItem[] = [];
      let pinned: ListItem[] = [];
      let cursor: PageCursor | null = null;
      let last: Page | null = null;
      for (let i = 0; i < 10; i++) {
        const res: Page = await fetchPage(scope, cursor, Math.min(200, want - items.length || PAGE), s.unreadOnly, grouped);
        if (i === 0 && res.pinned) pinned = res.pinned;
        items = items.concat(res.items);
        last = res;
        if (!res.nextCursor || items.length >= want) break;
        cursor = res.nextCursor;
      }
      if (mine !== seq || !last) return;
      const fin: Page = last;
      if (pinned.length > 0) items = [...pinned, ...items];
      items = visible(items);
      set((cur) => {
        // A conversation gets a new newest message (a new id): keep it selected by its thread.
        let present = new Set<MessageId>();
        const keep = (id: number | null): number | null => {
          if (id === null) return null;
          if (present.has(id)) return id;
          const old = cur.items.find((m) => m.id === id);
          const thread = old?.conv?.threadId;
          return thread ? (items.find((m) => m.conv?.threadId === thread)?.id ?? null) : null;
        };
        const m = withSticky(cur, items, pinned.length);
        items = m.items;
        present = new Set(items.map((x) => x.id));
        const selectedIds = [...new Set(cur.selectedIds.map(keep).filter((x): x is number => x !== null))];
        return {
          items,
          pinnedCount: m.pinnedCount,
          stickyIds: m.stickyIds,
          nextCursor: fin.nextCursor,
          canLoadOlder: fin.canLoadOlderFromServer,
          total: fin.total !== null ? fin.total + m.stickyIds.length : cur.total,
          refreshing: false,
          error: null,
          selectedIds,
          heldId: keep(cur.heldId),
          focusId: keep(cur.focusId),
          anchorId: keep(cur.anchorId),
        };
      });
      set(syncAll(get()));
      set(settle(get()));
    } catch {
      if (mine === seq) set({ refreshing: false });
    }
  },

  patch(ids, p) {
    const set_ = new Set(ids);
    set({ items: get().items.map((m) => (set_.has(m.id) ? { ...m, ...p } : m)) });
  },

  removeLocal(ids) {
    const gone = new Set(ids);
    set((cur) => ({
      all: withExcluded(cur, ids, false),
      items: cur.items.filter((m) => !gone.has(m.id)),
      pinnedCount: cur.items.slice(0, cur.pinnedCount).filter((m) => !gone.has(m.id)).length,
      selectedIds: cur.selectedIds.filter((id) => !gone.has(id)),
      focusId: cur.focusId !== null && gone.has(cur.focusId) ? null : cur.focusId,
      anchorId: cur.anchorId !== null && gone.has(cur.anchorId) ? null : cur.anchorId,
      stickyIds: cur.stickyIds.filter((id) => !gone.has(id)),
      heldId: cur.heldId !== null && gone.has(cur.heldId) ? null : cur.heldId,
    }));
    set(settle(get()));
  },

  async searchOnServer() {
    const s = get().search;
    if (!s || get().serverSearching) return;
    set({ serverSearching: true });
    try {
      const accountIds = s.accountId ? [s.accountId] : undefined;
      const r = await call('search.server', { query: s.query, ...(accountIds ? { accountIds } : {}) });
      const res = await runSearch(s.query, s.accountId);
      set((cur) => ({
        serverSearching: false,
        items: orderSearch(res.items, cur.searchSort),
        search: cur.search && {
          ...cur.search,
          parsedFilters: res.parsedFilters,
          totalApprox: res.totalApprox,
          serverAdded: r.added,
        },
      }));
    } catch (e) {
      set({ serverSearching: false });
      throw e;
    }
  },

  selectOnly: (id) => {
    // Opening a mail ends any ticking and select mode.
    set({ selectedIds: [id], anchorId: id, focusId: id, boxMode: false, heldId: null, selectMode: false, all: null, autoId: null });
    set(dropSticky(get()));
  },
  toggle: (id) => {
    const cur = get().selectedIds;
    const on = !cur.includes(id);
    set({
      selectedIds: on ? [...cur, id] : cur.filter((x) => x !== id),
      all: withExcluded(get(), [id], on),
      anchorId: id,
      focusId: id,
    });
    set(settle(get()));
    set(dropSticky(get()));
  },
  tick: (id) => {
    enterBoxMode(set, get);
    get().toggle(id);
  },
  rangeTo: (id) => {
    const { items, anchorId } = get();
    const a = items.findIndex((m) => m.id === (anchorId ?? id));
    const b = items.findIndex((m) => m.id === id);
    if (a < 0 || b < 0) return get().selectOnly(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    set({ selectedIds: items.slice(lo, hi + 1).map((m) => m.id), focusId: id, all: null });
    set(dropSticky(get()));
  },
  selectAll: () => {
    if (get().items.length === 0) return;
    enterBoxMode(set, get);
    set({ selectedIds: get().items.map((m) => m.id), all: null });
    set(dropSticky(get()));
  },
  selectEverything: (snap) => {
    enterBoxMode(set, get);
    set({ all: { snap, excluded: new Set(), excludedMessages: 0 } });
    set(syncAll(get()));
  },
  paint: (base, ids, on) => {
    enterBoxMode(set, get);
    const next = new Set(base);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    const s = get();
    const before = new Set(s.selectedIds);
    const added = [...next].filter((id) => !before.has(id));
    const removed = s.selectedIds.filter((id) => !next.has(id));
    const all = withExcluded({ ...s, all: withExcluded(s, added, true) }, removed, false);
    set({ selectedIds: [...next], all, anchorId: ids[ids.length - 1] ?? s.anchorId });
    set(settle(get()));
    set(dropSticky(get()));
  },
  tickRange: (id) => {
    enterBoxMode(set, get);
    get().rangeTo(id);
  },
  clearSelection: () => {
    if (get().selectMode) set({ selectedIds: [], anchorId: null, all: null });
    else set(leaveBoxMode(get()));
    set(dropSticky(get()));
  },
  setSelectMode: (on) => {
    if (on) {
      enterBoxMode(set, get);
      set({ selectMode: true });
    } else {
      set({ selectMode: false });
      set(leaveBoxMode(get()));
    }
    set(dropSticky(get()));
  },
  setFocus: (id) => set({ focusId: id }),
}));

/** Start ticking: the open mail is set aside and is not part of the ticked rows. */
function enterBoxMode(set: (p: Partial<ListState>) => void, get: () => ListState): void {
  const s = get();
  if (s.boxMode) return;
  const open = openIdOf(s);
  set({ boxMode: true, heldId: open, selectedIds: open !== null ? [] : s.selectedIds });
}

/** The Snoozed view: every snoozed message, soonest wake time first (DESIGN-SPEC 3.13.2). */
async function readSnoozed(accountId: string | null): Promise<ListItem[]> {
  const res = await call('snooze.list', accountId ? { accountId } : {});
  return res
    .slice()
    .sort((a, b) => a.snoozedUntil - b.snoozedUntil || a.header.id - b.header.id)
    .map((x) => ({ ...x.header, snoozedUntil: x.snoozedUntil }));
}

async function loadSnoozed(
  accountId: string | null,
  set: (p: Partial<ListState> | ((s: ListState) => Partial<ListState>)) => void,
  get: () => ListState,
): Promise<void> {
  const key = JSON.stringify(['snoozed', accountId]);
  const mine = ++seq;
  const same = get().key === key;
  set({
    key,
    scope: null,
    search: null,
    snoozed: { accountId },
    loading: true,
    error: null,
    unreadOnly: false,
    grouped: false,
    pinnedCount: 0,
    nextCursor: null,
    canLoadOlder: false,
    endReached: true,
    ...(same ? {} : { items: [], total: null, selectedIds: [], anchorId: null, focusId: null, selectMode: false, boxMode: false, heldId: null, stickyIds: [], all: null }),
  });
  try {
    const items = await readSnoozed(accountId);
    if (mine !== seq) return;
    set({
      items,
      total: items.length,
      loading: false,
      selectedIds: get().selectedIds.filter((id) => items.some((m) => m.id === id)),
      heldId: items.some((m) => m.id === get().heldId) ? get().heldId : null,
    });
    set(settle(get()));
  } catch (e) {
    if (mine !== seq) return;
    set({ loading: false, error: asAppError(e) });
  }
}

async function loadSearch(
  query: string,
  accountId: string | null,
  set: (p: Partial<ListState> | ((s: ListState) => Partial<ListState>)) => void,
  get: () => ListState,
): Promise<void> {
  const key = JSON.stringify(['search', query, accountId]);
  const mine = ++seq;
  const same = get().key === key;
  set({
    key,
    scope: null,
    loading: true,
    error: null,
    unreadOnly: false,
    grouped: false,
    snoozed: null,
    pinnedCount: 0,
    ...(same
      ? {}
      : {
          items: [],
          nextCursor: null,
          canLoadOlder: false,
          endReached: true,
          total: null,
          selectedIds: [],
          anchorId: null,
          focusId: null,
          selectMode: false,
          boxMode: false,
          heldId: null,
          stickyIds: [],
          all: null,
          search: { query, accountId, parsedFilters: [], totalApprox: 0, coverage: { messagesIndexed: 0, bodiesIndexed: 0 }, serverAdded: null },
        }),
  });
  try {
    const res = await runSearch(query, accountId);
    if (mine !== seq) return;
    set((cur) => {
      const ordered = orderSearch(res.items, cur.searchSort);
      const merged = same ? withSticky(cur, ordered, 0) : { items: ordered };
      return {
        ...merged,
        selectedIds: cur.selectedIds.filter((id) => merged.items.some((m) => m.id === id)),
        heldId: merged.items.some((m) => m.id === cur.heldId) ? cur.heldId : null,
        loading: false,
        nextCursor: null,
        canLoadOlder: false,
        endReached: true,
        total: res.items.length,
        search: {
          query,
          accountId,
          parsedFilters: res.parsedFilters,
          totalApprox: res.totalApprox,
          coverage: res.coverage,
          serverAdded: same ? (cur.search?.serverAdded ?? null) : null,
        },
      };
    });
    set(settle(get()));
  } catch (e) {
    if (mine !== seq) return;
    set({ loading: false, error: asAppError(e) });
  }
}

/** The message shown in the reading pane. While rows are ticked it is the one that was open before. */
export function openIdOf(s: Pick<ListState, 'selectedIds'> & Partial<Pick<ListState, 'boxMode' | 'heldId'>>): MessageId | null {
  if (s.boxMode) return s.heldId ?? null;
  return s.selectedIds.length === 1 ? s.selectedIds[0]! : null;
}

/**
 * What keys and commands act on: the ticked or selected rows, else the open mail. In select mode the arrows move only
 * the cursor, so with nothing ticked it is the row under the cursor, never the mail that happens to be open.
 */
export function targetIds(s: Pick<ListState, 'selectedIds' | 'boxMode' | 'heldId' | 'selectMode' | 'focusId'>): MessageId[] {
  if (s.selectedIds.length > 0) return s.selectedIds;
  if (s.selectMode) return s.focusId !== null ? [s.focusId] : [];
  const open = openIdOf(s);
  return open !== null ? [open] : [];
}
