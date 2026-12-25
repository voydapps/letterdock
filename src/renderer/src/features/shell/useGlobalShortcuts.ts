import { useEffect } from 'react';
import { CONV_MOVE_EVENT, LIST_MOVE_EVENT, isPlainKey, isTypingTarget, matchShortcut, startsSequence, worksWhileTyping, type ShortcutId } from '../../lib/shortcuts';
import { useApp, accountInbox, activePreset, canMarkRead } from '../../store/app';
import { openIdOf, targetIds, useList } from '../../store/list';
import { selectAllStep } from '../list/SelectAll';
import { useUi } from '../../store/ui';
import { applyToMessages, composeFrom, deleteMessages, deleteMessagesPermanently, newMessage, openCompose, pickEmlFiles, openInWindow, roleOf } from '../../lib/actions';
import { allMuted, allPinned, canMute, canSnoozeRole, openSnoozeMenu, setMuted, setPinned, snoozeAnchor } from '../../lib/light';
import { canPinHere } from '../../lib/pinRules';
import { undoLast } from '../../store/undo';
import { printOpenMessage } from '../../lib/print';
import { toast } from '../../store/toasts';
import { useMenu } from '../../components/ui';
import { syncAll } from './TitleBar';
import { isPreviewOpen } from '../../store/preview';
import { toggleSidebar } from '../sidebar/SidebarToggle';

/** Keys that act on messages only when focus is in the list or reading pane (or nowhere). */
const PLAIN_KEYS: ShortcutId[] = ['delete', 'deletePermanent', 'archive', 'flag', 'open', 'snooze', 'pin', 'mute'];
/** Gmail-style single keys that work wherever focus is, except in a text field. */
const ANYWHERE_KEYS: ShortcutId[] = ['compose', 'search', 'goInbox', 'undo'];
/** "g" then "i": how long the second key may take. */
const SEQUENCE_MS = 1500;

export function focusList(): void {
  const el =
    document.querySelector<HTMLElement>('#pane-list [role=listbox]') ?? document.querySelector<HTMLElement>('#pane-list');
  el?.focus();
}

function focusPane(dir: 1 | -1): void {
  // The status bar (DESIGN-SPEC 4.8) is the last stop. It is skipped when it is not on screen.
  const stops: { sel: string; get: () => HTMLElement | null }[] = [
    { sel: 'nav.sidebar', get: () => document.querySelector<HTMLElement>('nav.sidebar [data-nav]') },
    {
      sel: '#pane-list',
      get: () => document.querySelector<HTMLElement>('#pane-list [role=listbox]') ?? document.querySelector<HTMLElement>('#pane-list'),
    },
    {
      sel: '#pane-reading',
      get: () => document.querySelector<HTMLElement>('#pane-reading .rtool button') ?? document.querySelector<HTMLElement>('#pane-reading'),
    },
    // The quiet offer to clean up a sender (DESIGN-SPEC 0.8 C4).
    { sel: '.toast.offer', get: () => document.querySelector<HTMLElement>('.toast.offer') },
    { sel: '.statusbar', get: () => document.querySelector<HTMLElement>('.statusbar button:not([disabled])') },
  ];
  const current = stops.findIndex((p) => document.activeElement?.closest(p.sel));
  for (let step = 1; step <= stops.length; step++) {
    const i = current < 0 ? 0 : (current + dir * step + stops.length * step) % stops.length;
    const el = stops[i]!.get();
    if (el) {
      el.focus();
      // A pane that cannot take focus (an empty reading pane) is skipped.
      if (el.contains(document.activeElement)) return;
    }
    if (current < 0) break;
  }
}

export function useGlobalShortcuts(): void {
  useEffect(() => {
    // The key pressed just before, for "g then i" (Gmail style).
    let prev: { key: string; at: number } | null = null;
    // The held key started on ticked or several rows (or none): its repeats must not go on to other mail.
    let bulkPress = false;
    const onKey = (e: KeyboardEvent) => {
      // With a preview open main takes the keys (3.17.7); only the ones it gives back (PreviewHost) may act.
      if (e.defaultPrevented || e.isComposing || (isPreviewOpen() && e.isTrusted)) return;
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return; // a modifier alone is not a key press
      const preset = activePreset();
      const previousKey = prev && Date.now() - prev.at < SEQUENCE_MS ? prev.key : null;
      prev = null;
      const sc = matchShortcut(e, preset, previousKey);
      const typing = isTypingTarget(e.target);
      const blocked = !!document.querySelector('.modal, .light-pop') || !!useMenu.getState().menu;
      if (!sc) {
        if (!typing && !blocked && startsSequence(e, preset)) prev = { key: 'g', at: Date.now() };
        return;
      }
      const ui = useUi.getState();
      if (typing && !worksWhileTyping(sc, e)) return;
      if (document.querySelector('.modal, .light-pop') && sc.id !== 'back') {
        // A dialog is open: only Esc (handled by the dialog itself) matters.
        return;
      }
      if (useMenu.getState().menu) return;
      if (e.altKey && e.key === 'ArrowLeft' && !e.ctrlKey && !e.shiftKey) {
        const u = useUi.getState();
        if (u.page === 'mail' && (u.view.kind === 'sender' || u.view.kind === 'senders')) {
          e.preventDefault();
          u.setView(u.view.kind === 'sender' ? { kind: 'senders' } : u.sendersBack);
          return;
        }
      }
      const target = e.target as HTMLElement | null;
      const inMail = !target || target === document.body || !!target.closest('#pane-list, #pane-reading');
      if (PLAIN_KEYS.includes(sc.id) && !inMail) return;
      // Single character keys of the Gmail style act on messages only when focus is on the list or reading pane.
      if (isPlainKey(e) && !ANYWHERE_KEYS.includes(sc.id) && !inMail) return;
      if (sc.id === 'open' && !target?.closest('#pane-list')) return;
      // Enter on a button or check box of the list header or bar belongs to it.
      if (sc.id === 'open' && target?.closest('button, a, select, input')) return;
      if ((sc.id === 'archive' || sc.id === 'delete' || sc.id === 'flag') && target?.closest('#pane-reading button')) {
        // Enter/Space on a toolbar button is theirs; these keys are fine though.
      }

      const list = useList.getState();
      // A held key stops at the selection: after a bulk delete the focused row was never picked or opened.
      const focusIds = list.focusId !== null && !e.repeat ? [list.focusId] : [];
      // With focus in the reading pane and nothing ticked, the keys mean the mail that is read there.
      const reading = list.selectMode && !!target?.closest('#pane-reading');
      const targets = targetIds(reading ? { ...list, selectMode: false } : list);
      const ids = targets.length ? targets : focusIds;
      if (!e.repeat) bulkPress = list.boxMode || list.selectedIds.length !== 1;
      else if (bulkPress && (sc.id === 'delete' || sc.id === 'deletePermanent' || sc.id === 'archive')) {
        e.preventDefault();
        return;
      }
      const first = list.items.find((m) => m.id === ids[0]);
      // The outbox and Scheduled views have no message list on screen (Scheduled has its own keys): message keys must not touch rows that are hidden.
      const messageLevel = ui.page === 'mail' && ui.view.kind !== 'outbox' && ui.view.kind !== 'scheduled' && ui.view.kind !== 'senders';

      const cardAttr = target?.closest('.ccard[data-mid]')?.getAttribute('data-mid');
      // While rows are ticked, the keys act on them, also with focus inside the open conversation.
      const ticking = list.boxMode && list.selectedIds.length > 0;
      const cardId = !ticking && cardAttr && !target?.closest('.ccard.isdraft') ? Number(cardAttr) : null;

      const run = (fn: () => void) => {
        e.preventDefault();
        fn();
      };
      switch (sc.id) {
        case 'compose':
          return run(newMessage);
        case 'addAccount':
          return run(() => ui.set({ addAccount: {} }));
        case 'search':
          return run(() => ui.set({ searchFocusTick: ui.searchFocusTick + 1 }));
        case 'commandBox':
          return run(() => ui.set({ commandBoxOpen: true }));
        case 'openEml':
          return run(pickEmlFiles);
        case 'settings':
          return run(() => {
            ui.openSettings();
            ui.set({ focusSettings: true });
          });
        case 'toggleSidebar':
          return run(toggleSidebar);
        case 'nextPane':
          return run(() => focusPane(1));
        case 'prevPane':
          return run(() => focusPane(-1));
        case 'syncAll':
          return run(syncAll);
        case 'goAll':
          return run(() => ui.setView({ kind: 'all' }));
        case 'goAccount': {
          const n = Number(e.key) - 2;
          const a = useApp.getState().accounts[n];
          if (!a) return;
          const inbox = accountInbox(useApp.getState().folders, a.id);
          return run(() => ui.setView(inbox ? { kind: 'folder', folderId: inbox.id } : { kind: 'account', accountId: a.id }));
        }
        case 'goInbox': {
          const folders = useApp.getState().folders;
          let accountId: string | undefined;
          if (ui.view.kind === 'account') accountId = ui.view.accountId;
          else if (ui.view.kind === 'folder') {
            const fid = ui.view.folderId;
            accountId = folders.find((f) => f.id === fid)?.accountId;
          }
          const inbox = accountId ? accountInbox(folders, accountId) : undefined;
          return run(() => ui.setView(inbox ? { kind: 'folder', folderId: inbox.id } : { kind: 'all' }));
        }
        case 'undo':
          // Also where there is no message list, like the Senders page and its History. Not in Settings.
          if (ui.page !== 'mail') return;
          return run(() => void undoLast());
        case 'cheatsheet':
          return run(() => ui.set({ cheatsheetOpen: true }));
        case 'back': {
          if (ui.cheatsheetOpen) return run(() => ui.set({ cheatsheetOpen: false }));
          if (ui.drawerOpen) return run(() => ui.set({ drawerOpen: false }));
          // Nothing behind a dialog moves: the dialog closes itself.
          if (document.querySelector('.modal')) return;
          if (typing) return; // the field handles its own Esc
          if (ui.view.kind === 'search') return run(() => ui.exitSearch());
          if (ui.page === 'settings') return run(() => ui.closeSettings());
          if (ui.mode === 'narrow' && ui.readerOpen) return run(() => ui.set({ readerOpen: false }));
          if (list.selectMode) return run(() => list.setSelectMode(false));
          if (list.boxMode) return run(() => list.clearSelection());
          // Back from the Senders page, or from one sender's mail to the page.
          if (ui.view.kind === 'sender') return run(() => ui.setView({ kind: 'senders' }));
          if (ui.view.kind === 'senders') return run(() => ui.setView(ui.sendersBack));
          return;
        }
        default:
          break;
      }
      if (!messageLevel) return;
      switch (sc.id) {
        // In a conversation the keys act on the card that has focus, else on the newest message that is not yours (3.10.4).
        case 'reply':
          return run(() => (cardId !== null ? openCompose({ mode: 'reply', sourceMessageId: cardId }) : composeFrom('reply', ids[0])));
        case 'replyAll':
          return run(() => (cardId !== null ? openCompose({ mode: 'replyAll', sourceMessageId: cardId }) : composeFrom('replyAll', ids[0])));
        case 'forward':
          return run(() => (cardId !== null ? openCompose({ mode: 'forward', sourceMessageId: cardId }) : composeFrom('forward', ids[0])));
        case 'move':
          return run(() => {
            if (ids.length > 0) ui.set({ moveDialog: ids });
          });
        case 'open':
          return run(() => {
            const row = list.items.find((m) => m.id === list.focusId);
            // A focused row that is not on screen in the reading pane opens there first.
            if (row && !list.boxMode && list.selectedIds.length < 2 && openIdOf(list) !== row.id && !row.draft && roleOf(row) !== 'drafts') {
              list.selectOnly(row.id);
              ui.set({ readerOpen: true });
            } else if (ids.length === 1 && first) openInWindow(first);
          });
        case 'print':
          return run(() => {
            if (ids.length !== 1 || !first) toast('Select one message to print it.');
            else if (list.boxMode && first.id !== list.heldId) toast('Open the message to print it.');
            else printOpenMessage(first.id);
          });
        case 'delete':
          return run(() => deleteMessages(ids));
        // Shift+Delete: delete for good from any folder, after a confirmation. No Undo.
        case 'deletePermanent':
          return run(() => deleteMessagesPermanently(ids));
        case 'archive':
          return run(() => void applyToMessages(ids, { type: 'archive' }));
        case 'markRead':
          if (!canMarkRead(useList.getState().items, ids)) return;
          return run(() => void applyToMessages(ids, { type: 'markRead', read: true }));
        case 'markUnread':
          if (!canMarkRead(useList.getState().items, ids)) return;
          return run(() => void applyToMessages(ids, { type: 'markRead', read: false }));
        case 'flag':
          return run(() => void applyToMessages(ids, { type: 'flag', flagged: !(first?.flagged ?? false) }));
        // Snooze, Pin and Mute (DESIGN-SPEC 3.13): same rules as the menus. Nothing happens where the command is not offered.
        case 'snooze':
          return run(() => {
            const rows = list.items.filter((m) => ids.includes(m.id));
            if (rows.length === 0) return;
            if (ui.view.kind !== 'snoozed' && !rows.every((m) => canSnoozeRole(roleOf(m)))) return;
            const a = snoozeAnchor();
            openSnoozeMenu(ids, a.x, a.y, ui.view.kind === 'snoozed');
          });
        case 'pin':
          return run(() => {
            if (ids.length > 0 && canPinHere(ui.view, ui.unreadOnly)) void setPinned(ids, !allPinned(ids));
          });
        case 'mute':
          return run(() => {
            const rows = list.items.filter((m) => ids.includes(m.id));
            if (rows.length === 0 || !rows.every((m) => canMute(m))) return;
            void setMuted(ids, !allMuted(ids));
          });
        case 'selectAll':
          return run(selectAllStep);
        // Gmail style: j and k move through the list, x checks the row, n and p move between the cards of a conversation.
        case 'listNext':
        case 'listPrev':
          return run(() => window.dispatchEvent(new CustomEvent(LIST_MOVE_EVENT, { detail: sc.id === 'listNext' ? 1 : -1 })));
        case 'convNext':
        case 'convPrev':
          return run(() => window.dispatchEvent(new CustomEvent(CONV_MOVE_EVENT, { detail: sc.id === 'convNext' ? 1 : -1 })));
        case 'selectRow':
          return run(() => {
            const id = list.focusId ?? list.selectedIds[list.selectedIds.length - 1] ?? null;
            if (id === null) return;
            // The first press turns on the check boxes and keeps a row that is already selected checked.
            if (list.selectMode) list.tick(id);
            else {
              const alreadyTicked = list.selectedIds.includes(id) && (list.boxMode || list.selectedIds.length > 1);
              if (!alreadyTicked) list.tick(id);
              list.setSelectMode(true);
            }
          });
        case 'toList':
          return run(() => {
            if (ui.mode === 'narrow' && ui.readerOpen) ui.set({ readerOpen: false });
            else focusList();
          });
        default:
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
