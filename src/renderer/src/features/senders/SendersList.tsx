// The first tab of the Senders page: the list with ticks, and the actions for the ticked senders.
import { memo, useEffect, useRef, useState, type KeyboardEvent as RKE } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { SenderChip, SenderPeriod, SenderRow, SenderSort } from '../../../../shared/ipc';
import { personAddress, personName } from '../../../../shared/personName';
import { Icon } from '../../components/Icon';
import {
  AccountBadge,
  Button,
  Dialog,
  EmptyState,
  IconButton,
  openMenuAt,
  useMenu,
  type MenuEntry,
} from '../../components/ui';
import { call } from '../../lib/api';
import { copyText } from '../../lib/clipboard';
import { useAccountColor, useAccountMap } from '../../lib/hooks';
import { useApp } from '../../store/app';
import { cleanUpSender, useCleanup } from '../../store/cleanup';
import { useUi } from '../../store/ui';
import { toast, toastError } from '../../store/toasts';
import { wordsOf } from './cleanupRun';
import { followChanges, rememberScroll, useSenders, watchCount } from './sendersStore';
import { CHOICES, choiceKey, choiceShort, choiceValue, day, num, type ChoiceKey } from './words';

const CHIPS: [SenderChip, string][] = [
  ['all', 'All'],
  ['neverOpened', 'Never opened'],
  ['newsletters', 'Newsletters'],
  ['threePlus', '3 or more'],
  ['withChoice', 'With a choice'],
];
/** Below this width a row has two lines and no column header. */
const TWO_LINES_BELOW = 700;

type AskFn = (ask: { row: SenderRow; key: ChoiceKey }) => void;

const openSender = (row: SenderRow) =>
  useUi
    .getState()
    .setView({ kind: 'sender', address: row.address, name: row.name, includeTrash: false });

/** A person you write to is asked about before their new mail is moved. */
function choose(row: SenderRow, key: ChoiceKey, onAsk: AskFn): void {
  if (row.protected && key !== 'none') onAsk({ row, key });
  else void saveChoice(row, key, false);
}

function showRowMenu(x: number, y: number, row: SenderRow, onAsk: AskFn): void {
  const current = choiceKey(row.choice);
  const choices: MenuEntry[] = [
    ...CHOICES.map((c): MenuEntry => ({
      label: c.label,
      checked: current === c.key,
      onSelect: () => choose(row, c.key, onAsk),
    })),
    ...(row.choice
      ? ([
          'sep',
          { label: 'Remove the choice', onSelect: () => choose(row, 'none', onAsk) },
        ] as MenuEntry[])
      : []),
  ];
  useMenu.getState().open(x, y, [
    { label: 'Clean up...', icon: 'broom', onSelect: () => cleanUpSender(row.address, row.name) },
    { label: 'Show mail', icon: 'mail-open', onSelect: () => openSender(row) },
    { label: 'New mail', icon: 'rules', onSelect: () => undefined, children: choices },
    {
      label: 'Copy address',
      icon: 'copy',
      onSelect: () => void copyText(row.address).then((ok) => ok || toastError('Could not copy.')),
    },
  ]);
}

export function SendersTabPanel() {
  const s = useSenders();
  const online = useApp((a) => a.online);
  const scroller = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [ask, setAsk] = useState<{ row: SenderRow; key: ChoiceKey } | null>(null);
  const [typed, setTyped] = useState(s.query);

  // Load on the way in, and follow the engine while the page is open.
  useEffect(() => {
    const off = window.api.on((e) => {
      if (e.type === 'senders:progress') {
        // The end is only asked for: "No senders yet" must come from a list read after it.
        if (e.done >= e.total) void followChanges();
        else useSenders.setState({ counting: { done: e.done, total: e.total } });
      } else if (e.type === 'senders:changed') void followChanges();
    });
    void useSenders.getState().reload();
    // Rows must not move under the mouse, under the keyboard or away from ticks while more are found.
    const stop = watchCount(
      () =>
        useSenders.getState().ticked.size > 0 ||
        (scroller.current?.scrollTop ?? 0) > 0 ||
        !!box.current?.matches(':hover, :focus-within'),
    );
    return () => {
      off();
      stop();
    };
  }, []);

  // "Find a sender": ask after a short pause in typing.
  useEffect(() => {
    if (typed === useSenders.getState().query) return;
    const h = setTimeout(() => useSenders.getState().setFilters({ query: typed }), 200);
    return () => clearTimeout(h);
  }, [typed]);

  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() =>
      setNarrow(el.clientWidth > 0 && el.clientWidth < TWO_LINES_BELOW),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rowH = narrow ? 60 : 48;
  // eslint-disable-next-line react-hooks/incompatible-library
  const virt = useVirtualizer({
    count: s.rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowH,
    getItemKey: (i) => s.rows[i]?.address ?? i,
    overscan: 8,
    initialOffset: s.scrollTop,
  });
  useEffect(() => {
    virt.measure();
  }, [rowH, virt]);

  // The same place as before (after a drill-in).
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || s.rows.length === 0 || !scroller.current) return;
    restored.current = true;
    scroller.current.scrollTop = useSenders.getState().scrollTop;
  }, [s.rows.length]);

  const items = virt.getVirtualItems();
  const last = items.length ? items[items.length - 1]!.index : -1;
  useEffect(() => {
    if (s.rows.length > 0 && last >= s.rows.length - 20) void useSenders.getState().loadMore();
  }, [last, s.rows.length]);

  const ticked = s.ticked.size;
  const unticked = s.rows.some((r) => !r.protected && !s.ticked.has(r.address));
  const headState = ticked === 0 ? 'false' : unticked || s.cursor ? 'mixed' : 'true';
  const active = s.rows[Math.min(s.active, s.rows.length - 1)];

  const bulk = (
    kind: 'move' | 'unsubscribe' | 'always',
    rows: SenderRow[] = [...s.ticked.values()],
  ) => {
    if (rows.length === 0) return;
    const open = useCleanup.getState().open;
    if (kind === 'move') open({ kind, addresses: rows.map((r) => r.address), period: s.period });
    else open({ kind, rows, period: s.period });
  };

  const rowMenu = (x: number, y: number, row: SenderRow) => showRowMenu(x, y, row, setAsk);

  const move = (to: number, extend: boolean) => {
    const next = Math.max(0, Math.min(s.rows.length - 1, to));
    if (extend) {
      const [lo, hi] = next < s.active ? [next, s.active] : [s.active, next];
      for (const r of s.rows.slice(lo, hi + 1)) useSenders.getState().toggle(r, true);
    }
    useSenders.setState({ active: next });
    virt.scrollToIndex(next, { align: 'auto' });
  };

  const onKey = (e: RKE<HTMLDivElement>) => {
    // Buttons inside the grid keep their own keys.
    if (e.target !== e.currentTarget) return;
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 400) / rowH) - 1);
    if (e.ctrlKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      void s.tickAll();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const moves: Record<string, number> = {
      ArrowDown: s.active + 1,
      ArrowUp: s.active - 1,
      Home: 0,
      End: s.rows.length - 1,
      PageDown: s.active + page,
      PageUp: s.active - page,
    };
    if (e.key in moves) {
      e.preventDefault();
      move(moves[e.key]!, e.shiftKey);
      return;
    }
    if (!active) return;
    if (e.key === ' ') {
      e.preventDefault();
      s.toggle(active);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      openSender(active);
    } else if (e.key === 'Delete') {
      e.preventDefault();
      bulk('move', ticked > 0 ? [...s.ticked.values()] : [active]);
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const r = document.getElementById(rowId(active.address))?.getBoundingClientRect();
      rowMenu((r?.left ?? 100) + 56, r?.bottom ?? 100, active);
    }
  };

  const filtered = s.chip !== 'all' || s.query.trim() !== '';
  let empty = null;
  if (s.loading && s.rows.length === 0) {
    empty = (
      <div aria-busy="true" aria-label="Loading senders">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="snd-skel">
            <i />
            <i />
          </div>
        ))}
      </div>
    );
  } else if (s.error && s.rows.length === 0) {
    empty = (
      <EmptyState
        icon="warn"
        title="Couldn't load senders"
        text={s.error}
        action={
          <Button size="sm" onClick={() => void s.reload()}>
            Try again
          </Button>
        }
      />
    );
  } else if (!s.loading && s.rows.length === 0) {
    empty = s.query.trim() ? (
      <EmptyState
        icon="search"
        title={`No sender called "${s.query.trim()}"`}
        action={
          <Button
            size="sm"
            onClick={() => {
              setTyped('');
              s.setFilters({ query: '' });
            }}
          >
            Show all
          </Button>
        }
      />
    ) : filtered ? (
      <EmptyState
        icon="people"
        title="No senders match"
        action={
          <Button size="sm" onClick={() => s.setFilters({ chip: 'all' })}>
            Show all
          </Button>
        }
      />
    ) : s.counting ? (
      <EmptyState
        icon="people"
        title="Counting your senders..."
        text="They show here in a moment."
      />
    ) : (
      <EmptyState
        icon="people"
        title="No senders yet"
        text="Mail will show here after it arrives."
      />
    );
  }

  return (
    <>
      <p className="snd-intro">Who sends you mail. Counted on this PC.</p>
      <div className="snd-filters">
        <input
          className="inp snd-find"
          type="search"
          aria-label="Find a sender"
          placeholder="Find a sender"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        <select
          className="inp"
          aria-label="Period"
          value={s.period}
          onChange={(e) => s.setFilters({ period: e.target.value as SenderPeriod })}
        >
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
          <option value="all">All</option>
        </select>
        <select
          className="inp"
          aria-label="Sort"
          value={s.sort}
          onChange={(e) => s.setFilters({ sort: e.target.value as SenderSort })}
        >
          <option value="mail">Most received</option>
          <option value="neverOpened">Most never opened</option>
          <option value="newest">Newest</option>
          <option value="name">Name</option>
        </select>
      </div>
      <div className="snd-chips" role="group" aria-label="Show">
        {CHIPS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`schip ${s.chip === id ? 'on' : ''}`}
            aria-pressed={s.chip === id}
            onClick={() => s.setFilters({ chip: id })}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="snd-note" role="status">
        {s.counting ? (
          <>
            <i className="spin" /> Counting your senders...{' '}
            {Math.floor((s.counting.done / Math.max(1, s.counting.total)) * 100)}%
          </>
        ) : s.error && s.rows.length > 0 ? (
          <>
            Couldn&apos;t load senders.{' '}
            <button type="button" className="link" onClick={() => void s.reload()}>
              Try again
            </button>
          </>
        ) : s.skipped > 0 ? (
          `${num(s.skipped)} ${s.skipped === 1 ? 'person' : 'people'} you write to ${s.skipped === 1 ? 'was' : 'were'} not selected.`
        ) : !online ? (
          "You're offline. Unsubscribe is not available."
        ) : null}
      </div>

      <div ref={box} className={`snd-grid ${narrow ? 'two' : ''}`}>
        {empty ?? (
          <div
            className="snd-table"
            role="grid"
            aria-label="Senders"
            aria-multiselectable="true"
            aria-rowcount={s.total + 1}
            aria-activedescendant={active ? rowId(active.address) : undefined}
            tabIndex={0}
            onKeyDown={onKey}
          >
            <div className="snd-row snd-hrow" role="row" aria-rowindex={1}>
              <span role="columnheader" className="c-tick">
                <button
                  type="button"
                  role="checkbox"
                  className={`hcheck ${ticked > 0 ? 'on' : ''}`}
                  aria-checked={headState}
                  aria-label="Select all senders shown"
                  onClick={() => (headState === 'true' ? s.clearTicks() : void s.tickAll())}
                >
                  <span className="box" aria-hidden="true">
                    {headState === 'true' ? <Icon name="check" /> : null}
                  </span>
                </button>
              </span>
              {narrow ? (
                // The box beside it carries the name: these words are a bigger target for the mouse.
                <span
                  className="snd-selall"
                  aria-hidden="true"
                  onClick={() => (headState === 'true' ? s.clearTicks() : void s.tickAll())}
                >
                  Select all
                </span>
              ) : null}
              <span role="columnheader" aria-sort={s.sort === 'name' ? 'ascending' : 'none'}>
                Sender
              </span>
              <span
                role="columnheader"
                className="c-mail"
                aria-sort={s.sort === 'mail' ? 'descending' : 'none'}
              >
                Received
              </span>
              <span
                role="columnheader"
                className="c-never"
                aria-sort={s.sort === 'neverOpened' ? 'descending' : 'none'}
              >
                Never opened
              </span>
              <span
                role="columnheader"
                className="c-last"
                aria-sort={s.sort === 'newest' ? 'descending' : 'none'}
              >
                Last
              </span>
              <span role="columnheader" className="c-acc">
                Account
              </span>
              <span role="columnheader" className="c-new">
                New mail
              </span>
              <span role="columnheader" className="c-act">
                <span className="sr-only">Clean up</span>
              </span>
            </div>
            <div
              ref={scroller}
              className="snd-scroll scroll"
              role="rowgroup"
              onScroll={(e) => rememberScroll((e.target as HTMLElement).scrollTop)}
            >
              <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
                {items.map((v) => {
                  const row = s.rows[v.index];
                  if (!row) return null;
                  return (
                    <Row
                      key={row.address}
                      row={row}
                      index={v.index}
                      top={v.start}
                      height={v.size}
                      ticked={s.ticked.has(row.address)}
                      active={v.index === s.active}
                      narrow={narrow}
                      onAsk={setAsk}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {ticked > 0 ? (
        <div className="snd-bar" role="toolbar" aria-label="Actions for selected senders">
          <span className="snd-count" role="status">
            {num(ticked)} selected
          </span>
          <Button variant="primary" size="sm" icon="trash" onClick={() => bulk('move')}>
            Move to Trash
          </Button>
          <Button
            size="sm"
            disabled={!online}
            title={online ? undefined : "You're offline."}
            onClick={() => bulk('unsubscribe')}
          >
            Unsubscribe
          </Button>
          {narrow ? (
            <IconButton
              icon="more"
              label="More actions"
              aria-haspopup="menu"
              onClick={(e) =>
                openMenuAt(e.currentTarget, [
                  { label: 'Always move to Trash', onSelect: () => bulk('always') },
                ])
              }
            />
          ) : (
            <Button size="sm" onClick={() => bulk('always')}>
              Always move to Trash
            </Button>
          )}
          {narrow ? (
            <IconButton icon="x" label="Clear selection" onClick={() => s.clearTicks()} />
          ) : (
            <Button size="sm" variant="subtle" onClick={() => s.clearTicks()}>
              Clear
            </Button>
          )}
        </div>
      ) : null}

      {ask ? (
        <Dialog
          title="Move new mail from a person you write to?"
          size="sm"
          onClose={() => setAsk(null)}
          initialFocus=".foot .btn:not(.primary)"
        >
          <p className="dlg-p">Mail from {personAddress(ask.row.address)} will go to Trash without asking.</p>
          <div className="foot">
            <Button onClick={() => setAsk(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                setAsk(null);
                void saveChoice(ask.row, ask.key, true);
              }}
            >
              Move their new mail
            </Button>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

const rowId = (address: string) => `snd-${address}`;

interface RowProps {
  row: SenderRow;
  index: number;
  top: number;
  height: number;
  ticked: boolean;
  active: boolean;
  narrow: boolean;
  onAsk: AskFn;
}

const Row = memo(function Row({
  row,
  index,
  top,
  height,
  ticked,
  active,
  narrow,
  onAsk,
}: RowProps) {
  const here = () => useSenders.setState({ active: index });
  const onTick = () => {
    here();
    useSenders.getState().toggle(row);
  };
  const onOpen = () => {
    here();
    openSender(row);
  };
  const onMenu = (x: number, y: number) => {
    here();
    showRowMenu(x, y, row, onAsk);
  };
  const onChoose = (k: ChoiceKey) => choose(row, k, onAsk);
  const accounts = useAccountMap();
  const colorOf = useAccountColor();
  const name = personName(row);
  const address = personAddress(row.address);
  const badges = row.accountIds.slice(0, 3);
  const more = row.accountIds.length - badges.length;
  const last = row.lastMs ? day(row.lastMs, false) : '';
  const choice = row.choice ? (row.choice.paused ? 'Paused' : choiceShort(row.choice)) : '';
  const canMove = row.toCleanInPeriod > 0 ? `${num(row.toCleanInPeriod)} can move to Trash` : '';
  const received = `${num(row.mail)} received`;
  const label = [
    name,
    address,
    row.protected ? 'you write to them' : '',
    received,
    `${num(row.neverOpened)} never opened`,
    canMove,
    last ? `last ${last}` : '',
    row.accountIds.map((id) => accounts.get(id)?.displayName ?? '').join(' and '),
    choice ? `new mail: ${choice}` : '',
    ticked ? 'selected' : 'not selected',
  ]
    .filter(Boolean)
    .join(', ');
  const badgeList = (
    <span className="snd-badges">
      {badges.map((id) => {
        const a = accounts.get(id);
        return a ? (
          <AccountBadge key={id} color={colorOf(id)} name={a.displayName} letter={a.badge} />
        ) : null;
      })}
      {more > 0 ? <span className="snd-more">+{more}</span> : null}
    </span>
  );
  const newMail = (e: { currentTarget: HTMLElement }) => {
    const current = choiceKey(row.choice);
    openMenuAt(e.currentTarget, [
      ...CHOICES.map((c): MenuEntry => ({
        label: c.label,
        checked: current === c.key,
        onSelect: () => onChoose(c.key),
      })),
      ...(row.choice
        ? (['sep', { label: 'Remove the choice', onSelect: () => onChoose('none') }] as MenuEntry[])
        : []),
    ]);
  };
  return (
    <div
      id={rowId(row.address)}
      role="row"
      aria-rowindex={index + 2}
      aria-selected={ticked}
      aria-label={label}
      className={`snd-row ${ticked ? 'sel' : ''} ${active ? 'focus' : ''}`}
      style={{ height, transform: `translateY(${top}px)` }}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.clientX, e.clientY);
      }}
    >
      <span role="gridcell" className="c-tick">
        <button
          type="button"
          tabIndex={-1}
          className={`snd-tick ${ticked ? 'checked' : ''}`}
          aria-label={ticked ? `Unselect ${name}` : `Select ${name}`}
          onClick={onTick}
        >
          <span className="box">{ticked ? <Icon name="check" /> : null}</span>
        </button>
      </span>
      <span role="gridcell" className="c-name">
        <button
          type="button"
          tabIndex={-1}
          className="snd-open"
          title={`${name} (${address})`}
          onClick={onOpen}
        >
          <span className="snd-l1">
            {row.protected ? <Icon name="person" /> : null}
            <span className="snd-nm">{name}</span>
            {row.protected && !narrow ? <span className="snd-hint">You write to them</span> : null}
            {/* In two-line rows the choice stands beside the name: the second line is for the numbers. */}
            {narrow && choice ? <span className="snd-hint">{choice}</span> : null}
          </span>
          {narrow ? (
            <span className="snd-l2">
              {[received, `${num(row.neverOpened)} never opened`, last]
                .filter(Boolean)
                .join(' · ')}
            </span>
          ) : (
            // A long line cuts the address, never the number.
            <span className="snd-l2 split">
              <span className="snd-addr">{address}</span>
              {canMove ? <span className="snd-move">· {canMove}</span> : null}
            </span>
          )}
        </button>
      </span>
      <span role="gridcell" className="c-mail">
        {num(row.mail)}
      </span>
      <span role="gridcell" className="c-never">
        {num(row.neverOpened)}
      </span>
      <span role="gridcell" className="c-last">
        {last}
      </span>
      <span role="gridcell" className="c-acc">
        {badgeList}
      </span>
      <span role="gridcell" className="c-new">
        <button
          type="button"
          tabIndex={-1}
          className={`snd-choice ${choice ? '' : 'unset'}`}
          aria-haspopup="menu"
          aria-label={`New mail from ${name}: ${choice || 'nothing set'}`}
          onClick={newMail}
        >
          {choice || 'Choose'}
          <Icon name="chev-d" />
        </button>
      </span>
      <span role="gridcell" className="c-act">
        <button
          type="button"
          tabIndex={-1}
          className="snd-clean"
          aria-label={`Clean up ${name}...`}
          onClick={() => cleanUpSender(row.address, row.name)}
        >
          Clean up
        </button>
      </span>
    </div>
  );
});

/** A choice set from the list: nothing that is here now is moved. */
async function saveChoice(row: SenderRow, key: ChoiceKey, personOk: boolean): Promise<void> {
  const value = choiceValue(key);
  const before = row.choice;
  try {
    if (value) {
      const res = await call('senderChoice.set', {
        addresses: [row.address],
        choice: value,
        ...(personOk ? { personOk } : {}),
      });
      if (res.set.length === 0) {
        toastError('The choice for new mail was not saved.');
        return;
      }
    } else await call('senderChoice.remove', { addresses: [row.address] });
    toast(value ? 'Saved.' : `Choice removed for ${personName(row)}.`, {
      actionLabel: 'Undo',
      duration: 10_000,
      onAction: () =>
        void (async () => {
          await call('senderChoice.remove', { addresses: [row.address] });
          if (before) await call('senderChoice.restore', { choices: [before] });
        })().catch((e) => toastError(wordsOf(e))),
    });
  } catch (e) {
    toastError(wordsOf(e));
  }
}
