// The tri-state header check box and the "select all 2,340" banner (DESIGN-SPEC 0.8 C6).
import { useEffect, useMemo, useState } from 'react';
import type { SelectionSnapshot } from '../../../../shared/ipc';
import { Icon } from '../../components/Icon';
import { call, isUnsupported } from '../../lib/api';
import { allLoadedTicked, useList } from '../../store/list';

/** The snapshot behind the banner's "Select all N" link, once the engine has counted. */
let offer: SelectionSnapshot | null = null;
/** The engine answered that it cannot count: do not ask again in this session. */
let cannotCount = false;

/** Ctrl+A in the list: the loaded rows first, then (pressed again) everything the banner offers. */
export function selectAllStep(): void {
  const s = useList.getState();
  if (s.all) return;
  if (offer && allLoadedTicked(s)) s.selectEverything(offer);
  else s.selectAll();
}

export function HeaderCheck() {
  const hasRows = useList((s) => s.items.length > 0);
  const some = useList((s) => s.all !== null || (s.boxMode && s.selectedIds.length > 0));
  const every = useList((s) => (s.all ? s.all.excluded.size === 0 : allLoadedTicked(s)));
  const state = some ? (every ? 'true' : 'mixed') : 'false';
  return (
    <button
      type="button"
      role="checkbox"
      className={`hcheck ${some ? 'on' : ''}`}
      aria-checked={state}
      aria-label="Select all messages"
      title="Select all (Ctrl+A)"
      disabled={!hasRows}
      onClick={() => {
        if (state === 'true') useList.getState().setSelectMode(false);
        else useList.getState().selectAll();
        document
          .querySelector<HTMLElement>('#pane-list [role=listbox]')
          ?.focus({ preventScroll: true });
      }}
    >
      <span className="box" aria-hidden="true">
        {state === 'true' ? <Icon name="check" /> : null}
      </span>
    </button>
  );
}

const n = (v: number) => v.toLocaleString('en-US');

/** `where`: the name of the list ("All inboxes"). */
export function SelectAllBanner({ where }: { where: string }) {
  const all = useList((s) => s.all);
  const ticked = useList((s) => allLoadedTicked(s));
  const more = useList((s) =>
    s.snoozed ? false : s.search ? s.search.totalApprox > s.items.length : !!s.nextCursor,
  );
  if (all) return <AllBanner where={where} />;
  return ticked && more ? <OfferBanner /> : null;
}

/** Older mail that was never downloaded is not part of "all". */
function OlderNote() {
  const older = useList((s) => s.canLoadOlder && !s.endReached);
  return older ? <> Older mail on the server is not included.</> : null;
}

function AllBanner({ where }: { where: string }) {
  const all = useList((s) => s.all)!;
  const grouped = useList((s) => s.grouped);
  const search = useList((s) => !!s.search);
  const { snap, excluded, excludedMessages } = all;
  const messages = snap.messages - excludedMessages;
  const what = search
    ? `${n(messages)} results`
    : grouped
      ? `${n(snap.conversations - excluded.size)} conversations (${n(messages)} messages)`
      : `${n(messages)} messages`;
  return (
    <div className="sel-banner" role="status">
      {excluded.size > 0 ? (
        <>{what} selected.</>
      ) : search ? (
        <>All {what} are selected.</>
      ) : (
        <>
          All {what} on this PC in {where} are selected.
        </>
      )}{' '}
      <button
        type="button"
        className="link"
        onClick={() => useList.getState().setSelectMode(false)}
      >
        Clear
      </button>
      <OlderNote />
    </div>
  );
}

/** The engine's count for one request. `snap` null: it cannot do it. */
interface Counted {
  req: object;
  snap: SelectionSnapshot | null;
}

/**
 * Every loaded row is ticked and there is more. The engine counts first (the numbers are part of the
 * link). Without that part of the engine there is no link.
 */
function OfferBanner() {
  const [answer, setAnswer] = useState<Counted | null>(null);
  const shownRows = useList((s) => s.items.length);
  const grouped = useList((s) => s.grouped);
  const scope = useList((s) => s.scope);
  const search = useList((s) => s.search);
  const unreadOnly = useList((s) => s.unreadOnly);
  const req = useMemo(
    () => ({
      ...(search
        ? {
            search: {
              query: search.query,
              ...(search.accountId ? { accountId: search.accountId } : {}),
            },
          }
        : { scope: scope! }),
      unreadOnly,
      grouped,
    }),
    // The search object changes on every reload: only its words and account matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scope, search?.query, search?.accountId, unreadOnly, grouped],
  );

  useEffect(() => {
    let alive = true;
    if (cannotCount) return;
    call('selection.create', req)
      .then((snap) => {
        if (!alive) return;
        offer = snap;
        setAnswer({ req, snap });
      })
      .catch((e) => {
        if (isUnsupported(e)) cannotCount = true;
        if (alive) setAnswer({ req, snap: null });
      });
    return () => {
      alive = false;
      offer = null;
    };
  }, [req]);

  const counted = answer?.req === req ? answer : null;
  const snap = counted?.snap ?? null;
  const noun = search ? 'results' : grouped ? 'conversations' : 'messages';
  return (
    <div className="sel-banner" role="status">
      All {n(shownRows)} shown {noun} are selected.{' '}
      {cannotCount ? null : !counted ? (
        <span className="counting">
          <i className="spin" />
          Counting...
        </span>
      ) : snap ? (
        <>
          <button
            type="button"
            className="link"
            onClick={() => useList.getState().selectEverything(snap)}
          >
            {search
              ? `Select all ${n(snap.messages)} results`
              : grouped
                ? `Select all ${n(snap.conversations)} conversations (${n(snap.messages)} messages)`
                : `Select all ${n(snap.messages)}`}
          </button>
          <OlderNote />
        </>
      ) : null}
    </div>
  );
}
