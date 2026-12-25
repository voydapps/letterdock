// The place of the attachment preview in a window (DESIGN-SPEC 3.17.1): what is under it (inert while it is open) and
// the layer itself, which is loaded on the first use. Here too: what main says, and the rule that the preview closes
// before anything of the app shows over it.
import { Suspense, lazy, useEffect, type ReactNode } from 'react';
import { useMenu } from '../../components/ui';
import { applyPreviewState, closePreview, noPreviewYet, previewSave, usePreview } from '../../store/preview';
import { useUi } from '../../store/ui';
import { toast } from '../../store/toasts';

const PreviewLayer = lazy(() => import('./PreviewLayer'));

/** A key that main took while the preview was open: now the app does with it what it always does. */
function replayKey(combo: string): void {
  const parts = combo.split('+');
  const key = parts.pop()!;
  document.body.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: key.length === 1 ? key.toLowerCase() : key,
      ctrlKey: parts.includes('Ctrl'),
      shiftKey: parts.includes('Shift'),
      bubbles: true,
      cancelable: true,
    }),
  );
}

function onKey(combo: string): void {
  if (combo === 'Ctrl+S') void previewSave();
  else if (combo === 'Ctrl+P') toast(usePreview.getState().click?.token ? 'To print, save the file first.' : 'To print, open it in another program.');
  else replayKey(combo); // (Ctrl+N and F9 keep the preview; main has closed it for all others)
}

function usePreviewEvents(): void {
  useEffect(() => {
    noPreviewYet();
    const off = window.api.on((e) => {
      if (e.type === 'preview:state') applyPreviewState(e.opening, e.state);
      else if (e.type === 'preview:key') onKey(e.combo);
      else if (e.type === 'preview:linkRefused') toast('Letterdock does not open this kind of link.');
      else if (e.type === 'preview:focusBar') {
        const all = document.querySelectorAll<HTMLElement>('.pv-layer button:not(:disabled)');
        // (The key was pressed in the view: without this the ring would not show after a click in the app.)
        all[e.at === 'start' ? 0 : all.length - 1]?.focus({ focusVisible: true } as FocusOptions);
      }
    });
    return () => {
      off();
      closePreview(); // (this page fell over: without it the bar goes and the view stays)
    };
  }, []);
}

/**
 * One press is one step. The focus is on Close when a preview opens and on the chip when it closes, so a held Enter
 * would open and close it again and again. (`held`: it began here, and its repeats count nowhere until it is let go.)
 */
function useOnePress(): void {
  useEffect(() => {
    let held: string | null = null;
    const onKey = (e: KeyboardEvent) => {
      const here = e.target instanceof Element && !!e.target.closest('.pv-layer, [data-att]');
      if (!e.repeat) held = here ? e.key : null;
      else if ((e.key === 'Enter' || e.key === ' ') && (here || held === e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

/** What is drawn over the content area: dialogs, sheets, popovers, menus of the app. */
const OVER = '.modal, .light-pop, [role="dialog"]';

/** The preview closes first, then that thing shows. One rule, no exceptions (3.17.4). */
function useCloseFirst(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    // The things of the app that have a state of their own: closed before they are drawn.
    const offUi = useUi.subscribe((s, p) => {
      const opened = (
        [
          'commandBoxOpen', 'syncPopover', 'cheatsheetOpen', 'addAccount', 'folderDialog', 'removeAccountId',
          'moveDialog', 'confirmPermanent', 'emptyFolderId', 'ruleEditor', 'runRules', 'snooze', 'unsubscribe',
        ] as const
      ).some((k) => s[k] !== p[k] && !!s[k]);
      if (opened || s.page !== p.page || s.view !== p.view || s.searchFocusTick !== p.searchFocusTick) closePreview();
    });
    const offMenu = useMenu.subscribe((s) => s.menu && closePreview());
    // The search box and its list, by mouse. (The press too: while the file has the focus, this page may not have it
    // yet when the box takes it, and then nothing says so.)
    const onFocus = (e: Event) => {
      if (e.target instanceof Element && e.target.closest('.titlebar .search, .search-narrow-btn')) closePreview();
    };
    // The "drop to open" cover of a .eml file.
    const onDrag = (e: DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) closePreview();
    };
    // And everything else that is a dialog, wherever it keeps its state.
    const watch = new MutationObserver((all) => {
      const over = all.some((m) => [...m.addedNodes].some((n) => n instanceof Element && (n.matches(OVER) || !!n.querySelector(OVER))));
      if (over) closePreview();
    });
    watch.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusin', onFocus);
    document.addEventListener('pointerdown', onFocus, true);
    window.addEventListener('dragenter', onDrag, true);
    return () => {
      offUi();
      offMenu();
      watch.disconnect();
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('pointerdown', onFocus, true);
      window.removeEventListener('dragenter', onDrag, true);
    };
  }, [open]);
}

export function PreviewHost({ children }: { children: ReactNode }) {
  usePreviewEvents();
  useOnePress();
  const open = usePreview((s) => s.state !== null);
  const layer = usePreview((s) => s.state !== null || s.leaving !== null);
  useCloseFirst(open);
  useEffect(() => {
    if (!open) return;
    document.documentElement.dataset['preview'] = '';
    return () => {
      delete document.documentElement.dataset['preview'];
    };
  }, [open]);
  return (
    <div className="pv-host" data-pv-host="">
      <div className="pv-under" inert={open}>
        {children}
      </div>
      {layer ? (
        <Suspense fallback={null}>
          <PreviewLayer />
        </Suspense>
      ) : null}
    </div>
  );
}
