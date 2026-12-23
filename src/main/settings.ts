import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { MAIL_TEXT_SIZES, type AppSettings, type OAuthSettings, type OAuthSettingsUpdate, type QuickReply } from '../shared/ipc';
import { MAX_QUICK_REPLIES, MAX_RECENT_COMMANDS, QUICK_REPLY_NAME_MAX, QUICK_REPLY_TEXT_MAX } from '../shared/ipc';
import { AppException } from '../shared/errors';
import { BUILT_IN_MICROSOFT_CLIENT_ID } from './buildConfig';
import { isValidTenant } from './oauth/microsoft';

export const DEFAULT_SETTINGS: AppSettings = {
  notifications: { enabled: true, mutedAccountIds: [], showPreview: true, sound: true },
  markReadDelayMs: 1500,
  remoteImages: 'block',
  afterRemove: 'stay',
  offerCleanup: true,
  theme: 'system',
  mailTextSize: 14,
  useWindowsAccent: false,
  startMinimizedToTray: false,
  closeToTray: false,
  launchAtLogin: false,
  maxBodyCacheMB: 2048,
  prefetchDays: 30,
  imageCacheMaxMb: 500,
  imageCacheMaxAgeDays: 30,
  maxWorkConnectionsPerAccount: 2,
  verboseLogging: false,
  autoUpdateCheck: true,
  undoSendDelayMs: 5000,
  alwaysShowCcBcc: false,
  rememberComposeBounds: true,
  suggestFromAllAccounts: true,
  groupConversations: false,
  shortcutPreset: 'outlook',
  quickReplies: [],
  recentCommands: [],
  snoozeTimes: { morning: '08:00', evening: '18:00', weekendMorning: '09:00' },
  showTrackerNotice: true,
  notifyActions: true,
  notifySnoozeReturn: true,
  badgeTaskbar: true,
  badgeTray: true,
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Keeps only valid quick replies (max 50, name 1-40, text 1-2000, unique names and ids). */
export function sanitizeQuickReplies(v: unknown): QuickReply[] {
  if (!Array.isArray(v)) return [];
  const out: QuickReply[] = [];
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const q of v) {
    if (out.length >= MAX_QUICK_REPLIES) break;
    if (!q || typeof q !== 'object') continue;
    const r = q as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id || r.id.length > 100) continue;
    if (typeof r.name !== 'string' || typeof r.text !== 'string') continue;
    const name = r.name.trim();
    if (name.length < 1 || name.length > QUICK_REPLY_NAME_MAX) continue;
    if (r.text.length < 1 || r.text.length > QUICK_REPLY_TEXT_MAX) continue;
    const accountId = typeof r.accountId === 'string' && r.accountId ? r.accountId : null;
    if (names.has(name.toLowerCase()) || ids.has(r.id)) continue;
    names.add(name.toLowerCase());
    ids.add(r.id);
    out.push({ id: r.id, name, text: r.text, accountId });
  }
  return out;
}

interface StoredFile {
  app: Partial<AppSettings>;
  oauth: { microsoft: { clientIdOverride: string; tenant: string } };
}

const DEFAULT_OAUTH = { clientIdOverride: '', tenant: 'common' };

/** Merge stored values over defaults; ignores unknown or wrongly-typed keys. */
export function mergeSettings(stored: Partial<AppSettings> | undefined): AppSettings {
  const out: AppSettings = structuredClone(DEFAULT_SETTINGS);
  if (!stored || typeof stored !== 'object') return out;
  const o = out as unknown as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[]) {
    const v = (stored as Record<string, unknown>)[key];
    if (v === undefined) continue;
    const def = DEFAULT_SETTINGS[key];
    if (Array.isArray(def)) {
      if (Array.isArray(v)) o[key] = v; // elements are checked below
    } else if (def !== null && typeof def === 'object') {
      if (v && typeof v === 'object' && !Array.isArray(v)) o[key] = { ...def, ...v };
    } else if (typeof v === typeof def) {
      o[key] = v;
    }
  }
  if (![0, 7, 30, 90, -1].includes(out.prefetchDays)) out.prefetchDays = 30; // only the listed choices
  if (!MAIL_TEXT_SIZES.includes(out.mailTextSize)) out.mailTextSize = 14; // only the listed sizes
  if (out.afterRemove !== 'next') out.afterRemove = 'stay';
  if (out.shortcutPreset !== 'gmail') out.shortcutPreset = 'outlook'; // only the two known styles
  out.quickReplies = sanitizeQuickReplies(out.quickReplies);
  out.recentCommands = (Array.isArray(out.recentCommands) ? out.recentCommands : [])
    .filter((c): c is string => typeof c === 'string' && c.length > 0 && c.length <= 100)
    .slice(0, MAX_RECENT_COMMANDS);
  for (const k of ['morning', 'evening', 'weekendMorning'] as const) {
    if (typeof out.snoozeTimes[k] !== 'string' || !HHMM.test(out.snoozeTimes[k])) {
      out.snoozeTimes[k] = DEFAULT_SETTINGS.snoozeTimes[k];
    }
  }
  return out;
}

/** A virus scanner or a backup program can hold the file for a moment. */
function readPatiently(path: string): string {
  for (let i = 0; ; i++) {
    try {
      return readFileSync(path, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (i >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Non-secret settings in settings.json. */
export class SettingsStore {
  private file: StoredFile;
  /** Why settings.json could not be read at the start (the defaults are used then). For the log. */
  readonly loadError: string | null = null;

  /** An unreadable settings file must be put aside before a new one is written. */
  private setAside = false;

  constructor(private readonly path: string) {
    let raw: Partial<StoredFile> = {};
    try {
      const v = JSON.parse(readPatiently(path)) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SyntaxError('The file does not hold settings.');
      raw = v as Partial<StoredFile>;
    } catch (e) {
      // No file is the first run. Anything else is a problem worth a line in the log.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.loadError = String((e as Error)?.message ?? e);
        this.setAside = true;
        // Damaged content will not get better. A file that is only locked now may be fine at the next start.
        if (e instanceof SyntaxError) this.keepUnreadable();
      }
    }
    this.file = {
      app: mergeSettings(raw.app),
      oauth: { microsoft: { ...DEFAULT_OAUTH, ...(raw.oauth?.microsoft ?? {}) } },
    };
  }

  /**
   * Put a settings file that could not be read aside as settings.json.corrupt, so nothing the user typed
   * is lost (quick replies!). An older one is not overwritten.
   */
  private keepUnreadable(): void {
    let to = `${this.path}.corrupt`;
    if (existsSync(to)) to = `${this.path}.${new Date().toISOString().replace(/[^0-9]/g, '')}.corrupt`;
    try {
      renameSync(this.path, to);
      this.setAside = false;
    } catch {
      /* save() tries again before it writes a new file */
    }
  }

  /** Reads the Windows accent colour; set by the main process. */
  accent: () => string | undefined = () => undefined;

  get(): AppSettings {
    const out = structuredClone(this.file.app) as AppSettings;
    const accent = out.useWindowsAccent ? this.accent() : undefined;
    if (accent) out.windowsAccent = accent;
    return out;
  }

  set(patch: Partial<AppSettings>): AppSettings {
    this.file.app = mergeSettings({ ...this.file.app, ...patch });
    this.save();
    return this.get();
  }

  getOAuth(): OAuthSettings {
    const m = this.file.oauth.microsoft;
    const override = m.clientIdOverride.trim();
    return {
      microsoft: {
        clientIdOverride: override,
        builtInClientId: BUILT_IN_MICROSOFT_CLIENT_ID,
        effectiveClientId: override || BUILT_IN_MICROSOFT_CLIENT_ID,
        tenant: m.tenant.trim() || 'common',
      },
    };
  }

  setOAuth(update: OAuthSettingsUpdate): OAuthSettings {
    if (update.microsoft) {
      const clientIdOverride = update.microsoft.clientIdOverride.trim();
      const tenant = update.microsoft.tenant.trim() || 'common';
      if (clientIdOverride && !/^[A-Za-z0-9-]{3,64}$/.test(clientIdOverride)) {
        throw new AppException('INVALID_INPUT', 'The client ID should look like 00000000-0000-0000-0000-000000000000.');
      }
      if (!isValidTenant(tenant)) {
        throw new AppException('INVALID_INPUT', 'Use common, organizations, consumers, a tenant ID or a domain name.');
      }
      this.file.oauth.microsoft = { clientIdOverride, tenant };
      this.save();
    }
    return this.getOAuth();
  }

  private save(): void {
    if (this.setAside) this.keepUnreadable();
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2));
    renameSync(tmp, this.path);
  }
}
