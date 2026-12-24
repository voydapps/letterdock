import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Sidebar } from '../sidebar/Sidebar';
import { MessageList } from '../list/MessageList';
import { ReadingPane } from '../reading/ReadingPane';
import { OutboxPane } from '../outbox/OutboxPane';
import { ScheduledList, ScheduledReader } from '../scheduled/ScheduledPane';
import { useScheduled } from '../../store/scheduled';
import { ResizeHandle } from '../../components/ui';
import { LIMITS, useUi } from '../../store/ui';
import { openIdOf, useList } from '../../store/list';

// Loaded the first time the Senders page is opened.
const SendersPage = lazy(() => import('../senders/SendersPage'));

function SkipLink() {
  return (
    <a
      href="#pane-list"
      className="skip-link"
      onClick={(e) => {
        e.preventDefault();
        // An empty list has no rows to stand on: then its first control takes the focus.
        const list = document.getElementById('pane-list');
        (list?.querySelector<HTMLElement>('[role=listbox]') ?? list?.querySelector<HTMLElement>('button, select, input'))?.focus();
      }}
    >
      Skip to message list
    </a>
  );
}

export function MailPanes() {
  const mode = useUi((s) => s.mode);
  const collapsed = useUi((s) => s.sidebarCollapsed);
  const sidebarW = useUi((s) => s.sidebarW);
  const listW = useUi((s) => s.listW);
  const drawerOpen = useUi((s) => s.drawerOpen);
  const readerOpen = useUi((s) => s.readerOpen);
  const hasMail = useList((s) => openIdOf(s) !== null || (!s.boxMode && s.selectedIds.length >= 2));
  const outbox = useUi((s) => s.view.kind === 'outbox');
  const senders = useUi((s) => s.view.kind === 'senders');
  const scheduled = useUi((s) => s.view.kind === 'scheduled');
  const scheduledSelected = useScheduled((s) => s.selectedId !== null);
  const ref = useRef<HTMLDivElement>(null);
  // App draws the slot before the title bar, and it is already in the page when the panes first mount.
  const [skipSlot] = useState(() => document.getElementById('skip-slot'));
  const [width, setWidth] = useState(window.innerWidth);

  useEffect(() => {
    const on = () => setWidth(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);

  const fullSidebar = mode === 'wide' && !collapsed;
  const railSidebar = mode !== 'narrow' && !fullSidebar;
  const sidebarEff = fullSidebar ? sidebarW : railSidebar ? 48 : 0;
  // Keep the reading pane at least 360px wide.
  const maxList = Math.max(LIMITS.list.min, width - sidebarEff - LIMITS.readingMin - 4);
  const listCap = mode === 'medium' ? Math.min(listW, 340) : listW;
  const listEff = Math.max(LIMITS.list.min, Math.min(listCap, maxList, LIMITS.list.max));

  // Narrow: only the list or only the reading pane is visible.
  const showReader = mode === 'narrow' && readerOpen && (scheduled ? scheduledSelected : hasMail);
  const List = scheduled ? ScheduledList : MessageList;
  const Reader = scheduled ? ScheduledReader : ReadingPane;

  // The undo toast is never wider than the reading pane (DESIGN-SPEC 0.8 C5).
  const readerW = mode === 'narrow' ? width : width - sidebarEff - listEff;
  useEffect(() => {
    document.documentElement.style.setProperty('--reader-w', `${Math.round(readerW)}px`);
    return () => {
      document.documentElement.style.removeProperty('--reader-w');
    };
  }, [readerW]);

  // Closing the drawer with Escape or a click outside.
  useEffect(() => {
    if (!drawerOpen) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') useUi.setState({ drawerOpen: false });
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [drawerOpen]);

  return (
    <div className="panes" ref={ref}>
      {skipSlot && !senders && !outbox && !showReader ? createPortal(<SkipLink />, skipSlot) : null}
      {fullSidebar ? (
        <>
          <Sidebar variant="full" />
          <ResizeHandle
            label="Resize sidebar"
            value={sidebarW}
            min={LIMITS.sidebar.min}
            max={LIMITS.sidebar.max}
            onChange={(v) => useUi.setState({ sidebarW: v })}
            onReset={() => useUi.setState({ sidebarW: LIMITS.sidebar.def })}
          />
        </>
      ) : railSidebar ? (
        <>
          <Sidebar variant="rail" />
          <div className="handle" style={{ cursor: 'default' }} aria-hidden="true" />
        </>
      ) : null}
      {senders ? (
        <Suspense fallback={<div className="wel" aria-busy="true"><i className="spin big" /></div>}>
          <SendersPage />
        </Suspense>
      ) : outbox ? (
        <OutboxPane />
      ) : mode === 'narrow' ? (
        showReader ? (
          <Reader />
        ) : (
          <List className="fill" />
        )
      ) : (
        <>
          <div style={{ width: listEff, display: 'flex', flex: 'none', minWidth: 0 }}>
            <List className="fill" />
          </div>
          <ResizeHandle
            label="Resize message list"
            value={listEff}
            min={LIMITS.list.min}
            max={Math.min(LIMITS.list.max, maxList)}
            onChange={(v) => useUi.setState({ listW: v })}
            onReset={() => useUi.setState({ listW: LIMITS.list.def })}
          />
          <Reader />
        </>
      )}
      {drawerOpen ? (
        <>
          <div className="drawer-scrim" onClick={() => useUi.setState({ drawerOpen: false })} />
          <Sidebar variant="drawer" />
        </>
      ) : null}
    </div>
  );
}
