// The layer of the attachment preview (DESIGN-SPEC 3.17): the bar, the states that the app draws, and the strip for a
// toast. The file itself is in a view of its own on top of the body of this layer (main/preview); this only says where.
import { useEffect, useRef, useState } from 'react';
import type { PreviewProblemCode, PreviewState } from '../../../../shared/ipc';
import { PREVIEW_MAX_BYTES } from '../../../../shared/previewTypes';
import { Icon } from '../../components/Icon';
import { MiddleEllipsis } from '../../components/MiddleEllipsis';
import { Button, IconButton } from '../../components/ui';
import { windowsExtension } from '../../../../shared/attachmentTypes';
import { call } from '../../lib/api';
import { fileSize } from '../../lib/format';
import { BAR_H, closePreview, previewOpenWith, previewSave, usePreview, type PreviewClick } from '../../store/preview';
import './preview.css';

export const DOWNLOAD_STATE_AFTER_MS = 300;
const PERCENT_STEPS = [75, 50, 25];

/** True when `ms` have passed with `on`. */
function useAfter(ms: number, on: boolean, key: number): boolean {
  const [done, setDone] = useState<number | null>(null);
  useEffect(() => {
    if (!on) return;
    const h = setTimeout(() => setDone(key), ms);
    return () => clearTimeout(h);
  }, [ms, on, key]);
  return on && done === key;
}

/** The height of the newest toast and its room (3.17.4): the view gets that much shorter. */
function useToastStrip(open: boolean): number {
  const [strip, setStrip] = useState(0);
  useEffect(() => {
    const hosts = [...document.querySelectorAll<HTMLElement>('.toasts')];
    if (!open || hosts.length === 0 || typeof ResizeObserver === 'undefined') return;
    const read = () => {
      const h = Math.max(0, ...hosts.map((el) => el.offsetHeight));
      setStrip(h > 0 ? h + 16 : 0);
    };
    const ro = new ResizeObserver(read);
    for (const el of hosts) ro.observe(el);
    read();
    return () => ro.disconnect();
  }, [open]);
  return open ? strip : 0;
}

const view = (s: PreviewState) => s.phase === 'opening' || s.phase === 'password' || s.phase === 'shown';

/** Says where the view may be: at first, and when the layer or the strip changes. */
function useViewPlace(layer: React.RefObject<HTMLDivElement | null>, strip: number, open: boolean, id: number): void {
  useEffect(() => {
    const el = layer.current;
    if (!el || !open) return;
    let said = '';
    const send = () => {
      const r = el.getBoundingClientRect();
      const rect = { x: r.left, y: r.top + BAR_H, width: r.width, height: Math.max(0, r.height - BAR_H), strip };
      const next = JSON.stringify(rect);
      if (next === said) return;
      said = next;
      void call('preview.layout', rect).catch(() => undefined);
    };
    send();
    window.addEventListener('resize', send);
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(send);
    ro?.observe(el);
    return () => {
      window.removeEventListener('resize', send);
      ro?.disconnect();
    };
  }, [layer, strip, open, id]);
}

/** Tab stays inside the preview: at the two ends the focus goes into the view and comes back from it (3.17.7). */
function useTabInside(layer: React.RefObject<HTMLDivElement | null>, open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const onTab = (e: KeyboardEvent) => {
      const el = layer.current;
      const state = usePreview.getState().state;
      if (e.key !== 'Tab' || e.ctrlKey || e.altKey || !el || !state) return;
      const all = [...el.querySelectorAll<HTMLElement>('button:not(:disabled)')];
      const at = all.indexOf(document.activeElement as HTMLElement);
      const edge = e.shiftKey ? at === 0 : at === all.length - 1;
      if (at >= 0 && !edge) return;
      // A toast or the status bar is not part of the preview, but its own Tab order is left alone.
      if (at < 0 && document.activeElement !== document.body && !el.contains(document.activeElement)) return;
      e.preventDefault();
      if (at >= 0 && view(state)) void call('preview.focus', { at: e.shiftKey ? 'end' : 'start' }).catch(() => undefined);
      else all[e.shiftKey ? all.length - 1 : 0]?.focus();
    };
    window.addEventListener('keydown', onTab);
    return () => window.removeEventListener('keydown', onTab);
  }, [layer, open]);
}

/** What a screen reader is told without being asked. */
function useSpoken(s: PreviewState): string {
  const [said, setSaid] = useState('');
  const file = useRef(0);
  const step = useRef(0);
  useEffect(() => {
    if (!s.filename || file.current === s.id) return;
    file.current = s.id;
    step.current = 0;
    setSaid(s.count > 1 ? `${s.filename}, ${s.position} of ${s.count}` : s.filename);
  }, [s.id, s.filename, s.position, s.count]);
  const p = s.progress;
  const percent = p?.total ? (p.received / p.total) * 100 : 0;
  useEffect(() => {
    const next = PERCENT_STEPS.find((n) => percent >= n);
    if (!next || next <= step.current) return;
    step.current = next;
    setSaid(`Downloading, ${next}%`);
  }, [percent]);
  return said;
}

export default function PreviewLayer() {
  const current = usePreview((s) => s.state);
  const leaving = usePreview((s) => s.leaving);
  const click = usePreview((s) => s.click);
  const state = current ?? leaving;
  if (!state || !click) return null;
  return <Layer state={state} click={click} open={current !== null} />;
}

function Layer({ state, click, open }: { state: PreviewState; click: PreviewClick; open: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLSpanElement>(null);
  const strip = useToastStrip(open);
  useViewPlace(ref, strip, open, state.id);
  useTabInside(ref, open);
  const said = useSpoken(state);
  const eml = click.token !== null;
  const focusClose = () => close.current?.querySelector('button')?.focus({ preventScroll: true });

  // On open, and with a state of the app: the focus is on Close (the view takes it by itself when it appears). A
  // button that had it and went away or got disabled must not leave it nowhere.
  const problem = state.phase === 'problem';
  useEffect(() => {
    if (open) focusClose();
  }, [open, problem, click.attachmentId]);
  useEffect(() => {
    if (open && document.activeElement === document.body) focusClose();
  });

  const downloading = useAfter(DOWNLOAD_STATE_AFTER_MS, state.phase === 'downloading', state.id);
  return (
    <div ref={ref} className={`pv-layer ${open ? '' : 'pv-leaving'}`} role="region" aria-label="File preview">
      <div className="pv-barbox">
        <div className="pv-bar">
          <span ref={close} style={{ display: 'contents' }}>
            <Button variant="subtle" icon="x" aria-label="Close preview" title="Close (Esc)" onClick={closePreview}>
              Close
            </Button>
          </span>
          <span className="pv-sep" />
          <Name state={state} click={click} />
          {state.count > 1 ? (
            <div className="pv-nav">
              <IconButton icon="back" label="Previous file" title="Previous file (Ctrl+Left)" disabled={!state.canPrevious} onClick={() => step(-1)} />
              <span className="pv-count">
                {state.position} of {state.count}
              </span>
              <IconButton icon="chev-r" label="Next file" title="Next file (Ctrl+Right)" disabled={!state.canNext} onClick={() => step(1)} />
            </div>
          ) : null}
          <Button className="pv-save" icon="save" aria-label="Save as" title="Save as (Ctrl+S)" disabled={!state.canUse} onClick={() => void previewSave()}>
            <span>Save as...</span>
          </Button>
          {eml ? null : (
            <Button className="pv-openwith" icon="open-ext" aria-label="Open in another program" title="Open in another program" disabled={!state.canUse} onClick={() => void previewOpenWith()}>
              <span>Open in another program</span>
            </Button>
          )}
        </div>
      </div>
      <div className={`pv-body ${view(state) ? 'pv-has-view' : ''}`}>
        {state.phase === 'problem' ? <Problem state={state} eml={eml} /> : downloading ? <Downloading state={state} /> : null}
      </div>
      {strip ? <div className="pv-strip" style={{ height: strip }} /> : null}
      <div className="sr-only" role="status" aria-live="polite">
        {said}
      </div>
    </div>
  );
}

const step = (by: 1 | -1) => void call('preview.step', { by }).catch(() => undefined);

const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

function Name({ state, click }: { state: PreviewState; click: PreviewClick }) {
  const name = state.filename || click.filename;
  const info = [state.kind === 'pdf' ? 'PDF' : 'Picture', fileSize(state.size), click.sender].filter(Boolean).join(' · ');
  return (
    <div className="pv-name">
      <div className="pv-file" title={name}>
        {/* A right-to-left name stays in one piece (its halves would swap sides), in the app's direction: the extension
            stays at the end, where it cannot be mistaken. */}
        <MiddleEllipsis text={name} tail={RTL.test(name) ? name.length : Math.min(12, windowsExtension(name).length + 5)} />
      </div>
      {state.mailGone ? (
        <div className="pv-meta pv-gone">
          <Icon name="warn" /> Mail moved or deleted.
        </div>
      ) : (
        <div className="pv-meta">{info}</div>
      )}
    </div>
  );
}

function Downloading({ state }: { state: PreviewState }) {
  const p = state.progress;
  const total = p?.total || 0;
  const percent = total ? Math.min(100, Math.round((p!.received / total) * 100)) : null;
  return (
    <div className="pv-state">
      <Icon name="download" size={48} />
      <h2>Downloading...</h2>
      <div
        className={`pv-progress ${percent === null ? 'pv-unknown' : ''}`}
        role="progressbar"
        aria-label="Downloading"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <i style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
      {p && p.received > 0 ? <p>{percent === null ? fileSize(p.received) : `${fileSize(p.received)} of ${fileSize(total)} (${percent}%)`}</p> : null}
      {p?.slow ? <p>The connection is slow.</p> : null}
      <div className="pv-buttons">
        <Button onClick={closePreview}>Cancel</Button>
      </div>
    </div>
  );
}

function problemText(state: PreviewState, eml: boolean): { title: string; text: string } {
  const p = state.problem!;
  const elsewhere = eml ? 'Save it to your PC.' : 'Open it in another program, or save it.';
  const texts: Record<PreviewProblemCode, [string, string]> = {
    offline: ['You are offline', 'This file is not on your PC yet. Connect to the internet to see it.'],
    failed: ['Download failed', 'Letterdock could not download this file.'],
    cannotShow: ['This file cannot be shown', `It may be damaged, or it is not really a ${state.kind === 'pdf' ? 'PDF' : 'picture'}.`],
    tooLarge: ['This file is too large to show here', `${fileSize(p.bytes ?? state.size)}. The limit is ${fileSize(PREVIEW_MAX_BYTES)}. ${elsewhere}`],
    tooManyPixels: ['This file is too large to show here', `${p.width} × ${p.height} pixels. ${elsewhere}`],
    stopped: ['This file took too long', 'Letterdock stopped showing it. Your mail is fine.'],
    diskFull: ['Your disk is full', 'Letterdock needs space to show this file. Free some space, then try again.'],
    gone: ['This file is no longer there', eml ? 'The mail file was closed or changed.' : 'The message was moved or deleted before the file arrived.'],
  };
  const [title, text] = texts[p.code];
  return { title, text };
}

function Problem({ state, eml }: { state: PreviewState; eml: boolean }) {
  const code = state.problem!.code;
  const { title, text } = problemText(state, eml);
  const retry = code === 'offline' || code === 'failed' || code === 'diskFull' || code === 'stopped';
  const use = code === 'cannotShow' || code === 'tooLarge' || code === 'tooManyPixels' || code === 'stopped';
  return (
    <div className="pv-state">
      <Icon name={code === 'offline' ? 'cloud-off' : 'warn'} size={48} className={code === 'offline' ? undefined : 'pv-bad'} />
      <h2 role="alert">{title}</h2>
      <p>{text}</p>
      <div className="pv-buttons">
        {retry ? (
          <Button variant="primary" onClick={() => void call('preview.retry').catch(() => undefined)}>
            Try again
          </Button>
        ) : null}
        {use && !eml ? (
          <Button variant={retry ? 'secondary' : 'primary'} icon="open-ext" disabled={!state.canUse} onClick={() => void previewOpenWith()}>
            Open in another program
          </Button>
        ) : null}
        {use ? (
          <Button variant={retry || !eml ? 'secondary' : 'primary'} icon="save" disabled={!state.canUse} onClick={() => void previewSave()}>
            Save as...
          </Button>
        ) : null}
        {code === 'gone' ? <Button onClick={closePreview}>Close</Button> : null}
      </div>
    </div>
  );
}
