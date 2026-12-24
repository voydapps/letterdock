import { isDeepStrictEqual } from 'node:util';
import { MAIL_TEXT_SIZES, type AppSettings, type OAuthSettings, type OAuthSettingsUpdate, type QuickReply } from '../shared/ipc';
import { MAX_QUICK_REPLIES, MAX_RECENT_COMMANDS, QUICK_REPLY_NAME_MAX, QUICK_REPLY_TEXT_MAX } from '../shared/ipc';
import { AppException } from '../shared/errors';
import { BUILT_IN_MICROSOFT_CLIENT_ID } from './buildConfig';
import { isValidTenant } from './oauth/microsoft';
import { isMissing, isUnreadable, putAside, readAtOnce, readPatiently, replaceFile } from './safeFile';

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

/**
 * A change by a window that showed something else than what is stored (`shown`). A group or a list comes whole: only
 * what the window changed in it counts.
 */
function onTopOf(real: Partial<AppSettings>, patch: Partial<AppSettings>, shown: Partial<AppSettings>): Partial<AppSettings> {
  type Bag = Record<string, unknown>;
  const has = (list: unknown[], v: unknown) => list.some((x) => isDeepStrictEqual(x, v));
  const merge = (key: string, now: unknown, was: unknown, v: unknown): unknown => {
    if (was === undefined || isDeepStrictEqual(was, now)) return v;
    if (Array.isArray(v) && Array.isArray(now) && Array.isArray(was)) {
      const kept = now.filter((x) => has(v, x) || !has(was, x));
      // (The newest command is the first one.)
      if (key === 'recentCommands') return [...v, ...kept.filter((x) => !has(v, x))];
      return [...kept, ...v.filter((x) => !has(was, x) && !has(kept, x))];
    }
    return isDeepStrictEqual(was, v) ? now : v;
  };
  const out: Bag = { ...patch };
  for (const [key, v] of Object.entries(patch)) {
    const now = (real as Bag)[key];
    const was = (shown as Bag)[key];
    if (Array.isArray(v)) out[key] = merge(key, now, was, v);
    else if (v !== null && typeof v === 'object' && was !== undefined) {
      out[key] = Object.fromEntries(Object.entries(v).map(([k, w]) => [k, merge(k, (now as Bag)[k], (was as Bag)[k], w)]));
    }
  }
  return out;
}

/** Look again this often for a settings file that could not be read. */
const RETRY_MS = 1000;
const NO_LIMIT = 1e9;

/** Non-secret settings in settings.json. */
export class SettingsStore {
  private file: StoredFile = { app: mergeSettings(undefined), oauth: { microsoft: { ...DEFAULT_OAUTH } } };
  /** Why settings.json could not be read at the start (the defaults are used then). For the log. */
  readonly loadError: string | null = null;
  /** The file was damaged, so the defaults are used from now on. (A file that only cannot be read right now is read again.) */
  wasReset = false;
  /** It could not be read at the start: parts of the app may have begun with defaults. */
  readonly wasLate: boolean = false;

  /** The file is there but was not read: read it before a new one is written. */
  private unread = true;
  /** It could not be read, and may be fine: the user's settings are not known yet. */
  private waiting = false;
  private triedAt = -Infinity;
  private onRead: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly path: string) {
    try {
      this.read();
    } catch (e) {
      // (The error of JSON.parse quotes the file.)
      this.loadError = e instanceof SyntaxError ? 'The file is damaged: no JSON with settings in it.' : String((e as Error)?.message ?? e);
      this.waiting = isUnreadable(e);
      this.wasLate = this.waiting;
      this.wasReset = !this.waiting;
      // Damaged content will not get better, and it may hold what the user typed (quick replies!): keep it.
      if (e instanceof SyntaxError) {
        try {
          this.startNew();
        } catch {
          /* the next change tries again */
        }
      }
    }
  }

  /** False: the file could not be read yet, and these are the defaults, not what the user chose. */
  get known(): boolean {
    return !this.waiting;
  }

  /** Run this when the file was read (or found to be damaged): now, or as soon as that is possible. */
  whenRead(run: () => void): void {
    if (this.known) return run();
    this.onRead.push(run);
    this.timer ??= setInterval(() => this.tryAgain(), RETRY_MS);
    this.timer.unref?.();
  }

  /** One quick look, at most once a second: `get` is called very often. */
  private tryAgain(read = readAtOnce): void {
    if (!this.waiting || performance.now() - this.triedAt < RETRY_MS * 0.9) return;
    this.triedAt = performance.now();
    try {
      this.read(read);
    } catch (e) {
      if (isUnreadable(e)) return;
      this.damaged();
    }
    this.arrived();
  }

  /** For what is decided once and early: if the file could not be read yet, wait once more for it (250 ms). */
  waitABit(): void {
    this.triedAt = -Infinity;
    this.tryAgain(readPatiently);
  }

  private damaged(): void {
    this.wasReset = true;
    try {
      this.startNew();
    } catch {
      /* the next change tries again */
    }
  }

  private arrived(): void {
    if (!this.waiting) return;
    this.waiting = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const run of this.onRead.splice(0)) run();
  }

  private read(readFile: (path: string) => Buffer = readPatiently): void {
    let raw: Partial<StoredFile> = {};
    try {
      const v = JSON.parse(readFile(this.path).toString('utf8')) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SyntaxError('The file does not hold settings.');
      raw = v as Partial<StoredFile>;
    } catch (e) {
      if (!isMissing(e)) throw e; // no file is the first run
    }
    this.file = {
      app: mergeSettings(raw.app),
      oauth: { microsoft: { ...DEFAULT_OAUTH, ...(raw.oauth?.microsoft ?? {}) } },
    };
    this.unread = false;
  }

  private startNew(): void {
    putAside(this.path);
    this.unread = false;
  }

  /** Before a change: what is in the file must be known, or it would be lost. */
  private ensureRead(): void {
    if (!this.unread) return;
    try {
      this.read();
    } catch (e) {
      if (isUnreadable(e)) {
        throw new AppException('INTERNAL', 'Letterdock cannot read its settings file right now. Try again in a moment.', {
          retryable: true,
        });
      }
      this.wasReset ||= this.waiting; // (else it was told at the start)
      this.startNew();
    }
    this.arrived();
  }

  /**
   * For jobs that delete, download or install something because of a setting: as long as the settings are not known,
   * values with which they do nothing.
   */
  careful(): AppSettings {
    const s = this.get();
    if (this.known) return s;
    return { ...s, maxBodyCacheMB: NO_LIMIT, imageCacheMaxMb: NO_LIMIT, imageCacheMaxAgeDays: NO_LIMIT, prefetchDays: 0, autoUpdateCheck: false };
  }

  /** Reads the Windows accent colour; set by the main process. */
  accent: () => string | undefined = () => undefined;

  get(): AppSettings {
    this.tryAgain();
    const out = structuredClone(this.file.app) as AppSettings;
    const accent = out.useWindowsAccent ? this.accent() : undefined;
    if (accent) out.windowsAccent = accent;
    return out;
  }

  /** `shown`: what the window showed for the groups and lists in the change (see onTopOf). */
  set({ shown, ...patch }: Partial<AppSettings> & { shown?: Partial<AppSettings> }): AppSettings {
    const was = shown ?? (this.waiting ? DEFAULT_SETTINGS : {});
    this.ensureRead();
    this.save({ ...this.file, app: mergeSettings({ ...this.file.app, ...onTopOf(this.file.app, patch, was) }) });
    return this.get();
  }

  getOAuth(): OAuthSettings {
    this.tryAgain();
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
      this.ensureRead();
      this.save({ ...this.file, oauth: { microsoft: { clientIdOverride, tenant } } });
    }
    return this.getOAuth();
  }

  /** A change that cannot be saved is not used either. */
  private save(next: StoredFile): void {
    replaceFile(this.path, JSON.stringify(next, null, 2));
    this.file = next;
  }
}
