import { useCallback, useEffect, useMemo } from 'react';
import { create } from 'zustand';
import type { Account, AccountId } from '../../../shared/ipc';
import { useApp } from '../store/app';
import { useUi, type LayoutMode } from '../store/ui';
import { useList } from '../store/list';
import { resolveAccountColor } from './colors';
import { call } from './api';
import { handleOutboxEvent, useOutbox } from '../store/outbox';
import { toast, toastError, useToasts } from '../store/toasts';
import { handleNoticeEvent } from '../store/notices';
import { useUpdates } from '../store/updates';
import { useConvSignal } from '../store/conversations';
import { undoChanged, useUndo } from '../store/undo';
import { useBulk } from './bulk';
import { showOffer, useCleanup, withdrawOffer } from '../store/cleanup';
import { handleScheduledEvent, useScheduled } from '../store/scheduled';
import { useSnooze } from '../store/snooze';
import { handleRulesEvent, useRules } from '../store/rules';
import { ACCENT_VARS, accentVars } from './accent';
import { backOnlineText, foundMailText, notBackText, reportDroppedChanges, reportFolderConflict, reportQueueFailure, tellCutOff } from './queueFailures';

// ---------- theme ----------
export const useThemeState = create<{ dark: boolean }>(() => ({ dark: false }));

/** Applies data-theme from the Theme setting, following the system when set to "system". */
export function useThemeEffect(): void {
  const theme = useApp((s) => s.settings?.theme ?? 'system');
  const accent = useApp((s) => (s.settings?.useWindowsAccent ? s.settings.windowsAccent : undefined));
  const dark = useThemeState((s) => s.dark);
  useEffect(() => {
    const root = document.documentElement;
    // High contrast keeps the colours of Windows' own theme.
    const forced = window.matchMedia('(forced-colors: active)');
    const apply = () => {
      const vars = accent && !forced.matches ? accentVars(accent, dark) : null;
      for (const name of ACCENT_VARS) {
        if (vars) root.style.setProperty(name, vars[name]);
        else root.style.removeProperty(name);
      }
    };
    apply();
    forced.addEventListener('change', apply);
    return () => forced.removeEventListener('change', apply);
  }, [accent, dark]);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && mq.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      useThemeState.setState({ dark });
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme]);
}

/** Color to draw for an account (palette-aware, light/dark). */
export function useAccountColor(): (id: AccountId) => string {
  const accounts = useApp((s) => s.accounts);
  const dark = useThemeState((s) => s.dark);
  return useCallback(
    (id: AccountId) => {
      const i = accounts.findIndex((a) => a.id === id);
      return resolveAccountColor(i >= 0 ? (accounts[i]!.color ?? null) : null, dark, Math.max(i, 0));
    },
    [accounts, dark],
  );
}

export function useAccountMap(): Map<AccountId, Account> {
  const accounts = useApp((s) => s.accounts);
  return useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
}

// ---------- layout mode ----------
export function modeForWidth(w: number): LayoutMode {
  if (w >= 1100) return 'wide';
  if (w >= 800) return 'medium';
  return 'narrow';
}

export function useLayoutModeEffect(): void {
  useEffect(() => {
    const apply = () => {
      const mode = modeForWidth(window.innerWidth);
      const s = useUi.getState();
      if (s.mode !== mode) useUi.setState({ mode, drawerOpen: false });
    };
    apply();
    window.addEventListener('resize', apply);
    return () => window.removeEventListener('resize', apply);
  }, []);
}

// ---------- events from the engine ----------
export function useAppEvents(): void {
  useEffect(() => {
    void useApp.getState().loadAll();
    void useOutbox.getState().refetch();
    void useScheduled.getState().refetch();
    void useSnooze.getState().refetch();
    void useRules.getState().refetchRules();
    void tellCutOff();
    // "12 cleaned today" in the status bar. After the start, so it delays nothing.
    const todayTimer = setTimeout(() => {
      call('cleanupLog.list', { limit: 1 })
        .then((r) => useCleanup.setState({ today: r.today }))
        .catch(() => undefined);
    }, 3000);
    call('updates.status')
      .then((s) => useUpdates.getState().setStatus(s))
      .catch(() => undefined);
    const off = window.api.on((e) => {
      useApp.getState().handleEvent(e);
      handleOutboxEvent(e);
      handleScheduledEvent(e);
      handleRulesEvent(e);
      if (e.type === 'update:status') {
        useUpdates.getState().setStatus(e.status);
      } else if (e.type === 'action:failed') {
        // The server refused a change for good and the engine undid it. Tell the user (grouped).
        reportQueueFailure(e);
        scheduleRefresh();
      } else if (e.type === 'pending:dropped') {
        reportDroppedChanges(e);
      } else if (e.type === 'mail:found') {
        toast(foundMailText(e.count), { duration: 8000 });
      } else if (e.type === 'undo:changed') {
        if (e.notBack > 0) toast(notBackText(e.notBack), { duration: 8000 });
        void undoChanged(e, true);
      } else if (e.type === 'folder:conflict') {
        // A folder change from the offline queue met a difference on the server.
        reportFolderConflict(e);
      } else if (e.type === 'cleanup:offer') {
        if (useApp.getState().settings?.offerCleanup !== false) {
          showOffer({ address: e.address, name: e.name, count: e.count, accountId: e.accountId });
        }
      } else if (e.type === 'cleanup:offerWithdrawn') {
        withdrawOffer(e.address);
      } else if (e.type === 'cleanup:logChanged') {
        useCleanup.setState({ today: e.today });
      } else if (e.type === 'job:progress') {
        useBulk.getState().event(e);
      } else if (e.type === 'ui:undoAvailable') {
        // A message window archived, deleted or moved a message and closed: its Undo lives here now.
        useUndo.getState().push({ tokens: [e.undoToken], count: Math.max(1, e.count), kind: e.kind ?? 'move' });
      } else if (e.type === 'ui:openSettings') {
        useUi.getState().openSettings(e.section, null, e.anchor);
      } else if (e.type === 'ui:compose') {
        call('compose.openWindow', { mode: 'new', mailto: e.mailto }).catch((err) =>
          toastError((err as { message?: string }).message ?? 'Could not open the message.'),
        );
      } else if (e.type === 'app:closing') {
        showClosing(e.sending, e.finishing === true);
      } else if (e.type === 'ui:notice' || e.type === 'ui:noticeGone') {
        handleNoticeEvent(e);
      } else if (e.type === 'ui:emlNotice') {
        // A .eml file opened from outside (Open with, double-click) could not be opened, or only the first 5 were.
        if (e.tone === 'error') toastError(e.message);
        else toast(e.message);
      } else if (e.type === 'conversations:changed') {
        // The open conversation and the list reload. About 2000 ids mean "everything".
        useConvSignal.getState().bump(e.threadIds);
        if (useList.getState().grouped) scheduleRefresh(400);
      } else if (e.type === 'messages:changed') {
        useConvSignal.getState().bump();
        const list = useList.getState();
        const scope = list.scope;
        if (list.search) {
          scheduleRefresh();
          return;
        }
        if (!scope) return;
        let relevant = true;
        if (e.folderIds.length > 0) {
          const folders = useApp.getState().folders;
          const touched = folders.filter((f) => e.folderIds.includes(f.id));
          if (scope.kind === 'folder') relevant = e.folderIds.includes(scope.folderId);
          else if (scope.kind === 'accountInbox')
            relevant = touched.some((f) => f.accountId === scope.accountId && f.role === 'inbox');
          else if (scope.kind === 'unifiedFlagged') relevant = true;
          else relevant = touched.some((f) => f.role === 'inbox');
        }
        if (relevant) scheduleRefresh();
      } else if (e.type === 'snooze:changed' || e.type === 'snooze:returned') {
        // Snoozed mail was set, cleared or woke up: counts, the Snoozed view and the list change.
        void useSnooze.getState().refetch();
        useConvSignal.getState().bump();
        scheduleRefresh();
      } else if (e.type === 'notify:actionDone') {
        // A button on a notification did its work in the background (DESIGN-SPEC 3.13.3).
        if (e.action === 'archive' || e.action === 'delete') {
          if (e.undoToken) useUndo.getState().push({ tokens: [e.undoToken], count: 1, kind: e.action });
          else toast(e.action === 'delete' ? 'Moved to Trash' : 'Moved to Archive');
        } else toast('Marked as read');
        scheduleRefresh();
      } else if (e.type === 'engine:restarted') {
        void tellCutOff();
        void useSnooze.getState().refetch();
        void useScheduled.getState().refetch();
        void useRules.getState().refetchRules();
        scheduleRefresh();
      } else if (e.type === 'ui:openMessage') {
        const ui = useUi.getState();
        if (ui.view.kind === 'search' || ui.view.kind === 'outbox' || ui.view.kind === 'scheduled' || ui.view.kind === 'snoozed') ui.exitSearchOrOutbox();
        useUi.setState({ pendingOpenMessageId: e.messageId, page: 'mail' });
      }
    });
    const online = () => {
      const wasOffline = !useApp.getState().online;
      useApp.setState({ online: true });
      if (wasOffline) toast(backOnlineText(), { duration: 4000 });
      void window.api.invoke('system.networkChanged', { online: true }).catch(() => undefined);
    };
    const offline = () => {
      useApp.setState({ online: false });
      void window.api.invoke('system.networkChanged', { online: false }).catch(() => undefined);
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    return () => {
      clearTimeout(todayTimer);
      off();
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    };
  }, []);
}

/** Quitting while mail still leaves: say why the window is still here. */
let closingToast: string | null = null;
export function showClosing(sending: number, finishing: boolean): void {
  if (closingToast !== null) {
    const { items, dismiss } = useToasts.getState();
    for (const t of items) if (t.message === closingToast) dismiss(t.id);
    closingToast = null;
  }
  if (sending === 0 && !finishing) return;
  closingToast = finishing
    ? 'Letterdock is closing...'
    : `Sending ${sending === 1 ? 'your message' : `${sending} messages`}. Letterdock closes right after that.`;
  toast(closingToast, { duration: 0 });
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleRefresh(ms = 150): void {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void useList.getState().refresh();
  }, ms);
}
