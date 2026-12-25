// The one growing Undo toast (DESIGN-SPEC 0.8 C5): bottom right over the reading area, or a strip
// above the status bar in a narrow window.
import { useEffect, useRef, useState } from 'react';
import { IconButton, ToastHost } from '../../components/ui';
import { useBulk } from '../../lib/bulk';
import { OfferCard, useOfferOpen } from '../senders/OfferCard';
import { useUi } from '../../store/ui';
import { usePreview } from '../../store/preview';
import { countMessages, registerUndoHost, summarize, undoShown, useUndo } from '../../store/undo';

/** How long the toast stays after the last action. */
export const UNDO_TOAST_MS = 10_000;
/** The new total is read once, after this much quiet. */
const ANNOUNCE_AFTER_MS = 1000;

/** True while the toast has something to show. */
export function useUndoToastOpen(): boolean {
  const undo = useUndo((s) => s.shown.length > 0 || s.result !== null);
  const bulk = useBulk((s) => s.progress !== null);
  const offer = useOfferOpen();
  return undo || bulk || offer;
}

/** A big action that is running: how far it is, and Stop. */
function BulkToast() {
  const p = useBulk((s) => s.progress);
  const stopping = useBulk((s) => s.stopping);
  const stop = useBulk((s) => s.stop);
  if (!p) return null;
  const text = `${p.verb}... ${p.done.toLocaleString('en-US')} of ${p.total.toLocaleString('en-US')}`;
  return (
    <div className="toast info undo">
      <span className="tx">{text}</span>
      <button type="button" className="link" disabled={stopping} onClick={stop}>
        {stopping ? 'Stopping...' : 'Stop'}
      </button>
      <div
        className="tbar"
        role="progressbar"
        aria-label={p.verb}
        aria-valuemin={0}
        aria-valuemax={p.total}
        aria-valuenow={p.done}
      >
        <i style={{ width: `${p.total > 0 ? Math.min(100, (p.done / p.total) * 100) : 0}%` }} />
      </div>
    </div>
  );
}

export function UndoToast() {
  const steps = useUndo((s) => s.steps);
  const shown = useUndo((s) => s.shown);
  const result = useUndo((s) => s.result);
  const stamp = useUndo((s) => s.stamp);
  const note = useUndo((s) => s.note);
  const hide = useUndo((s) => s.hide);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const open = shown.length > 0 || result !== null;
  // Closed under the pointer (Ctrl+Z): no "leave" event comes, so the pause must not stay.
  if (!open && (hover || focus)) {
    setHover(false);
    setFocus(false);
  }
  const paused = hover || focus;
  const stays = !!result?.partial;

  useEffect(() => {
    if (!open || paused || stays) return;
    const h = setTimeout(hide, UNDO_TOAST_MS);
    return () => clearTimeout(h);
  }, [open, paused, stays, stamp, hide]);

  if (!open) return null;
  const sum = result ? null : summarize(steps, shown);
  if (!result && !sum) return null;
  return (
    <div
      className="toast info undo"
      role="group"
      aria-label="Undo"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false);
      }}
    >
      <span className="tx">
        {result ? result.text : (note ?? sum!.title)}
        {!note && sum?.detail ? <small>{sum.detail}</small> : null}
      </span>
      {sum ? (
        <button
          type="button"
          className="link"
          aria-label={`${sum.action}, ${countMessages(sum.count)}`}
          onClick={() => {
            // The toast (and the button that had focus) goes away: forget the pause.
            setHover(false);
            setFocus(false);
            void undoShown();
          }}
        >
          {sum.action}
        </button>
      ) : null}
      <IconButton
        icon="x"
        label="Close"
        size="xs"
        onClick={() => {
          setHover(false);
          setFocus(false);
          hide();
        }}
      />
    </div>
  );
}

/** The screen reader line: one new total after 1 s of quiet, not one per delete. */
function UndoAnnouncer() {
  const announce = useUndo((s) => s.announce);
  const [said, setSaid] = useState('');
  useEffect(() => {
    const h = setTimeout(() => setSaid(announce), announce ? ANNOUNCE_AFTER_MS : 0);
    return () => clearTimeout(h);
  }, [announce]);
  return (
    <div className="sr-only" role="status" data-testid="undo-announce">
      {said}
    </div>
  );
}

/** The main window's toasts. Wide and medium: the undo toast sits at the bottom of the stack. */
export function ToastStack() {
  // With a preview open every toast is here, in the strip under it: the narrow window's dock lies behind the layer.
  const preview = usePreview((s) => s.state !== null);
  const narrow = useUi((s) => s.mode === 'narrow') && !preview;
  const ref = useRef<HTMLDivElement>(null);
  const open = useUndoToastOpen();

  useEffect(() => registerUndoHost(), []);

  // The reading pane gets room below the mail while the stack covers its corner.
  useEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    if (!el || narrow || !open || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() =>
      root.style.setProperty('--toast-h', el.offsetHeight ? `${el.offsetHeight + 8}px` : '0px'),
    );
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--toast-h');
    };
  }, [narrow, open]);

  // Any toast, also a plain "Saved.": how much of the bottom of the window it covers. The Senders
  // page keeps its bar and last rows above that.
  useEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const box = el.getBoundingClientRect();
      root.style.setProperty(
        '--toasts-cover',
        el.childElementCount && box.height ? `${window.innerHeight - box.top}px` : '0px',
      );
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--toasts-cover');
    };
  }, []);

  return (
    <>
      <ToastHost corner aboveDock={narrow && open} ref={ref}>
        {narrow ? null : (
          <>
            <OfferCard />
            <BulkToast />
            <UndoToast />
          </>
        )}
      </ToastHost>
      <UndoAnnouncer />
    </>
  );
}

/** Narrow window: the strip between the content and the status bar. */
export function UndoDock() {
  const preview = usePreview((s) => s.state !== null);
  const narrow = useUi((s) => s.mode === 'narrow') && !preview;
  const open = useUndoToastOpen();
  if (!narrow || !open) return null;
  return (
    <div className="undo-dock">
      <OfferCard />
      <BulkToast />
      <UndoToast />
    </div>
  );
}
