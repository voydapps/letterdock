// The Senders page (DESIGN-SPEC 0.8 C2, C3): who fills the mailbox, the automatic choices, History.
import { useEffect, type KeyboardEvent as RKE } from 'react';
import { useCleanup, type SendersTab } from '../../store/cleanup';
import { useUi } from '../../store/ui';
import { SidebarToggle } from '../sidebar/SidebarToggle';
import { AutomaticTab } from './AutomaticTab';
import { HistoryTab } from './HistoryTab';
import { SendersTabPanel } from './SendersList';
import './senders.css';

const TABS: [SendersTab, string][] = [
  ['senders', 'All senders'],
  ['auto', 'Automatic'],
  ['history', 'History'],
];

export default function SendersPage() {
  const tab = useCleanup((s) => s.tab);
  const narrow = useUi((s) => s.mode === 'narrow');

  // A tab chosen before stays; the sidebar row opens the page as it was left.
  useEffect(() => {
    document.getElementById(`stab-${useCleanup.getState().tab}`)?.focus({ preventScroll: true });
  }, []);

  const onTabKey = (e: RKE) => {
    const i = TABS.findIndex(([id]) => id === tab);
    const to =
      e.key === 'ArrowRight'
        ? i + 1
        : e.key === 'ArrowLeft'
          ? i - 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? TABS.length - 1
              : null;
    if (to === null || e.altKey) return;
    e.preventDefault();
    const id = TABS[(to + TABS.length) % TABS.length]![0];
    useCleanup.setState({ tab: id });
    document.getElementById(`stab-${id}`)?.focus();
  };

  return (
    <section className="snd-page" aria-label="Senders" id="pane-list">
      <div className="snd-wrap">
        <header className="snd-head">
          {narrow ? <SidebarToggle className="lhead-toggle" /> : null}
          <h1>Senders</h1>
          <div className="rtabs" role="tablist" aria-label="Senders" onKeyDown={onTabKey}>
            {TABS.map(([id, label]) => (
              <button
                key={id}
                id={`stab-${id}`}
                type="button"
                role="tab"
                aria-selected={tab === id}
                aria-controls="snd-panel"
                tabIndex={tab === id ? 0 : -1}
                className={tab === id ? 'on' : ''}
                onClick={() => useCleanup.setState({ tab: id })}
              >
                {label}
              </button>
            ))}
          </div>
        </header>
        <div className="snd-panel" id="snd-panel" role="tabpanel" aria-labelledby={`stab-${tab}`}>
          {tab === 'senders' ? (
            <SendersTabPanel />
          ) : tab === 'auto' ? (
            <AutomaticTab />
          ) : (
            <HistoryTab />
          )}
        </div>
      </div>
    </section>
  );
}
