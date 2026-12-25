// The attachment preview of this window (DESIGN-SPEC 3.17). Main owns it and tells what happens (`preview:state`);
// this store only keeps the last word and what main does not know (the sender's name). It is in the start bundle, so it
// stays small: everything that can be seen is in features/preview, loaded on the first click.
import { create } from 'zustand';
import { displayFileName } from '../../../shared/fileName';
import type { PreviewState } from '../../../shared/ipc';
import { previewKind, type PreviewKind } from '../../../shared/previewTypes';
import { asAppError, call } from '../lib/api';
import { toast, toastError } from './toasts';

/** What the chip that was clicked knows. Shown until main has read the list of files, and for the focus. */
export interface PreviewClick {
  attachmentId: number;
  filename: string;
  size: number;
  kind: PreviewKind;
  /** Null in a .eml window. */
  sender: string | null;
  /** The token of a .eml window. */
  token: string | null;
}

interface PreviewStore {
  state: PreviewState | null;
  click: PreviewClick | null;
  /** The last state, while the layer fades out. */
  leaving: PreviewState | null;
}

export const usePreview = create<PreviewStore>(() => ({ state: null, click: null, leaving: null }));

export const isPreviewOpen = () => usePreview.getState().state !== null;

export const FADE_OUT_MS = 100;
/** The bar of the app (3.17.2): the view starts under it. */
export const BAR_H = 48;

/** After a close from here: states that were on their way must not open the layer again. */
let closing = false;
let fade: ReturnType<typeof setTimeout> | undefined;

/** Where the view goes: under the bar, down to the end of the content area. */
function sendLayout(host: Element): void {
  const r = host.getBoundingClientRect();
  void call('preview.layout', { x: r.left, y: r.top + BAR_H, width: r.width, height: Math.max(0, r.height - BAR_H), strip: 0 }).catch(() => undefined);
}

export function openPreview(a: { id: number; filename: string | null; size: number }, more: { sender: string | null; token: string | null }): void {
  const kind = previewKind(a.filename);
  const now = usePreview.getState();
  if (!kind || (now.state && now.click?.attachmentId === a.id)) return; // (a double click counts once)
  // (The name as the chip shows it: marks that turn text around are not for the eye.)
  const click: PreviewClick = { attachmentId: a.id, filename: displayFileName(a.filename!), size: a.size, kind, ...more };
  closing = false;
  clearTimeout(fade);
  const first: PreviewState = {
    id: 0, attachmentId: a.id, filename: '', kind, size: a.size, position: 1, count: 1,
    phase: 'downloading', progress: null, problem: null, mailGone: false, canPrevious: false, canNext: false, canUse: false,
  };
  usePreview.setState({ click, state: first, leaving: null });
  void call('preview.open', { attachmentId: a.id, ...(more.token ? { token: more.token } : {}) }).catch((e) => {
    dropPreview();
    toastError(asAppError(e).message);
  });
  // Right behind the call, not after the layer is loaded: a file that is on this PC is on screen at once, and main
  // must know by then where the view may be.
  const host = document.querySelector('[data-pv-host]');
  if (host) sendLayout(host);
}

/** Back to the chip of the file that was shown last, else to the mail, else to the list. */
function returnFocus(id: number): void {
  const at = document.activeElement;
  if (at && at !== document.body && !at.closest('.pv-layer')) return; // something else took the focus
  const chip = document.querySelector<HTMLElement>(`[data-att="${id}"]`);
  if (chip) {
    chip.scrollIntoView?.({ block: 'nearest' });
    chip.focus();
    if (document.activeElement === chip) return;
  }
  const body = document.querySelector<HTMLElement>('#pane-reading .mbody iframe, #pane-reading .mbody');
  if (body) {
    if (!body.hasAttribute('tabindex')) body.setAttribute('tabindex', '0');
    body.focus({ preventScroll: true });
    if (document.activeElement === body) return;
  }
  document.querySelector<HTMLElement>('#pane-list [role=listbox]')?.focus();
}

/** Takes the layer away. Safe to call again. */
function dropPreview(): void {
  const { state } = usePreview.getState();
  if (!state) return;
  usePreview.setState({ state: null, leaving: state });
  clearTimeout(fade);
  fade = setTimeout(() => usePreview.setState({ leaving: null }), FADE_OUT_MS);
  // Now, not after the next drawing: the app must take the focus again, and what comes next (a dialog) records it.
  document.querySelector('.pv-under')?.removeAttribute('inert');
  delete document.documentElement.dataset['preview'];
  returnFocus(state.attachmentId);
}

/** Close, Cancel, and "close first": before anything of the app shows over the area of the preview. */
export function closePreview(): void {
  if (!isPreviewOpen()) return;
  closing = true;
  dropPreview();
  void call('preview.close')
    .catch(() => undefined)
    .finally(() => (closing = false));
}

export function applyPreviewState(state: PreviewState | null): void {
  if (!state) {
    closing = false;
    dropPreview();
  } else if (!closing && isPreviewOpen()) usePreview.setState({ state });
}

export function previewFileName(): string {
  const { state, click } = usePreview.getState();
  return state?.filename || click?.filename || '';
}

export async function previewSave(): Promise<void> {
  if (!usePreview.getState().state?.canUse) return;
  const name = previewFileName(); // (the preview may be closed while the dialog is open)
  try {
    if ((await call('preview.saveAs')).saved) toast(`Saved ${name}.`);
  } catch (e) {
    const { code } = asAppError(e);
    if (code !== 'CANCELLED') toastError(code === 'DB_ERROR' ? 'Your disk is full. The file was not saved.' : 'Letterdock could not save this file.');
  }
}

export async function previewOpenWith(): Promise<void> {
  const { state, click } = usePreview.getState();
  if (!state?.canUse || click?.token) return;
  try {
    await call('preview.openWith');
  } catch (e) {
    if (asAppError(e).code !== 'CANCELLED') toastError('This file could not be opened in another program.');
  }
}
