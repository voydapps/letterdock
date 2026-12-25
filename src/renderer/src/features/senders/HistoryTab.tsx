// "History": what clean-ups and choices moved, newest first, with Undo (DESIGN-SPEC 0.8 C3).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CleanupLogEntry } from '../../../../shared/ipc';
import { personName, subjectLine } from '../../../../shared/personName';
import { Button, EmptyState, IconButton } from '../../components/ui';
import { call } from '../../lib/api';
import { copiesText, countMessages, restoreWords, stillThereText, useUndo } from '../../store/undo';
import { toastError } from '../../store/toasts';
import { wordsOf } from './cleanupRun';
import { day, num, senders } from './words';

const PAGE = 50;

interface Late {
  refused: number;
  maybe: number;
  copies: number;
}
const NOTHING: Late = { refused: 0, maybe: 0, copies: 0 };

function lineOf(said: string, asked: number, { refused, maybe, copies } = NOTHING): string {
  // (Never more than the entry has.)
  const [r, m, c] = [refused, maybe, copies].map((n) => Math.min(n, asked)) as [
    number,
    number,
    number,
  ];
  const line = r > 0 ? stillThereText(r, m, asked) : said;
  return c > 0 ? `${line} ${copiesText(c)}` : line;
}

export function HistoryTab() {
  const [items, setItems] = useState<CleanupLogEntry[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<number, { subjects: string[]; more: number } | null>>({});
  const [said, setSaid] = useState<Record<number, string>>({});
  /** What the server did not do of the last Undo of an entry. It can come before the Undo answers, and in parts. */
  const [late, setLate] = useState<Record<number, Late>>({});
  /** Entries whose Undo runs. The ref is for a second click before the next render. */
  const [busy, setBusy] = useState<ReadonlySet<number>>(new Set());
  const running = useRef(new Set<number>());
  const count = useRef(PAGE);
  /** The row whose Undo was pressed: the focus stays there when the button goes away. */
  const undone = useRef<number | null>(null);

  useEffect(() => {
    const id = undone.current;
    if (id === null) return;
    // Only for the first list after the Undo: a later one must not pull the focus back.
    undone.current = null;
    if (document.activeElement === document.body)
      document.querySelector<HTMLElement>(`[data-log="${id}"] button`)?.focus();
  }, [items]);

  const load = useCallback(() => {
    call('cleanupLog.list', { limit: count.current }).then(
      (r) => {
        setItems(r.items);
        setNext(r.nextCursor);
        setError(null);
      },
      (e) => setError(wordsOf(e)),
    );
  }, []);
  useEffect(() => {
    load();
    return window.api.on((e) => {
      if (e.type === 'cleanup:logChanged') load();
      if (e.type !== 'undo:changed') return;
      // The server refused the way back, or it kept a copy: what the line says is not right any more.
      const add = (token: string | null, n: Partial<Late>) => {
        const id = Number(/^cleanup:(\d+)$/.exec(token ?? '')?.[1]);
        if (!id) return;
        setLate((l) => {
          const { refused, maybe, copies } = l[id] ?? NOTHING;
          const sum = {
            refused: refused + (n.refused ?? 0),
            maybe: maybe + (n.maybe ?? 0),
            copies: copies + (n.copies ?? 0),
          };
          return { ...l, [id]: sum };
        });
      };
      for (const r of e.refused ?? []) add(r.undoToken, { refused: r.count, maybe: r.maybe });
      for (const c of e.copies ?? []) add(c.undoToken, { copies: c.count });
    });
  }, [load]);

  const toggle = (id: number) => {
    if (id in open) {
      setOpen(({ [id]: _gone, ...rest }) => rest);
      return;
    }
    setOpen((o) => ({ ...o, [id]: null }));
    call('cleanupLog.items', { id }).then(
      (r) => setOpen((o) => (id in o ? { ...o, [id]: r } : o)),
      (e) => toastError(wordsOf(e)),
    );
  };

  const undo = async (e: CleanupLogEntry) => {
    if (running.current.has(e.id)) return;
    running.current.add(e.id);
    setBusy(new Set(running.current));
    // What was said before this Undo is over when it is done, not earlier: the call can be refused.
    const old = late[e.id] ?? NOTHING;
    try {
      const r = await call('cleanupLog.undo', { id: e.id });
      // The same step must not be undone again by Ctrl+Z or the toast.
      useUndo.getState().drop(`cleanup:${e.id}`);
      // Totals of this entry, so the line agrees with the row after a second Undo.
      const words = restoreWords({
        ...r,
        asked: e.count,
        restored: e.restored + r.restored,
        gone: e.gone + r.gone,
      });
      setSaid((s) => ({ ...s, [e.id]: words }));
      setLate((l) => {
        const now = l[e.id] ?? NOTHING;
        const since = {
          refused: now.refused - old.refused,
          maybe: now.maybe - old.maybe,
          copies: now.copies - old.copies,
        };
        return { ...l, [e.id]: since };
      });
      undone.current = e.id;
      load();
    } catch (err) {
      toastError(wordsOf(err));
    } finally {
      running.current.delete(e.id);
      setBusy(new Set(running.current));
    }
  };

  if (error && !items) {
    return (
      <EmptyState
        icon="warn"
        title="Couldn't load History"
        text={error}
        action={
          <Button size="sm" onClick={load}>
            Try again
          </Button>
        }
      />
    );
  }
  if (!items)
    return (
      <p className="snd-intro" aria-busy="true">
        Loading...
      </p>
    );
  return (
    <>
      <p className="snd-intro">Mail moved to Trash by Clean up. This list keeps 30 days.</p>
      <div className="snd-scroll-page scroll">
        {items.length === 0 ? (
          <EmptyState
            icon="clock"
            title="Nothing here yet"
            text="Clean up a sender and it shows here."
          />
        ) : (
          <ul className="snd-items">
            {items.map((e) => {
              const who = e.senders > 1 ? senders(e.senders) : personName(e);
              const how =
                e.kind === 'auto'
                  ? `automatic${e.mode === 'age' ? ` (after ${e.days} days)` : e.mode === 'newest' ? ' (keep newest)' : ''}`
                  : '';
              const left = e.count - e.restored - e.gone;
              const shown = open[e.id];
              return (
                <li key={e.id} data-log={e.id} className="snd-item snd-log">
                  <IconButton
                    icon={e.id in open ? 'chev-d' : 'chev-r'}
                    label={`${e.id in open ? 'Hide' : 'Show'} subjects, ${who}`}
                    size="sm"
                    aria-expanded={e.id in open}
                    onClick={() => toggle(e.id)}
                  />
                  <span className="snd-when">{when(e.ts)}</span>
                  <div className="snd-who">
                    <b>{who}</b>
                    <span>{[countMessages(e.count), how].filter(Boolean).join(' · ')}</span>
                  </div>
                  <div className="snd-item-actions">
                    {(e.restored > 0 || e.undone || left <= 0) &&
                    !(said[e.id] && e.restored < e.count) ? (
                      <span className="snd-hint">
                        {e.restored >= e.count
                          ? 'Restored'
                          : e.count === 1
                            ? 'Not restored'
                            : `${num(e.restored)} of ${num(e.count)} restored`}
                      </span>
                    ) : null}
                    {!e.undone && left > 0 ? (
                      <Button
                        size="sm"
                        // Not `disabled`: that would take the focus away.
                        loading={busy.has(e.id)}
                        aria-disabled={busy.has(e.id) || undefined}
                        aria-label={`Undo, ${countMessages(left)}, ${who}`}
                        onClick={() => void undo(e)}
                      >
                        Undo
                      </Button>
                    ) : null}
                  </div>
                  {said[e.id] ? (
                    <p className="snd-said" role="status">
                      {lineOf(said[e.id]!, e.count, late[e.id])}
                    </p>
                  ) : null}
                  {e.id in open ? (
                    <ul className="snd-subjects">
                      {!shown ? <li>Loading...</li> : null}
                      {shown?.subjects.map((s, i) => (
                        <li key={i}><bdi>{subjectLine(s)}</bdi></li>
                      ))}
                      {shown && shown.more > 0 ? <li>and {num(shown.more)} more</li> : null}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {next !== null ? (
          <Button
            size="sm"
            onClick={() => {
              count.current += PAGE;
              load();
            }}
          >
            Show older
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** "Today 09:12", "Yesterday", "3 Oct". */
function when(ms: number): string {
  const start = new Date().setHours(0, 0, 0, 0);
  if (ms >= start)
    return `Today ${new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  if (ms >= start - 86_400_000) return 'Yesterday';
  return day(ms, false);
}
