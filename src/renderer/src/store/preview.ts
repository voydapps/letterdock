// The attachment preview of this window (DESIGN-SPEC 3.17). Main owns it and tells what happens (`preview:state`);
// this store only keeps the last word and what main does not know (the sender's name). It is in the start bundle, so it
// stays small: everything that can be seen is in features/preview, loaded on the first click.
//
// The file is in a view of main on top of this page, and its bar with "Close" is drawn here. They must come and go
// together although each side hears from the other a moment later. So every opening has a number (`click.opening`), and
// every state and every call says which one it is about:
//  - what comes for another opening than the one on screen changes nothing here;
//  - when main shows a file that this page does not show, this page tells it to close that one.
import { create } from 'zustand';
import { displayFileName } from '../../../shared/fileName';
import type { PreviewState } from '../../../shared/ipc';
import { previewKind, type PreviewKind } from '../../../shared/previewTypes';
import { asAppError, call } from '../lib/api';
import { toast, toastError } from './toasts';

/** What the chip that was clicked knows. Shown until main has read the list of files, and for the focus. */
export interface PreviewClick {
  opening: number;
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

/** Starts at the clock: a page that loads again must not use the numbers of the one before. */
let lastOpening = Date.now();
/** For this one main has been told to close. It says it only once: states can come many times in a second. */
let told = 0;
let fade: ReturnType<typeof setTimeout> | undefined;

const isShown = (opening: number) => isPreviewOpen() && usePreview.getState().click?.opening === opening;

/** `null`: whatever is open. */
function closeInMain(opening: number | null): void {
  if (opening !== null) {
    if (told === opening) return;
    told = opening;
  }
  void call('preview.close', { opening }).catch(() => {
    if (told === opening) told = 0; // (its next state says it again)
  });
}

/** This page has just started and shows no file. The page before it may have asked for one with its last breath. */
export const noPreviewYet = (): void => closeInMain(null);

/** Where the view goes: under the bar, down to the end of the content area. */
function sendLayout(host: Element, opening: number): void {
  const r = host.getBoundingClientRect();
  void call('preview.layout', { x: r.left, y: r.top + BAR_H, width: r.width, height: Math.max(0, r.height - BAR_H), strip: 0, opening }).catch(() => undefined);
}

export function openPreview(a: { id: number; filename: string | null; size: number }, more: { sender: string | null; token: string | null }): void {
  const kind = previewKind(a.filename);
  const now = usePreview.getState();
  if (!kind || (now.state && now.click?.attachmentId === a.id)) return; // (a double click counts once)
  // (The name as the chip shows it: marks that turn text around are not for the eye.)
  const opening = (lastOpening = Math.max(lastOpening + 1, 1));
  const click: PreviewClick = { opening, attachmentId: a.id, filename: displayFileName(a.filename!), size: a.size, kind, ...more };
  clearTimeout(fade);
  const first: PreviewState = {
    id: -opening, attachmentId: a.id, filename: '', kind, size: a.size, position: 1, count: 1,
    phase: 'downloading', progress: null, problem: null, mailGone: false, canPrevious: false, canNext: false, canUse: false,
  };
  usePreview.setState({ click, state: first, leaving: null });
  // (`dropPreview` has just taken them away, when one was closed and nothing was drawn since.)
  document.querySelector('.pv-under')?.setAttribute('inert', '');
  document.documentElement.dataset['preview'] = '';
  void call('preview.open', { attachmentId: a.id, ...(more.token ? { token: more.token } : {}), opening }).catch((e) => {
    if (isShown(opening)) {
      dropPreview();
      closeInMain(null);
    }
    toastError(asAppError(e).message);
  });
  // Right behind the call, not after the layer is loaded: a file that is on this PC is on screen at once, and main
  // must know by then where the view may be.
  const host = document.querySelector('[data-pv-host]');
  if (host) sendLayout(host, opening);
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
  const { state, click } = usePreview.getState();
  if (!state || !click) return;
  dropPreview();
  closeInMain(click.opening);
}

export function applyPreviewState(opening: number, state: PreviewState | null): void {
  if (isShown(opening)) {
    if (state) usePreview.setState({ state });
    else dropPreview();
  } else if (state) closeInMain(opening);
}

/** The calls about the file on screen. Nothing while the layer fades out. */
export function previewStep(by: 1 | -1): void {
  const { state, click } = usePreview.getState();
  if (state && click) void call('preview.step', { by, opening: click.opening }).catch(() => undefined);
}
export function previewRetry(): void {
  const { state, click } = usePreview.getState();
  if (state && click) void call('preview.retry', { opening: click.opening }).catch(() => undefined);
}

export function previewFileName(): string {
  const { state, click } = usePreview.getState();
  return state?.filename || click?.filename || '';
}

export async function previewSave(): Promise<void> {
  const { state, click } = usePreview.getState();
  if (!state?.canUse || !click) return;
  const name = previewFileName(); // (the preview may be closed while the dialog is open)
  try {
    if ((await call('preview.saveAs', { opening: click.opening })).saved) toast(`Saved ${name}.`);
  } catch (e) {
    const { code } = asAppError(e);
    if (code !== 'CANCELLED') toastError(code === 'DB_ERROR' ? 'Your disk is full. The file was not saved.' : 'Letterdock could not save this file.');
  }
}

export async function previewOpenWith(): Promise<void> {
  const { state, click } = usePreview.getState();
  if (!state?.canUse || !click || click.token) return;
  try {
    await call('preview.openWith', { opening: click.opening });
  } catch (e) {
    if (asAppError(e).code !== 'CANCELLED') toastError('This file could not be opened in another program.');
  }
}
