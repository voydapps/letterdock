import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as RKE, type MouseEvent as RME, type PointerEvent as RPE } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Account, Address, ConversationSort, DraftSyncState, Folder } from '../../../../shared/ipc';
import { Icon } from '../../components/Icon';
import {
  AccountBadge,
  Banner,
  Button,
  EmptyState,
  IconButton,
  Initials,
  Skeleton,
  openMenuAt,
  useMenu,
  type MenuEntry,
} from '../../components/ui';
import { neverUnread, useApp } from '../../store/app';
import { useList, type ListItem } from '../../store/list';
import { GROUP_HEADING_H, ROW_HEIGHT, defaultDirection, isUnified, useUi, type Density, type View } from '../../store/ui';
import { useAccountColor, useAccountMap } from '../../lib/hooks';
import {
  applyToMessages,
  composeFrom,
  deleteMessages,
  editDraft,
  markAllRead,
  moveMessages,
  openInWindow,
  roleOf,
} from '../../lib/actions';
import { call } from '../../lib/api';
import { LIST_KEEP_PLACE_EVENT, LIST_MOVE_EVENT } from '../../lib/shortcuts';
import { endDrag, startDrag } from '../../lib/dnd';
import { snoozeGroup } from '../../lib/snooze';
import { dateRuns, groupRuns } from '../../lib/listGroups';
import { inText, rowWhenText, whenText } from '../../lib/schedule';
import { allMuted, allPinned, canMute, canSnoozeRole, openSnoozeMenu, setMuted, setPinned, snoozeMenuEntries, unsnoozeMessages } from '../../lib/light';
import { canPinHere } from '../../lib/pinRules';
import { isValidEmail, listDate, fullDate, repliedLabel, senderName } from '../../lib/format';
import { Highlight, searchTerms } from '../../lib/search';
import { reportActionError, toastError } from '../../store/toasts';
import { folderLabel } from '../sidebar/Sidebar';
import { SidebarToggle } from '../sidebar/SidebarToggle';
import { SearchEmpty, SearchHeader, SearchNotes } from './SearchBits';
import { HeaderCheck, SelectAllBanner } from './SelectAll';
import { strip, useStripPaint } from './useStripPaint';
import { countMessages } from '../../store/undo';
import { cleanUpRows, cleanUpSender, senderOfRow, sendersOfRows } from '../../store/cleanup';
import { canMakeRuleFrom, createRuleFromSender } from '../rules/ruleActions';
import { ConversationParticipants, participantText } from './ConversationBits';
import { allOf } from '../../lib/bulk';
import { copyText } from '../../lib/clipboard';

type Flat =
  | { type: 'header'; key: string; label: string; count: number; collapsed: boolean; pinned?: boolean }
  | { type: 'row'; key: string; msg: ListItem; index: number; label: string };

export function viewTitle(view: View, accounts: Account[], folders: Folder[]): string {
  switch (view.kind) {
    case 'all':
      return 'All inboxes';
    case 'unread':
      return 'Unread (all accounts)';
    case 'flagged':
      return 'Flagged (all accounts)';
    case 'account': {
      const a = accounts.find((x) => x.id === view.accountId);
      return `${a?.displayName ?? 'Account'} / Inbox`;
    }
    case 'folder': {
      const f = folders.find((x) => x.id === view.folderId);
      const a = accounts.find((x) => x.id === f?.accountId);
      return f ? `${a?.displayName ?? ''} / ${folderLabel(f)}` : 'Folder';
    }
    case 'outbox':
      return 'Outbox';
    case 'scheduled': {
      if (view.accountId === null) return 'Scheduled · all accounts';
      const a = accounts.find((x) => x.id === view.accountId);
      return `${a?.displayName ?? 'Account'} / Scheduled`;
    }
    case 'snoozed': {
      if (view.accountId === null) return 'Snoozed · all accounts';
      const a = accounts.find((x) => x.id === view.accountId);
      return `${a?.displayName ?? 'Account'} / Snoozed`;
    }
    case 'search':
      return `Results for "${view.query}"`;
    case 'senders':
      return 'Senders';
    case 'sender':
      return view.name ?? view.address;
  }
}

export function MessageList({ className }: { className?: string }) {
  const view = useUi((s) => s.view);
  const mode = useUi((s) => s.mode);
  // Sent and Drafts have no "Unread only": the filter chosen elsewhere does not count there.
  const unreadOnly = useUi((s) => s.unreadOnly && !(s.view.kind === 'folder' && neverUnread(s.view.folderId)));
  const density = useUi((s) => s.density);
  const accounts = useApp((s) => s.accounts);
  const folders = useApp((s) => s.folders);
  const epoch = useApp((s) => s.epoch);
  const loaded = useApp((s) => s.loaded);
  const items = useList((s) => s.items);
  const pinnedCount = useList((s) => s.pinnedCount);
  const loading = useList((s) => s.loading);
  const refreshing = useList((s) => s.refreshing);
  const loadingMore = useList((s) => s.loadingMore);
  const error = useList((s) => s.error);
  const nextCursor = useList((s) => s.nextCursor);
  const canLoadOlder = useList((s) => s.canLoadOlder);
  const endReached = useList((s) => s.endReached);
  const olderPaused = useList((s) => s.olderPaused);
  const selectedIds = useList((s) => s.selectedIds);
  const focusId = useList((s) => s.focusId);
  const selectMode = useList((s) => s.selectMode);
  const boxMode = useList((s) => s.boxMode);
  const heldId = useList((s) => s.heldId);
  const search = useList((s) => s.search);
  const groupedRows = useList((s) => s.grouped);
  const searchSort = useList((s) => s.searchSort);
  const terms = useMemo(() => (search ? searchTerms(search.query) : []), [search]);
  const accountMap = useAccountMap();
  const colorOf = useAccountColor();
  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const groupSetting = useApp((s) => !!s.settings?.groupConversations);
  const listSort = useUi((s) => s.listSort);
  const unified = isUnified(view);
  const alwaysBadge = useUi((s) => s.showAccountBadge);
  // "Always" means on every row, even with one account. Otherwise only in combined views with 2+ accounts.
  const showBadge = alwaysBadge || (unified && accountMap.size >= 2);
  const rowH = ROW_HEIGHT[density];

  // (Re)load whenever the view, the filter, or the whole data set changes.
  useEffect(() => {
    if (!loaded) return;
    void useList.getState().load(view, unreadOnly);
  }, [view, unreadOnly, loaded, epoch, groupSetting, listSort]);

  // ----- scope accounts, for banners and sync state -----
  const scopeAccountIds = useMemo(() => {
    if (view.kind === 'account') return [view.accountId];
    if (view.kind === 'folder') {
      const f = folderMap.get(view.folderId);
      return f ? [f.accountId] : [];
    }
    return accounts.filter((a) => a.enabled).map((a) => a.id);
  }, [view, accounts, folderMap]);

  // ----- flatten groups + rows -----
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const flat = useMemo<Flat[]>(() => {
    const out: Flat[] = [];
    const now = Date.now();
    const snoozedView = view.kind === 'snoozed';
    // The "Pinned" group comes first and cannot be collapsed (DESIGN-SPEC 3.13.6).
    const pc = snoozedView || search ? 0 : pinnedCount;
    if (pc > 0) {
      out.push({ type: 'header', key: 'h:pinned', label: 'Pinned', count: pc, collapsed: false, pinned: true });
      items.slice(0, pc).forEach((m, index) => out.push({ type: 'row', key: `m:${m.id}`, msg: m, index, label: '' }));
    }
    const rest = pc > 0 ? items.slice(pc) : items;
    if (!snoozedView && ((search && searchSort === 'rank') || (!search && listSort.sort !== 'date'))) {
      // Best-match order, or sorted by sender or subject: no date groups (DESIGN-SPEC 3.5).
      rest.forEach((m, i) => out.push({ type: 'row', key: `m:${m.id}`, msg: m, index: pc + i, label: '' }));
      return out;
    }
    // Runs of neighbouring rows in engine order. The engine puts mail back from snooze before the rest
    // (Date sort, newest first), so it forms one "Back from snooze" group at the top and every date label
    // below it appears once (the collapsed state is kept per label).
    const runs = snoozedView
      ? groupRuns(rest, (m) => snoozeGroup(m.snoozedUntil ?? now, now))
      : dateRuns(rest, now, { floated: !search && listSort.direction === 'desc', conversations: groupedRows });
    const used = new Map<string, number>();
    let index = pc;
    for (const { label, items: list } of runs) {
      const isCollapsed = !!collapsed[label];
      const n = used.get(label) ?? 0;
      used.set(label, n + 1);
      out.push({ type: 'header', key: n === 0 ? `h:${label}` : `h:${label}:${n}`, label, count: list.length, collapsed: isCollapsed });
      for (const m of list) {
        if (!isCollapsed) out.push({ type: 'row', key: `m:${m.id}`, msg: m, index, label });
        index++;
      }
    }
    return out;
  }, [items, pinnedCount, view.kind, collapsed, search, searchSort, listSort.sort, listSort.direction, groupedRows]);

  const scrollRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: flat.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (flat[i]?.type === 'header' ? GROUP_HEADING_H : rowH),
    getItemKey: (i) => flat[i]?.key ?? i,
    overscan: 8,
  });
  // Re-measure when the row height changes (density setting).
  useEffect(() => {
    virtualizer.measure();
  }, [rowH, virtualizer]);

  const vItems = virtualizer.getVirtualItems();
  const [scrollTop, setScrollTop] = useState(0);

  // Load the next page when the user is near the end.
  const lastVisible = vItems.length ? vItems[vItems.length - 1]!.index : -1;
  useEffect(() => {
    if (flat.length === 0) return;
    if (lastVisible >= flat.length - 12) void useList.getState().loadMore();
  }, [lastVisible, flat.length]);

  // Fill the screen if the first page is short but more exists.
  const hasMore = !!nextCursor || (canLoadOlder && !endReached);

  const idToFlat = useMemo(() => {
    const m = new Map<number, number>();
    flat.forEach((f, i) => {
      if (f.type === 'row') m.set(f.msg.id, i);
    });
    return m;
  }, [flat]);

  const moveFocus = useCallback(
    (delta: number | 'first' | 'last', extend: boolean) => {
      const st = useList.getState();
      const list = st.items;
      if (list.length === 0) return;
      const cur = list.findIndex((m) => m.id === (st.focusId ?? st.selectedIds[st.selectedIds.length - 1]));
      let next: number;
      if (delta === 'first') next = 0;
      else if (delta === 'last') next = list.length - 1;
      else next = cur < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, cur + delta));
      const target = list[next]!;
      // Rows that were kept only because they were open leave the list now; rows above the target shift up.
      const leaving = st.stickyIds.filter((id) => id !== target.id && !(extend && st.selectedIds.includes(id)));
      if (extend) st.rangeTo(target.id);
      // In select mode the arrows only move: nothing is opened on the way to the next box.
      else if (st.selectMode) st.setFocus(target.id);
      else st.selectOnly(target.id);
      let fi = idToFlat.get(target.id);
      if (fi !== undefined) {
        for (const id of leaving) {
          const at = idToFlat.get(id);
          if (at !== undefined && at < fi) fi--;
        }
        virtualizer.scrollToIndex(fi, { align: 'auto' });
      }
    },
    [idToFlat, virtualizer],
  );

  // After a bulk delete, archive or move the keyboard is back in the list, at the same place. The
  // buttons that did it are gone, so focus would otherwise be lost on the page.
  const flatRef = useRef(idToFlat);
  useEffect(() => {
    flatRef.current = idToFlat;
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKeep = (e: Event) => {
      const id = (e as CustomEvent<number>).detail;
      clearTimeout(timer);
      // After the rows are redrawn and a dialog or menu has given focus back.
      timer = setTimeout(() => {
        const active = document.activeElement;
        if (!active || active === document.body || active.closest('#pane-list, #pane-reading')) {
          scrollRef.current?.focus({ preventScroll: true });
        }
        const fi = flatRef.current.get(id);
        if (fi !== undefined) virtualizer.scrollToIndex(fi, { align: 'auto' });
      }, 0);
    };
    window.addEventListener(LIST_KEEP_PLACE_EVENT, onKeep);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(LIST_KEEP_PLACE_EVENT, onKeep);
    };
  }, [virtualizer]);

  // Back from the reader in a narrow window after a delete: the keyboard returns to the same place.
  useEffect(() => {
    const id = useList.getState().focusId;
    if (useUi.getState().mode !== 'narrow' || id === null || document.activeElement !== document.body) return;
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  // Gmail style: the j and k keys (handled in useGlobalShortcuts) move through the list.
  useEffect(() => {
    const onMove = (e: Event) => moveFocus((e as CustomEvent<number>).detail > 0 ? 1 : -1, false);
    window.addEventListener(LIST_MOVE_EVENT, onMove);
    return () => window.removeEventListener(LIST_MOVE_EVENT, onMove);
  }, [moveFocus]);

  /** Shift+F10 or the Menu key: the right-click menu of the focused row (ticked rows, same rule as the mouse). */
  const menuFromKey = () => {
    const st = useList.getState();
    const has = (id: number) => st.items.find((x) => x.id === id);
    const m = has(st.focusId ?? st.selectedIds[0] ?? -1) ?? has(st.selectedIds[0] ?? -1);
    const at = m ? idToFlat.get(m.id) : undefined;
    if (!m || at === undefined) return;
    virtualizer.scrollToIndex(at, { align: 'auto' });
    // The row may only be drawn after the scroll.
    requestAnimationFrame(() => {
      const r = document.getElementById(`msg-${m.id}`)?.getBoundingClientRect();
      if (r) onRowMenu(r.left + 52, r.bottom - 8, m);
    });
  };

  const onKeyDown = (e: RKE<HTMLDivElement>) => {
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      // Also stops the browser's own "contextmenu" event: one press, one menu.
      e.preventDefault();
      menuFromKey();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 400) / rowH) - 1);
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        moveFocus(1, e.shiftKey);
        break;
      case 'ArrowUp':
        e.preventDefault();
        moveFocus(-1, e.shiftKey);
        break;
      case 'Home':
        e.preventDefault();
        moveFocus('first', e.shiftKey);
        break;
      case 'End':
        e.preventDefault();
        moveFocus('last', e.shiftKey);
        break;
      case 'PageDown':
        e.preventDefault();
        moveFocus(page, e.shiftKey);
        break;
      case 'PageUp':
        e.preventDefault();
        moveFocus(-page, e.shiftKey);
        break;
      case ' ':
        if (useList.getState().focusId !== null) {
          e.preventDefault();
          useList.getState().tick(useList.getState().focusId!);
        }
        break;
      default:
        break;
    }
  };

  // Open a message asked for by the main process (notification click).
  const pendingId = useUi((s) => s.pendingOpenMessageId);
  useEffect(() => {
    if (pendingId === null || loading) return;
    const st = useList.getState();
    if (st.items.some((m) => m.id === pendingId)) {
      st.selectOnly(pendingId);
      useUi.setState({ pendingOpenMessageId: null, readerOpen: true });
      const fi = idToFlat.get(pendingId);
      if (fi !== undefined) virtualizer.scrollToIndex(fi);
      return;
    }
    call('messages.getHeaders', { messageIds: [pendingId] })
      .then((h) => {
        const hdr = h[0];
        if (hdr) {
          useUi.getState().setView({ kind: 'folder', folderId: hdr.folderId });
        } else useUi.setState({ pendingOpenMessageId: null });
      })
      .catch(() => useUi.setState({ pendingOpenMessageId: null }));
  }, [pendingId, loading, items, idToFlat, virtualizer]);

  // Sticky group label: the group of the item at the top of the scroller.
  const sticky = useMemo(() => {
    if (scrollTop <= 0) return null;
    const top = vItems.find((v) => v.end > scrollTop);
    if (!top) return null;
    const f = flat[top.index];
    if (!f) return null;
    if (f.type === 'header' && top.start >= scrollTop) return null;
    return f.label;
  }, [scrollTop, vItems, flat]);

  const onRowClick = useCallback(
    (e: RME, m: ListItem) => {
      const st = useList.getState();
      if (e.shiftKey) st.rangeTo(m.id);
      else if (e.ctrlKey || e.metaKey) st.toggle(m.id);
      else if (st.selectMode) st.tick(m.id);
      else {
        st.selectOnly(m.id);
        useUi.setState({ readerOpen: true });
      }
      scrollRef.current?.focus({ preventScroll: true });
    },
    [],
  );

  /** The row a right-click menu is about. Marking it opens nothing and ticks nothing. */
  const [menuRow, setMenuRow] = useState<number | null>(null);
  const onRowMenu = useCallback((x: number, y: number, m: ListItem) => {
    const st = useList.getState();
    const open = (entries: MenuEntry[]) => {
      useMenu.getState().open(x, y, entries, { onClose: () => setMenuRow(null) });
      setMenuRow(m.id);
    };
    // On a ticked (or selected) row the menu is about all of them; on any other row, about that row only.
    const onPicked = st.selectedIds.includes(m.id);
    if (st.boxMode && onPicked) {
      const ids = st.selectedIds;
      const count: MenuEntry = {
        label: st.all ? `${countMessages(st.all.snap.messages - st.all.excludedMessages)} selected` : `${ids.length} selected`,
        disabled: true,
        onSelect: () => undefined,
      };
      open([count, 'sep', ...messageMenu(m, ids)]);
      return;
    }
    open(messageMenu(m, onPicked && !st.selectMode ? st.selectedIds : [m.id]));
  }, []);

  const painting = useStripPaint(scrollRef);

  const onRowOpen = useCallback((m: ListItem) => {
    // A double click while ticking is two ticks, not "open".
    if (!useList.getState().selectMode) openInWindow(m);
  }, []);

  // Date headings are not Tab stops, so the "..." menu folds and unfolds them for the keyboard.
  const dateMenu = (): MenuEntry[] => {
    const heads = flat.flatMap((f) => (f.type === 'header' && !f.pinned ? [f] : []));
    const out: MenuEntry[] = [];
    if (heads.some((h) => !h.collapsed))
      out.push({ label: 'Collapse all dates', icon: 'chev-r', onSelect: () => setCollapsed((c) => ({ ...c, ...Object.fromEntries(heads.map((h) => [h.label, true])) })) });
    if (heads.some((h) => h.collapsed)) out.push({ label: 'Expand all dates', icon: 'chev-d', onSelect: () => setCollapsed({}) });
    return out.length ? ['sep', ...out] : out;
  };

  const headerTitle = viewTitle(view, accounts, folders);
  const viewFolder = view.kind === 'folder' ? folderMap.get(view.folderId) : undefined;
  const firstSyncAccount = scopeAccountIds
    .map((id) => useApp.getState().progress[id])
    .find((p) => p && p.phase === 'initial' && p.total);
  const progressMap = useApp((s) => s.progress);
  const syncingProgress = scopeAccountIds
    .map((id) => progressMap[id])
    .find((p) => p && p.phase === 'initial' && p.total);
  void firstSyncAccount;
  const anySyncing = scopeAccountIds.some((id) => {
    const p = progressMap[id];
    if (!p) return false;
    // Only foreground work counts: first sync of the folder being viewed.
    if (p.phase !== 'initial' && p.phase !== 'folders') return false;
    if (p.total !== null && p.done >= p.total) return false;
    return view.kind !== 'folder' || p.folderId === view.folderId || p.phase === 'folders';
  });

  const ticking = useList((s) => s.all !== null);
  const showSelectionBar = ticking || selectedIds.length >= 2 || (boxMode && selectedIds.length > 0);
  // A set: with thousands of ticked rows, `includes` per row would be slow.
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  return (
    <section className={`list ${className ?? ''} ${useUiInactive() ? 'list-inactive' : ''}`} aria-label="Messages" id="pane-list" tabIndex={-1}>
      {showSelectionBar ? (
        <SelectionBar count={selectedIds.length} ids={selectedIds} items={items} />
      ) : search ? (
        <SearchHeader count={items.length} dates={dateMenu().slice(1)} />
      ) : (
        <div className="lhead">
          {mode === 'narrow' ? <SidebarToggle className="lhead-toggle" /> : null}
          {view.kind === 'sender' ? (
            <IconButton icon="back" label="Back to Senders" size="sm" onClick={() => useUi.getState().setView({ kind: 'senders' })} />
          ) : null}
          <HeaderCheck />
          <h2 title={view.kind === 'sender' ? view.address : undefined}>{headerTitle}</h2>
          {view.kind === 'sender' ? null : (
            <>
              <SortButton />
              <FilterButton />
            </>
          )}
          <IconButton
            icon="more"
            label="More list actions"
            size="sm"
            aria-haspopup="menu"
            onClick={(e) => openMenuAt(e.currentTarget, [...listMenu(view, viewFolder, accounts, folderMap), ...dateMenu()])}
          />
        </div>
      )}
      {view.kind === 'sender' && !search ? (
        // A line of its own, so the name above has the whole width.
        <div className="lhead-sender">
          <Button size="sm" icon="broom" onClick={() => cleanUpSender(view.address, view.name)}>
            Clean up
          </Button>
          <span className="grow" />
          <SortButton />
          <FilterButton />
        </div>
      ) : null}
      {showSelectionBar ? <SelectAllBanner where={headerTitle} /> : null}
      {viewFolder && (viewFolder.role === 'trash' || viewFolder.role === 'junk') && items.length > 0 ? (
        <div className="empty-bar">
          <span>
            {viewFolder.role === 'trash'
              ? 'Messages in Trash are removed for good after a while.'
              : 'Spam is cleared by your mail provider from time to time.'}
          </span>
          <button
            type="button"
            className="link"
            onClick={() => useUi.getState().set({ emptyFolderId: viewFolder.id })}
          >
            {viewFolder.role === 'trash' ? 'Empty Trash' : 'Empty Spam'}
          </button>
        </div>
      ) : null}
      <div className={`lbar ${loading || refreshing || loadingMore || anySyncing ? 'on' : ''}`} role="progressbar" aria-hidden={!(loading || anySyncing)} />
      {syncingProgress && syncingProgress.total ? (
        <div className="hint" style={{ padding: '4px 16px' }} role="status">
          Getting your mail... {syncingProgress.done} of ~{syncingProgress.total}
        </div>
      ) : null}
      <ListBanners accountIds={scopeAccountIds} />
      {search && !error ? <SearchNotes /> : null}
      {error ? (
        <div style={{ padding: 12 }}>
          <Banner
            tone="danger"
            actions={
              <Button size="sm" onClick={() => void useList.getState().load(view, unreadOnly)}>
                Retry
              </Button>
            }
          >
            Couldn&apos;t load your messages. {error.message}
          </Banner>
        </div>
      ) : null}
      {!error && loading && items.length === 0 ? (
        <SkeletonRows height={rowH} />
      ) : !error && !loading && items.length === 0 ? (
        search ? (
          <SearchEmpty />
        ) : (
          <ListEmpty view={view} unreadOnly={unreadOnly} accounts={accounts} syncing={anySyncing} />
        )
      ) : (
        <div
          ref={scrollRef}
          className={`msg-scroll scroll ${selectMode || boxMode ? 'select-mode' : ''}`}
          role="listbox"
          aria-label="Messages"
          aria-multiselectable="true"
          aria-activedescendant={focusId !== null ? `msg-${focusId}` : undefined}
          tabIndex={0}
          onKeyDown={onKeyDown}
          onScroll={(e) => setScrollTop((e.target as HTMLElement).scrollTop)}
          onFocus={() => {
            const st = useList.getState();
            if (st.focusId === null && st.items.length > 0) st.setFocus(st.selectedIds[0] ?? st.items[0]!.id);
          }}
        >
          {sticky ? (
            <div style={{ position: 'sticky', top: 0, height: 0, zIndex: 3 }}>
              <button
                type="button"
                className="ghead"
                tabIndex={-1}
                style={{ borderBottom: '1px solid var(--border)' }}
                onClick={() => {
                  setCollapsed((c) => ({ ...c, [sticky]: true }));
                  scrollRef.current?.scrollTo({ top: 0 });
                }}
                aria-label={`${sticky}, collapse group`}
              >
                <span className="chev open">
                  <Icon name="chev-r" />
                </span>
                {sticky}
              </button>
            </div>
          ) : null}
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
            {vItems.map((v) => {
              const f = flat[v.index];
              if (!f) return null;
              return (
                <div
                  key={f.key}
                  className="vrow"
                  style={{ height: v.size, transform: `translateY(${v.start}px)` }}
                >
                  {f.type === 'header' && f.pinned ? (
                    <div role="group" aria-label={`Pinned, ${f.count} ${f.count === 1 ? 'message' : 'messages'}`}>
                      <div className="ghead pinned-head">
                        <span className="pin-ic" aria-hidden="true">
                          <Icon name="pin" />
                        </span>
                        Pinned
                      </div>
                    </div>
                  ) : f.type === 'header' ? (
                    <div role="group" aria-label={`${f.label}, ${f.count} messages`}>
                      <button
                        type="button"
                        className="ghead"
                        tabIndex={-1}
                        aria-expanded={!f.collapsed}
                        onClick={() => setCollapsed((c) => ({ ...c, [f.label]: !c[f.label] }))}
                      >
                        <span className={`chev ${f.collapsed ? '' : 'open'}`}>
                          <Icon name="chev-r" />
                        </span>
                        {f.label}
                      </button>
                    </div>
                  ) : (
                    <MessageRow
                      msg={f.msg}
                      posinset={f.index + 1}
                      setsize={items.length}
                      account={accountMap.get(f.msg.accountId)}
                      color={colorOf(f.msg.accountId)}
                      folder={folderMap.get(f.msg.folderId)}
                      selected={selectedSet.has(f.msg.id)}
                      checked={selectedSet.has(f.msg.id) && (boxMode || selectedIds.length > 1)}
                      openOnly={boxMode && heldId === f.msg.id && !selectedSet.has(f.msg.id)}
                      focused={focusId === f.msg.id}
                      target={menuRow === f.msg.id}
                      showBadge={showBadge}
                      showFolder={view.kind === 'sender'}
                      density={density}
                      terms={terms}
                      snoozedView={view.kind === 'snoozed'}
                      onClick={onRowClick}
                      onMenu={onRowMenu}
                      onOpen={onRowOpen}
                      onStripDown={painting.onDown}
                      onStripClick={painting.onClick}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <div className="list-foot" role="status">
            {!loadingMore && olderPaused && hasMore && !nextCursor ? (
              <button type="button" className="link" onClick={() => void useList.getState().loadOlderAgain()}>
                Load older messages
              </button>
            ) : loadingMore || (hasMore && !endReached) ? (
              <>
                <i className="spin" />
                Loading older messages...
              </>
            ) : (
              'No more messages'
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function useUiInactive(): boolean {
  // The "inactive selection" tint is used while focus is outside the list.
  const [inactive, setInactive] = useState(false);
  useEffect(() => {
    const on = () => setInactive(!document.querySelector('#pane-list:focus-within'));
    document.addEventListener('focusin', on);
    document.addEventListener('focusout', () => setTimeout(on, 0));
    return () => document.removeEventListener('focusin', on);
  }, []);
  return inactive;
}

// ---------- list header pieces ----------
function FilterButton() {
  const view = useUi((s) => s.view);
  const own = view.kind === 'folder' && neverUnread(view.folderId);
  const unreadOnly = useUi((s) => s.unreadOnly) && !own;
  const disabled = view.kind === 'unread' || view.kind === 'flagged' || own;
  return (
    <button
      type="button"
      className="tbtn"
      title="Filter messages"
      aria-haspopup="menu"
      disabled={disabled}
      onClick={(e) =>
        openMenuAt(e.currentTarget, [
          { label: `${!unreadOnly ? '✓  ' : '    '}All messages`, onSelect: () => useUi.setState({ unreadOnly: false }) },
          { label: `${unreadOnly ? '✓  ' : '    '}Unread only`, onSelect: () => useUi.setState({ unreadOnly: true }) },
          ...(view.kind === 'sender'
            ? ([
                'sep',
                {
                  label: `${view.includeTrash ? '✓  ' : '    '}Show Trash too`,
                  onSelect: () => useUi.setState({ view: { ...view, includeTrash: !view.includeTrash } }),
                },
              ] as MenuEntry[])
            : []),
        ])
      }
    >
      {unreadOnly ? 'Unread' : 'Filter'} <Icon name="chev-d" />
    </button>
  );
}

const SORT_NAMES: Record<ConversationSort, string> = { date: 'Date', sender: 'Sender', subject: 'Subject' };

/**
 * Order of the conversation list: Date, Sender or Subject, and the direction (DESIGN-SPEC 3.5, 3.10.2).
 */
function SortButton() {
  const { sort, direction } = useUi((s) => s.listSort);
  const dirNames = sort === 'date' ? { asc: 'Oldest first', desc: 'Newest first' } : { asc: 'A to Z', desc: 'Z to A' };
  const arrow = direction === 'asc' ? '↑' : '↓';
  return (
    <button
      type="button"
      className="tbtn"
      title={`Sort by ${SORT_NAMES[sort]}, ${dirNames[direction]}`}
      aria-label={`Sort: ${SORT_NAMES[sort]}, ${dirNames[direction]}`}
      aria-haspopup="menu"
      onClick={(e) => {
        const choose = (s: ConversationSort) => () =>
          useUi.getState().setListSort(s, s === sort ? direction : defaultDirection(s));
        openMenuAt(e.currentTarget, [
          { heading: 'Sort by' },
          ...(['date', 'sender', 'subject'] as const).map((s): MenuEntry => ({ label: SORT_NAMES[s], checked: s === sort, onSelect: choose(s) })),
          'sep',
          { heading: 'Order' },
          { label: dirNames.desc, checked: direction === 'desc', onSelect: () => useUi.getState().setListSort(sort, 'desc') },
          { label: dirNames.asc, checked: direction === 'asc', onSelect: () => useUi.getState().setListSort(sort, 'asc') },
        ]);
      }}
    >
      {SORT_NAMES[sort]} <span aria-hidden="true">{arrow}</span>
    </button>
  );
}

function SelectionBar({ count, ids, items }: { count: number; ids: number[]; items: ListItem[] }) {
  const all = useList((s) => s.all);
  const grouped = useList((s) => s.grouped);
  const set = useMemo(() => new Set(ids), [ids]);
  const sel = useMemo(() => items.filter((m) => set.has(m.id)), [items, set]);
  const total = all ? (grouped ? all.snap.conversations - all.excluded.size : all.snap.messages - all.excludedMessages) : count;
  const sameAccount = all ? all.snap.perAccount.length <= 1 : new Set(sel.map((m) => m.accountId)).size <= 1;
  const allRead = sel.every((m) => m.seen);
  const allFlagged = sel.every((m) => m.flagged);
  const inJunk = sel.length > 0 && sel.every((m) => roleOf(m) === 'junk');
  const spam = {
    icon: 'spam' as const,
    label: inJunk ? 'Not spam' : 'Report spam',
    run: () => void applyToMessages(ids, { type: inJunk ? 'notSpam' : 'spam' }),
  };
  const read = {
    icon: allRead ? ('unread' as const) : ('mail-open' as const),
    label: allRead ? 'Mark as unread' : 'Mark as read',
    run: () => void applyToMessages(ids, { type: 'markRead', read: !allRead }),
  };
  const flag = {
    icon: 'flag' as const,
    label: allFlagged ? 'Unflag' : 'Flag',
    run: () => void applyToMessages(ids, { type: 'flag', flagged: !allFlagged }),
  };
  // Sent and Drafts never look unread, so there is nothing to mark there.
  const extra = sel.length > 0 && sel.every((m) => m.draft || neverUnread(m.folderId)) ? [spam, flag] : [spam, read, flag];
  return (
    <div className="sel-bar" role="toolbar" aria-label="Actions for selected messages">
      <HeaderCheck />
      <span className="cntl" role="status">{total.toLocaleString('en-US')} selected</span>
      <IconButton icon="trash" label="Delete" onClick={() => deleteMessages(ids)} />
      <IconButton icon="archive" label="Archive" onClick={() => void applyToMessages(ids, { type: 'archive' })} />
      <IconButton
        icon="folder"
        label={sameAccount ? 'Move to...' : 'Messages are in different accounts'}
        disabled={!sameAccount}
        onClick={() => useUi.getState().set({ moveDialog: ids })}
      />
      {extra.map((a) => (
        <IconButton key={a.icon} className="sel-extra" icon={a.icon} label={a.label} onClick={a.run} />
      ))}
      <IconButton
        className="sel-more"
        icon="more"
        label="More actions"
        aria-haspopup="menu"
        onClick={(e) => openMenuAt(e.currentTarget, extra.map((a) => ({ label: a.label, icon: a.icon, onSelect: a.run })))}
      />
      <IconButton className="sel-x" icon="x" label="Clear selection" onClick={() => useList.getState().setSelectMode(false)} />
    </div>
  );
}

/** The "..." menu in the list header. */
function listMenu(
  view: View,
  folder: Folder | undefined,
  accounts: Account[],
  folderMap: Map<number, Folder>,
): MenuEntry[] {
  const out: MenuEntry[] = [];
  const markScope = (): [Parameters<typeof markAllRead>[0], string] | null => {
    switch (view.kind) {
      case 'all':
        return [{ kind: 'unifiedInbox' }, 'all inboxes'];
      case 'unread':
        return [{ kind: 'unifiedUnread' }, 'Unread'];
      case 'flagged':
        return [{ kind: 'unifiedFlagged' }, 'Flagged'];
      case 'account':
        return [
          { kind: 'accountInbox', accountId: view.accountId },
          accounts.find((a) => a.id === view.accountId)?.displayName ?? 'this account',
        ];
      case 'folder': {
        const f = folderMap.get(view.folderId);
        return [{ kind: 'folder', folderId: view.folderId }, f ? folderLabel(f) : 'this folder'];
      }
      default:
        return null;
    }
  };
  // Not in Sent and Drafts: nothing looks unread there, and on Gmail it would mark the Inbox copies too.
  const ms = folder && (folder.role === 'sent' || folder.role === 'drafts') ? null : markScope();
  if (ms) out.push({ label: 'Mark all as read', icon: 'check', onSelect: () => void markAllRead(ms[0], ms[1]) });
  if (view.kind === 'folder' && folder?.selectable) {
    out.push({
      label: 'Check this folder for new mail',
      icon: 'sync',
      onSelect: () => void call('sync.folder', { folderId: folder.id }).catch(reportActionError),
    });
  }
  if (folder && (folder.role === 'trash' || folder.role === 'junk')) {
    out.push('sep', {
      label: folder.role === 'trash' ? 'Empty Trash...' : 'Empty Spam...',
      icon: 'trash',
      danger: true,
      onSelect: () => useUi.getState().set({ emptyFolderId: folder.id }),
    });
  }
  return out;
}

function SkeletonRows({ height }: { height: number }) {
  return (
    <div aria-busy="true" aria-label="Loading messages">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="skel-row" style={{ height }}>
          <Skeleton w="45%" h={12} />
          <Skeleton w="80%" h={12} />
          <Skeleton w="95%" h={10} />
        </div>
      ))}
    </div>
  );
}

function ListEmpty({
  view,
  unreadOnly,
  accounts,
  syncing,
}: {
  view: View;
  unreadOnly: boolean;
  accounts: Account[];
  syncing: boolean;
}) {
  const folders = useApp((s) => s.folders);
  if (accounts.length === 0) return <EmptyState icon="mail" title="No accounts yet" />;
  if (syncing)
    return <EmptyState icon="sync" title="Getting your mail..." text="Your messages will appear here in a moment." />;
  if (unreadOnly)
    return (
      <EmptyState
        icon="mail"
        title="No unread messages"
        action={<Button size="sm" onClick={() => useUi.setState({ unreadOnly: false })}>Show all</Button>}
      />
    );
  switch (view.kind) {
    case 'sender':
      return (
        <EmptyState
          icon="mail"
          title="No mail from this sender"
          text={view.includeTrash ? undefined : 'Mail in Trash is hidden. Use Filter to show it.'}
          action={<Button size="sm" onClick={() => useUi.getState().setView({ kind: 'senders' })}>Back to Senders</Button>}
        />
      );
    case 'all':
      return <EmptyState icon="mail" title="All inboxes are empty" text="Nothing new in any account." />;
    case 'unread':
      return (
        <EmptyState
          icon="mail"
          title="No unread messages"
          action={<Button size="sm" onClick={() => useUi.getState().setView({ kind: 'all' })}>Show all</Button>}
        />
      );
    case 'flagged':
      return <EmptyState icon="flag" title="No flagged messages" text="Flag a message to find it quickly." />;
    case 'snoozed':
      return (
        <EmptyState
          icon="alarm"
          title="No snoozed messages"
          text="Snooze a message to hide it until you need it. It stays in your Inbox on the server."
        />
      );
    case 'account':
      return <EmptyState icon="mail" title="You're all caught up" text="No messages in Inbox." />;
    case 'folder': {
      const f = folders.find((x) => x.id === view.folderId);
      if (f?.role === 'inbox') return <EmptyState icon="mail" title="You're all caught up" text="No messages in Inbox." />;
      return (
        <EmptyState
          icon="mail"
          title="Nothing here"
          text={f?.role === 'trash' ? 'Messages you delete appear here.' : undefined}
        />
      );
    }
  }
}

function ListBanners({ accountIds }: { accountIds: string[] }) {
  const accounts = useApp((s) => s.accounts);
  const statuses = useApp((s) => s.statuses);
  const authRequired = useApp((s) => s.authRequired);
  const online = useApp((s) => s.online);
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});
  const needAuth = accountIds.filter((id) => {
    const st = statuses[id];
    return !dismissed[id] && (authRequired[id] || st?.state === 'auth_failed' || st?.state === 'needs_reauth');
  });
  const failing = accountIds.filter((id) => statuses[id]?.state === 'retrying' && !dismissed['e' + id]);
  const out: React.ReactNode[] = [];
  needAuth.slice(0, 2).forEach((id) => {
    const a = accounts.find((x) => x.id === id);
    if (!a) return;
    out.push(
      <Banner
        key={'auth' + id}
        tone="danger"
        onDismiss={() => setDismissed((d) => ({ ...d, [id]: true }))}
        actions={
          <button type="button" className="link" onClick={() => signInAgain(a)}>
            Sign in again
          </button>
        }
      >
        <b>{a.displayName}</b> needs you to sign in again.
      </Banner>,
    );
  });
  if (needAuth.length > 2) {
    out.push(
      <Banner key="authmore" tone="danger">
        {needAuth.length - 2} more accounts need you to sign in again.
      </Banner>,
    );
  }
  if (online && failing.length === 1) {
    const a = accounts.find((x) => x.id === failing[0]);
    out.push(
      <Banner
        key="fail"
        tone="warning"
        onDismiss={() => setDismissed((d) => ({ ...d, ['e' + failing[0]!]: true }))}
        actions={
          <button type="button" className="link" onClick={() => void call('sync.account', { accountId: failing[0]! }).catch(reportActionError)}>
            Retry
          </button>
        }
      >
        Can&apos;t connect to {a?.displayName}. Showing saved mail.
      </Banner>,
    );
  } else if (online && failing.length > 1) {
    out.push(
      <Banner key="fails" tone="warning">
        {failing.length} accounts can&apos;t sync.
      </Banner>,
    );
  }
  return <>{out}</>;
}

export function signInAgain(a: Account): void {
  useUi.getState().set({ addAccount: { reauthAccountId: a.id } });
}

// ---------- row ----------
interface RowProps {
  msg: ListItem;
  posinset: number;
  setsize: number;
  account: Account | undefined;
  color: string;
  folder: Folder | undefined;
  selected: boolean;
  /** The check box is ticked. A row that is only open is selected but not ticked. */
  checked?: boolean;
  /** Shown in the reading pane while other rows are ticked. */
  openOnly?: boolean;
  focused: boolean;
  /** A right-click menu about this row is open. */
  target: boolean;
  showBadge: boolean;
  /** "Mail from this sender": rows come from many folders. */
  showFolder?: boolean;
  density: Density;
  terms: string[];
  snoozedView: boolean;
  onClick: (e: RME, m: ListItem) => void;
  onMenu: (x: number, y: number, m: ListItem) => void;
  onOpen: (m: ListItem) => void;
  onStripDown: (e: RPE, m: ListItem, checked: boolean) => void;
  onStripClick: (e: RME, m: ListItem) => void;
}

export const MessageRow = memo(function MessageRow({
  msg: m,
  posinset,
  setsize,
  account,
  color,
  folder,
  selected,
  checked = false,
  openOnly = false,
  focused,
  target,
  showBadge,
  showFolder = false,
  density,
  terms,
  snoozedView,
  onClick,
  onMenu,
  onOpen,
  onStripDown,
  onStripClick,
}: RowProps) {
  // A conversation with 2 or more messages (DESIGN-SPEC 3.10.2). With one message it is a normal row.
  const conv = m.conv && m.conv.count > 1 ? m.conv : null;
  const outgoing = !conv && (folder?.role === 'sent' || folder?.role === 'drafts' || m.draft);
  // Half-typed text in an old draft ("To: dm") is not a recipient.
  const firstTo = outgoing ? m.to.find((a) => isValidEmail(a.address)) : undefined;
  // Who the circle stands for: the sender; the recipient for your own mail; in a conversation the newest other sender.
  const other = conv?.participants.find((p) => !p.isMe);
  const person = other ?? (conv || outgoing ? (conv ? m.to.find((a) => isValidEmail(a.address)) : firstTo) : m.from);
  const circle = person ? person.name?.trim() || person.address : '';
  const who = conv
    ? participantText(conv.participants)
    : outgoing
      ? firstTo
        ? `To: ${senderName(firstTo)}`
        : '(no recipient)'
      : senderName(m.from);
  // The reply/forward mark is never shown in Sent or Drafts: those flags sit on the original message, not the sent copy.
  const inOutbound = folder?.role === 'sent' || folder?.role === 'drafts' || m.draft;
  const replied = inOutbound ? '' : repliedLabel(m.answered, m.forwarded);
  const looksRead = m.seen || inOutbound;
  const date = listDate(m.date);
  const label = [
    m.snoozeReturnedAt ? 'Snoozed, back from snooze' : '',
    m.pinned ? 'Pinned' : '',
    m.muted ? 'Muted conversation' : '',
    looksRead ? 'Read' : 'Unread',
    m.flagged ? 'Flagged' : '',
    replied,
    m.hasAttachments ? 'Has attachment' : '',
  ]
    .filter(Boolean)
    .join(', ');
  const aria = conv
    ? `${m.snoozeReturnedAt ? 'Snoozed, back from snooze, ' : ''}${m.pinned ? 'Pinned, ' : ''}${m.muted ? 'Muted conversation, ' : ''}${looksRead ? 'Read' : 'Unread'}, ${m.flagged ? 'Flagged, ' : ''}${replied ? `${replied}, ` : ''}${m.hasAttachments ? 'Has attachment, ' : ''}conversation with ${who}, ${conv.count} messages${conv.unreadCount > 0 && !inOutbound ? `, ${conv.unreadCount} unread` : ''}, ${m.subject || '(no subject)'}, ${date}${account ? `, account ${account.displayName}` : ''}. ${conv.latest.fromMe ? 'You: ' : ''}${m.snippet}`
    : `${label}, from ${who}, ${m.subject || '(no subject)'}, ${date}${account ? `, account ${account.displayName}` : ''}. ${m.snippet}`;
  const youPrefix = conv?.latest.fromMe ? 'You: ' : '';
  const scopeWord = conv ? `conversation (${conv.count} messages)` : '';
  return (
    <div
      id={`msg-${m.id}`}
      role="option"
      aria-selected={selected}
      aria-posinset={posinset}
      aria-setsize={setsize}
      aria-label={openOnly ? `Open in the reading pane, not selected. ${aria}` : aria}
      aria-busy={m.draftSync === 'saving' ? true : undefined}
      className={`row d-${density} ${looksRead ? '' : 'unread'} ${selected ? 'sel' : ''} ${openOnly ? 'open' : ''} ${focused ? 'focus' : ''} ${target ? 'ctx' : ''}`}
      onClick={(e) => onClick(e, m)}
      onDoubleClick={() => onOpen(m)}
      draggable
      onDragStart={(e) => {
        // Press-and-drag on the tick strip ticks rows; it never drags mail to a folder.
        if (strip.pressed()) {
          e.preventDefault();
          return;
        }
        const st = useList.getState();
        const own = st.selectedIds.includes(m.id);
        // Dragging an unticked row while others are ticked moves that row, and changes no selection.
        const alone = !own && (st.boxMode || st.selectMode);
        if (!own && !alone) st.selectOnly(m.id);
        const ids = alone ? [m.id] : useList.getState().selectedIds;
        const dragged = new Set(ids);
        const picked = useList.getState().items.filter((x) => dragged.has(x.id));
        startDrag(e.nativeEvent, ids, picked.map((x) => x.accountId), m.subject);
      }}
      onDragEnd={endDrag}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.clientX, e.clientY, m);
      }}
    >
      {!looksRead ? <i className="ud" /> : null}
      <span className="slot">
        <button
          type="button"
          className={`cb ${checked ? 'checked' : ''}`}
          tabIndex={-1}
          aria-label={checked ? 'Deselect message' : 'Select message'}
          draggable={false}
          onPointerDown={(e) => onStripDown(e, m, checked)}
          onMouseDown={(e) => e.preventDefault()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onStripClick(e, m);
          }}
        >
          <span className="box">{checked ? <Icon name="check" /> : null}</span>
        </button>
        <Initials name={circle} />
      </span>
      <div className="l1">
        <span className={`snd ${conv ? 'conv' : ''}`} title={conv ? who : outgoing ? undefined : m.from?.address}>
          {conv ? <ConversationParticipants conv={conv} quiet={inOutbound} /> : <Highlight text={who} terms={terms} />}
        </span>
        <span className="ico">
          {replied ? (
            <span className="repl-ic" title={replied} role="img" aria-label={replied}>
              {m.answered ? <Icon name="reply" /> : null}
              {m.forwarded ? <Icon name="fwd" /> : null}
            </span>
          ) : null}
          {m.hasAttachments ? <Icon name="clip" /> : null}
          {m.pinned ? (
            <span className="pinned-ic" title="Pinned" role="img" aria-label="Pinned">
              <Icon name="pin" filled />
            </span>
          ) : null}
          {m.muted ? (
            <span className="muted-ic" title="Muted conversation" role="img" aria-label="Muted conversation">
              <Icon name="bell-off" />
            </span>
          ) : null}
          {m.flagged ? (
            <span className="flg">
              <Icon name="flag" filled />
            </span>
          ) : null}
        </span>
        <DraftSyncHint key={m.draftSync ?? 'none'} sync={m.draftSync} />
        {snoozedView && m.snoozedUntil ? (
          <span className="tm snz-when" title={`${fullDate(m.snoozedUntil)}, ${inText(m.snoozedUntil)}`}>
            <Icon name="alarm" />
            {rowWhenText(m.snoozedUntil)}
          </span>
        ) : (
          <span className="tm" title={fullDate(m.date)}>
            {date}
          </span>
        )}
      </div>
      <div className="sub2">
        <span className="t">
          <Highlight text={m.subject || '(no subject)'} terms={terms} />
        </span>
        {density === 'compact' ? <SnoozedChip at={m.snoozeReturnedAt} /> : null}
        {density === 'compact' && showBadge && account ? (
          <AccountBadge color={color} name={account.displayName} letter={account.badge} />
        ) : null}
      </div>
      {density !== 'compact' ? (
        <div className="snp">
          <SnoozedChip at={m.snoozeReturnedAt} />
          {showFolder && folder ? <span className="fchip">{folderLabel(folder)}</span> : null}
          <span className="t">
            {youPrefix ? <span className="you">{youPrefix}</span> : null}
            <Highlight text={m.snippet} terms={terms} />
          </span>
          {showBadge && account ? (
            <>
              {density === 'roomy' ? <span className="an">{account.displayName}</span> : null}
              <AccountBadge color={color} name={account.displayName} letter={account.badge} />
            </>
          ) : null}
        </div>
      ) : null}
      <div className="hov" role="group" aria-label={conv ? `Quick actions for the conversation with ${who}` : `Quick actions for ${who}`}>
        {snoozedView ? (
          <>
            <IconButton
              icon="alarm"
              label={`Unsnooze message from ${who}`}
              size="sm"
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                void unsnoozeMessages([m.id]);
              }}
            />
            <IconButton
              icon="clock"
              label="Change time..."
              size="sm"
              tabIndex={-1}
              aria-haspopup="menu"
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                openSnoozeMenu([m.id], r.left, r.bottom + 2, true);
              }}
            />
          </>
        ) : null}
        <IconButton
          icon="trash"
          label={conv ? 'Delete conversation' : `Delete message from ${who}`}
          size="sm"
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            deleteMessages([m.id]);
          }}
        />
        <IconButton
          icon="archive"
          label={conv ? `Archive ${scopeWord}` : 'Archive'}
          size="sm"
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            void applyToMessages([m.id], { type: 'archive' });
          }}
        />
        <IconButton
          icon="flag"
          label={`${m.flagged ? 'Unflag' : 'Flag'}${conv ? ' conversation' : ''}`}
          size="sm"
          tabIndex={-1}
          pressed={m.flagged}
          onClick={(e) => {
            e.stopPropagation();
            void applyToMessages([m.id], { type: 'flag', flagged: !m.flagged });
          }}
        />
        {inOutbound ? null : (
          <IconButton
            icon={m.seen ? 'unread' : 'mail-open'}
            label={conv ? `Mark conversation as ${m.seen ? 'unread' : 'read'}` : m.seen ? 'Mark as unread' : 'Mark as read'}
            size="sm"
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              void applyToMessages([m.id], { type: 'markRead', read: !m.seen });
            }}
          />
        )}
      </div>
    </div>
  );
});

/** "Snoozed" pill at the start of line 3 of a message that came back from snooze (DESIGN-SPEC 3.13.2). */
function SnoozedChip({ at }: { at: number | undefined }) {
  if (!at) return null;
  return (
    <span className="snz-chip" title={`Came back from snooze on ${whenText(at)}`}>
      <Icon name="alarm" />
      Snoozed
    </span>
  );
}

/** Server-save state of a draft row (DESIGN-SPEC 3.7). "Saving" shows only after 1 s so quick saves do not flicker. */
function DraftSyncHint({ sync }: { sync: DraftSyncState | undefined }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (sync !== 'saving') return;
    const t = setTimeout(() => setLate(true), 1000);
    return () => clearTimeout(t);
  }, [sync]);
  if (sync === 'saving' && late)
    return (
      <span className="dsync" aria-hidden="true">
        <i className="spin" />
        Saving...
      </span>
    );
  if (sync === 'queued')
    return (
      <span className="dsync" aria-label="Waiting to sync" role="img">
        <Icon name="pending" />
        Waiting to sync
      </span>
    );
  if (sync === 'failed')
    return (
      <span
        className="dsync fail"
        title="The draft is saved on this PC and will retry automatically."
        aria-label="Not saved to server. The draft is saved on this PC and will retry automatically."
        role="img"
      >
        <Icon name="warn" />
        Not saved to server
      </span>
    );
  return null;
}

/** The sender a rule is made from. In a conversation whose newest message is yours, the other person. */
function ruleSender(m: ListItem): Address | null {
  const c = m.conv;
  if (c && c.latest.fromMe) {
    const other = c.participants.find((p) => !p.isMe);
    return other ? { name: other.name ?? undefined, address: other.address } : null;
  }
  return m.from;
}

/** Pin, Snooze and Mute items of the row menu and the command box rules (DESIGN-SPEC 3.13.8). */
function lightEntries(m: ListItem, ids: number[], sel: ListItem[]): MenuEntry[] {
  const ui = useUi.getState();
  const out: MenuEntry[] = [];
  if (canPinHere(ui.view, ui.unreadOnly)) {
    const pinned = allPinned(ids);
    out.push({ label: pinned ? 'Unpin' : 'Pin to top', icon: 'pin', hint: 'Alt+P', onSelect: () => void setPinned(ids, !pinned) });
  }
  if (sel.every((x) => canSnoozeRole(roleOf(x)))) {
    out.push({ label: 'Snooze', icon: 'alarm', hint: 'H', onSelect: () => undefined, children: snoozeMenuEntries(ids) });
  }
  if (sel.every((x) => roleOf(x) !== 'sent' && roleOf(x) !== 'drafts')) {
    const muted = allMuted(ids);
    const ok = sel.every((x) => canMute(x));
    out.push({
      label: muted ? 'Unmute conversation' : 'Mute conversation',
      icon: 'bell-off',
      hint: 'Alt+M',
      disabled: !ok && !muted,
      ...(!ok && !muted ? { title: "This message isn't part of a conversation." } : {}),
      onSelect: () => void setMuted(ids, !muted),
    });
  }
  void m;
  return out;
}

function snoozedMenu(m: ListItem, ids: number[]): MenuEntry[] {
  return [
    { label: 'Unsnooze now', icon: 'alarm', onSelect: () => void unsnoozeMessages(ids) },
    {
      label: 'Change time...',
      icon: 'clock',
      onSelect: () => {
        const row = document.getElementById(`msg-${m.id}`)?.getBoundingClientRect();
        openSnoozeMenu(ids, (row?.left ?? 120) + 24, (row?.bottom ?? 160) - 8, true);
      },
    },
    'sep',
    { label: 'Delete', icon: 'trash', hint: 'Delete', onSelect: () => deleteMessages(ids) },
    ...cleanEntries(m, ids),
  ];
}

/** "Clean up this sender..." (ticked rows of 2 or more senders: "these senders"). Not for your own mail. */
function cleanEntries(m: ListItem, ids: number[]): MenuEntry[] {
  const many = ids.length > 1;
  const found = many ? sendersOfRows(ids) : [senderOfRow(m)].filter((s) => !!s);
  if (found.length === 0) return [];
  return [
    {
      label: found.length > 1 ? 'Clean up these senders...' : 'Clean up this sender...',
      icon: 'broom',
      onSelect: () => (many ? cleanUpRows(ids) : cleanUpSender(found[0]!.address, found[0]!.name)),
    },
  ];
}

function messageMenu(m: ListItem, ids: number[]): MenuEntry[] {
  const multi = ids.length > 1;
  const st = useList.getState();
  if (useUi.getState().view.kind === 'snoozed') return snoozedMenu(m, ids);
  const picked = new Set(ids);
  const sel = st.items.filter((x) => picked.has(x.id));
  const sameAccount = new Set(sel.map((x) => x.accountId)).size <= 1;
  const inJunk = sel.length > 0 && sel.every((x) => roleOf(x) === 'junk');
  const isDraft = m.draft || roleOf(m) === 'drafts';
  // Snooze, Pin and Mute take the rows they are given: not offered for "Select all" past the loaded rows.
  const light = isDraft || allOf(ids) ? [] : lightEntries(m, ids, sel);
  const folders = useApp.getState().folders;
  const recent = (useUi.getState().recentFolders[m.accountId] ?? [])
    .map((id) => folders.find((f) => f.id === id))
    .filter((f): f is Folder => !!f && f.id !== m.folderId)
    .slice(0, 3);
  const moveEntries: MenuEntry[] = sameAccount
    ? [
        ...recent.map(
          (f): MenuEntry => ({
            label: `Move to ${folderLabel(f)}`,
            icon: 'folder',
            onSelect: () => void moveMessages(ids, f.id),
          }),
        ),
        { label: 'Move to...', icon: 'folder', hint: 'Ctrl+Shift+M', onSelect: () => useUi.getState().set({ moveDialog: ids }) },
      ]
    : [{ label: 'Move to... (different accounts)', icon: 'folder', disabled: true, onSelect: () => undefined }];
  return [
    ...(isDraft && !multi
      ? ([
          { label: 'Edit draft', icon: 'pencil', hint: 'Enter', onSelect: () => editDraft(m.id) },
          ...(m.draftSync === 'failed'
            ? ([
                {
                  label: 'Retry now',
                  icon: 'sync',
                  onSelect: () => void call('drafts.retrySave', { messageId: m.id }).catch((e) => reportActionError(e)),
                },
              ] as MenuEntry[])
            : []),
          'sep',
        ] as MenuEntry[])
      : []),
    ...(!isDraft
      ? ([
          { label: 'Open in new window', icon: 'open-window', hint: 'Enter', disabled: multi, onSelect: () => openInWindow(m) },
          'sep',
        ] as MenuEntry[])
      : []),
    { label: 'Reply', icon: 'reply', hint: 'Ctrl+R', disabled: multi, onSelect: () => composeFrom('reply', m.id) },
    { label: 'Reply all', icon: 'replyall', hint: 'Ctrl+Shift+R', disabled: multi, onSelect: () => composeFrom('replyAll', m.id) },
    { label: 'Forward', icon: 'fwd', hint: 'Ctrl+F', disabled: multi, onSelect: () => composeFrom('forward', m.id) },
    'sep',
    ...(sel.every((x) => x.draft || neverUnread(x.folderId))
      ? []
      : ([
          {
            label: m.seen ? 'Mark as unread' : 'Mark as read',
            icon: m.seen ? 'unread' : 'mail-open',
            onSelect: () => void applyToMessages(ids, { type: 'markRead', read: !m.seen }),
          },
        ] as MenuEntry[])),
    {
      label: m.flagged ? 'Unflag' : 'Flag',
      icon: 'flag',
      hint: 'Insert',
      onSelect: () => void applyToMessages(ids, { type: 'flag', flagged: !m.flagged }),
    },
    'sep',
    ...light,
    ...(light.length > 0 ? (['sep'] as MenuEntry[]) : []),
    ...moveEntries,
    { label: 'Archive', icon: 'archive', hint: 'E', onSelect: () => void applyToMessages(ids, { type: 'archive' }) },
    {
      label: inJunk ? 'Not spam' : 'Report spam',
      icon: 'spam',
      onSelect: () => void applyToMessages(ids, { type: inJunk ? 'notSpam' : 'spam' }),
    },
    { label: 'Delete', icon: 'trash', hint: 'Delete', onSelect: () => deleteMessages(ids) },
    ...cleanEntries(m, ids),
    'sep',
    {
      label: 'Copy sender address',
      icon: 'copy',
      disabled: !m.from,
      onSelect: () => {
        if (m.from) void copyText(m.from.address).then((ok) => ok || toastError('Could not copy.'));
      },
    },
    {
      label: 'Search for messages from this sender',
      icon: 'search',
      disabled: !m.from,
      onSelect: () => {
        if (m.from) useUi.getState().startSearch(`from:${m.from.address}`, null);
      },
    },
    // Not for Sent, Drafts, Outbox or Scheduled mail, and not with several rows selected (DESIGN-SPEC 3.12.3).
    ...(!multi && !isDraft && canMakeRuleFrom(m) && ruleSender(m)
      ? ([
          {
            label: 'Create rule from this sender...',
            icon: 'rules',
            onSelect: () => createRuleFromSender(m.accountId, ruleSender(m)),
          },
        ] as MenuEntry[])
      : []),
  ];
}
