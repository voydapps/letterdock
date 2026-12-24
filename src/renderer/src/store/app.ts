import { create } from 'zustand';
import type {
  Account,
  AccountId,
  AccountStatus,
  AppError,
  AppEvent,
  AppSettings,
  Folder,
  FolderCounts,
  FolderId,
  OAuthSettings,
} from '../../../shared/ipc';
import { asAppError, call } from '../lib/api';
import type { ShortcutPreset } from '../lib/shortcuts';

export interface SyncProgress {
  folderId: number | null;
  phase: 'folders' | 'initial' | 'incremental' | 'older' | 'idle';
  done: number;
  total: number | null;
}

/** The shortcut style the user picked (Outlook until settings are loaded). */
export function activePreset(): ShortcutPreset {
  return useApp.getState().settings?.shortcutPreset === 'gmail' ? 'gmail' : 'outlook';
}

interface AppState {
  loaded: boolean;
  loadError: AppError | null;
  accounts: Account[];
  statuses: Record<AccountId, AccountStatus>;
  folders: Folder[];
  counts: FolderCounts | null;
  settings: AppSettings | null;
  oauth: OAuthSettings | null;
  progress: Record<AccountId, SyncProgress>;
  authRequired: Record<AccountId, 'password' | 'oauth'>;
  online: boolean;
  /** Bumped when everything must be refetched (engine restarted). */
  epoch: number;

  loadAll: () => Promise<void>;
  refetchAccounts: () => Promise<void>;
  refetchFolders: (accountId?: AccountId) => Promise<void>;
  refetchCounts: () => Promise<void>;
  refetchStatuses: () => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  setOAuth: (o: OAuthSettings) => void;
  handleEvent: (e: AppEvent) => void;
}

function byId(list: AccountStatus[]): Record<AccountId, AccountStatus> {
  const out: Record<AccountId, AccountStatus> = {};
  for (const s of list) out[s.accountId] = s;
  return out;
}

export const useApp = create<AppState>((set, get) => ({
  loaded: false,
  loadError: null,
  accounts: [],
  statuses: {},
  folders: [],
  counts: null,
  settings: null,
  oauth: null,
  progress: {},
  authRequired: {},
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  epoch: 0,

  async loadAll() {
    try {
      const [accounts, statuses, folders, counts, settings, oauth] = await Promise.all([
        call('accounts.list'),
        call('accounts.statuses'),
        call('folders.list', {}),
        call('folders.counts'),
        call('settings.get'),
        call('oauth.getSettings'),
      ]);
      set((s) => ({
        loaded: true,
        loadError: null,
        accounts,
        statuses: byId(statuses),
        folders,
        counts,
        settings,
        oauth,
        epoch: s.epoch + 1,
      }));
    } catch (e) {
      set({ loaded: true, loadError: asAppError(e) });
    }
  },

  async refetchAccounts() {
    try {
      const [accounts, statuses] = await Promise.all([
        call('accounts.list'),
        call('accounts.statuses'),
      ]);
      set({ accounts, statuses: byId(statuses) });
      await Promise.all([get().refetchFolders(), get().refetchCounts()]);
    } catch {
      /* the next event retries */
    }
  },

  async refetchFolders(accountId) {
    try {
      const folders = await call('folders.list', accountId ? { accountId } : {});
      if (!accountId) set({ folders });
      else set((s) => ({ folders: [...s.folders.filter((f) => f.accountId !== accountId), ...folders] }));
    } catch {
      /* ignore */
    }
  },

  async refetchCounts() {
    try {
      set({ counts: await call('folders.counts') });
    } catch {
      /* ignore */
    }
  },

  async refetchStatuses() {
    try {
      const fresh = byId(await call('accounts.statuses'));
      set((s) => {
        const isAuth = (st?: AccountStatus) => st?.state === 'auth_failed' || st?.state === 'needs_reauth';
        const rest = { ...s.authRequired };
        for (const id of Object.keys(rest)) if (isAuth(s.statuses[id]) && !isAuth(fresh[id])) delete rest[id];
        return { statuses: fresh, authRequired: rest };
      });
    } catch {
      /* ignore */
    }
  },

  async updateSettings(patch) {
    const prev = get().settings;
    if (prev) set({ settings: { ...prev, ...patch } });
    // (A group or a list goes as a whole. Right after the start this window may not have the real ones yet.)
    const whole = (Object.keys(patch) as (keyof AppSettings)[]).filter((k) => typeof patch[k] === 'object');
    const shown = prev && whole.length > 0 ? { shown: Object.fromEntries(whole.map((k) => [k, prev[k]])) } : {};
    try {
      set({ settings: await call('settings.set', { ...patch, ...shown }) });
    } catch (e) {
      if (prev) set({ settings: prev });
      throw e;
    }
  },

  setOAuth: (oauth) => set({ oauth }),

  handleEvent(e) {
    switch (e.type) {
      case 'account:status':
        set((s) => {
          const was = s.statuses[e.status.accountId]?.state;
          const wasAuth = was === 'auth_failed' || was === 'needs_reauth';
          const authNow = e.status.state === 'auth_failed' || e.status.state === 'needs_reauth';
          const next = { statuses: { ...s.statuses, [e.status.accountId]: e.status } };
          // The engine owns the state again as soon as it leaves "sign in again": connecting, syncing,
          // retrying or offline all end the sign-in message, not only "online". A sign-in problem
          // reported while the connection is fine (sending) stays until the account is online again.
          if ((wasAuth && !authNow) || e.status.state === 'online') {
            if (!s.authRequired[e.status.accountId]) return next;
            const rest = { ...s.authRequired };
            delete rest[e.status.accountId];
            return { ...next, authRequired: rest };
          }
          return next;
        });
        break;
      case 'account:authRequired':
        set((s) => ({ authRequired: { ...s.authRequired, [e.accountId]: e.reason } }));
        break;
      case 'accounts:changed':
        void get().refetchAccounts();
        break;
      case 'folders:changed':
        void get().refetchFolders(e.accountId);
        break;
      case 'counts:changed':
        set({ counts: { unifiedInboxUnread: e.unifiedInboxUnread, perFolder: e.perFolder } });
        break;
      case 'sync:progress':
        set((s) => ({
          progress: {
            ...s.progress,
            [e.accountId]: {
              folderId: e.folderId,
              phase: e.phase,
              done: e.done,
              total: e.total,
            },
          },
        }));
        break;
      case 'pending:count':
        // Changes waiting to sync (offline queue). The count also arrives with account:status.
        set((s) => {
          const cur = s.statuses[e.accountId];
          return cur ? { statuses: { ...s.statuses, [e.accountId]: { ...cur, pendingCount: e.count } } } : s;
        });
        break;
      case 'engine:restarted':
        void get().loadAll();
        break;
      case 'settings:changed':
        // Settings were changed in another window (theme and so on).
        set({ settings: e.settings, oauth: e.oauth });
        break;
      default:
        break;
    }
  },
}));

// ---------- selectors / helpers ----------
export function unreadOfFolder(counts: FolderCounts | null, f: Folder): number {
  if (f.role === 'sent' || f.role === 'drafts') return 0;
  const c = counts?.perFolder.find((p) => p.folderId === f.id);
  return c ? c.unread : f.unreadCount;
}

/** Number of messages in a folder (live number from the counts event, folder list as fallback). */
export function totalOfFolder(counts: FolderCounts | null, f: Folder): number {
  const c = counts?.perFolder.find((p) => p.folderId === f.id);
  return c ? c.total : f.totalCount;
}

/**
 * Sent and Drafts never look unread: what is there is your own. (A mail to yourself can carry the unread flag of its
 * Inbox copy, on Gmail it is the same mail.) Display only: no flag changes, and opening it marks it as read as before.
 */
export function neverUnread(folderId: FolderId): boolean {
  const role = useApp.getState().folders.find((f) => f.id === folderId)?.role;
  return role === 'sent' || role === 'drafts';
}

/** False when every one of these rows is in Sent or Drafts: "Mark as read / unread" has nothing to show there. */
export function canMarkRead(rows: readonly { id: number; folderId: FolderId }[], ids: readonly number[]): boolean {
  const set = new Set(ids);
  const picked = rows.filter((r) => set.has(r.id));
  return picked.length === 0 || !picked.every((r) => neverUnread(r.folderId));
}

export function accountInbox(folders: Folder[], accountId: AccountId): Folder | undefined {
  return folders.find((f) => f.accountId === accountId && f.role === 'inbox');
}
