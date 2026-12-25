// Boots a real engine (temp data dir, in-memory SQLite) against a FakeImapServer.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine, type Engine } from '../../src/engine/engine';
import { openDatabase } from '../../src/engine/db/connection';
import { nullLogger, type Logger } from '../../src/engine/logger';
import type { ConnTimings } from '../../src/engine/imap/connTimings';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import type {
  Account,
  AppEvent,
  AppSettings,
  Folder,
  MessageHeader,
  NewAccountInput,
} from '../../src/shared/ipc';
import { TEST_PASSWORD, TEST_USER, type FakeImapServer } from './fakeImapServer';
import type { OAuthSessionInfo } from '../../src/shared/internal';
import type { FakeSmtpServer } from './fakeSmtpServer';
import { openStep, reportSource, step } from './stuckReport';

export interface HarnessOptions {
  /** Keep the database in this file (to restart an engine on the same data). Default: in memory. */
  dbFile?: string;
  /** Use this data folder instead of a new temporary one (the caller removes it). */
  dataDir?: string;
  /** Share the password store between two engines (a restart). */
  secrets?: Map<string, string>;
  smtp?: FakeSmtpServer;
  settings?: Partial<AppSettings>;
  sendRetryDelaysMs?: number[];
  /** The engine's clock (a test can move it forward). Default: the real time. */
  now?: () => number;
  /** Pause between scheduled messages that leave one after the other. Default 20 ms. */
  scheduledSpacingMs?: number;
  /** Wait after the first sync before the background download starts. Default: 3600000 (never in a test). */
  prefetchStartDelayMs?: number;
  /** Pause between two background downloads. Default 0. */
  prefetchGapMs?: number;
  prefetchPauseMs?: number;
  /** Wait before the check for missing mail starts. Default: 3600000 (never in a test). */
  gapCheckDelayMs?: number;
  /** Is there a network when the engine starts? Default true. */
  online?: boolean;
  /** Other waits, or a fake clock, for the connection logic. */
  connTimings?: Partial<ConnTimings>;
  /** Real pauses between the tries of queued changes, times this. Default: no tries by themselves for a while. */
  actionPauseScale?: number;
  /** Wait before the repair of the search words. Default: 3600000 (never in a test). */
  wordsRepairDelayMs?: number;
  log?: Logger;
  appVersion?: string;
  /** The worker thread that reads big mail (see REAL_PARSE_WORKER). Default: none, all in this process. */
  parseWorkerFile?: string;
  parseLimitMs?: number;
}

/** The real worker file; Node runs the TypeScript directly. */
export const REAL_PARSE_WORKER = join(import.meta.dirname, '../../src/engine/messages/parseSource.ts');

/** The next message row and the next folder get the lowest free id, as in older versions: a click, an undo or a waiting change can have an old id. */
export function reuseIds(h: Pick<Harness, 'engine'>): void {
  h.engine.ctx.messages.ids.reuse();
  h.engine.ctx.folders.ids.reuse();
}

export interface Harness {
  engine: Engine;
  settings: AppSettings;
  events: AppEvent[];
  dataDir: string;
  secrets: Map<string, string>;
  /** OAuth sign-ins waiting to be adopted (sessionId -> who/token). */
  oauthSessions: Map<string, OAuthSessionInfo>;
  /** Access token per OAuth account id. */
  oauthTokens: Map<string, string>;
  addAccount(over?: Partial<NewAccountInput>): Promise<Account>;
  folderByPath(accountId: string, path: string): Folder;
  folderByRole(accountId: string, role: string): Folder;
  inboxMessages(accountId: string): MessageHeader[];
  folderMessages(folderId: number): MessageHeader[];
  eventsOfType<T extends AppEvent['type']>(type: T): Extract<AppEvent, { type: T }>[];
  cleanup(): Promise<void>;
}

/** `ACTION_PAUSE_SCALE=0.02 npx vitest ...` runs every test with the pauses of the real app. */
const PAUSE_SCALE = (o: HarnessOptions): number | undefined =>
  o.actionPauseScale ?? (process.env['ACTION_PAUSE_SCALE'] ? Number(process.env['ACTION_PAUSE_SCALE']) : undefined);

export async function createHarness(
  server: FakeImapServer,
  opts: HarnessOptions = {},
): Promise<Harness> {
  // Tests send at once unless they ask for an undo delay.
  const settings: AppSettings = { ...DEFAULT_SETTINGS, undoSendDelayMs: 0, ...opts.settings };
  const dataDir = opts.dataDir ?? (await mkdtemp(join(tmpdir(), 'letterdock-it-')));
  const events: AppEvent[] = [];
  const secrets = opts.secrets ?? new Map<string, string>();
  const oauthSessions = new Map<string, OAuthSessionInfo>();
  const oauthTokens = new Map<string, string>();
  const engine = createEngine({
    dataDir,
    db: openDatabase(opts.dbFile ?? ':memory:'),
    send: (e) => events.push(e),
    log: opts.log ?? nullLogger(),
    settings: () => settings,
    secrets: {
      getCredential: async (id) =>
        oauthTokens.has(id)
          ? { kind: 'oauth', accessToken: oauthTokens.get(id)!, expiresAt: Date.now() + 3_600_000 }
          : { kind: 'password', password: secrets.get(id) ?? '' },
      set: async (id, s) => {
        if (s.password !== undefined) secrets.set(id, s.password);
      },
      delete: async (id) => {
        secrets.delete(id);
        oauthTokens.delete(id);
      },
      peekOAuthSession: async (sid) => {
        const info = oauthSessions.get(sid);
        if (!info) throw new Error(`no oauth session ${sid}`);
        return info;
      },
      adoptOAuthSession: async (sid, accountId) => {
        const info = oauthSessions.get(sid);
        if (!info) throw new Error(`no oauth session ${sid}`);
        oauthSessions.delete(sid);
        oauthTokens.set(accountId, info.accessToken);
        return info;
      },
    },
    discoverDeps: { fetchText: async () => null, resolveMx: async () => [] },
    imapTrustedCa: server.ca,
    // Without a scale nothing is tried again by itself soon. With one: the real pauses, all shorter by the same factor.
    ...(PAUSE_SCALE(opts) !== undefined ? { actionPauseScale: PAUSE_SCALE(opts) } : { actionRetryDelaysMs: [] }),
    smtpTrustedCa: opts.smtp?.ca,
    sendRetryDelaysMs: opts.sendRetryDelaysMs ?? [30, 30, 30],
    now: opts.now,
    scheduledSpacingMs: opts.scheduledSpacingMs ?? 20,
    // The background download stays off in tests unless a test asks for it.
    prefetchStartDelayMs: opts.prefetchStartDelayMs ?? 3_600_000,
    prefetchGapMs: opts.prefetchGapMs ?? 0,
    prefetchPauseMs: opts.prefetchPauseMs,
    gapCheckDelayMs: opts.gapCheckDelayMs ?? 3_600_000,
    snippetRepairDelayMs: 0,
    wordsRepairDelayMs: opts.wordsRepairDelayMs ?? 3_600_000,
    online: opts.online,
    appVersion: opts.appVersion,
    parseWorkerFile: opts.parseWorkerFile,
    parseLimitMs: opts.parseLimitMs,
    // A refused password is checked a second time; tests do not wait the real 5 seconds for that.
    connTimings: { authConfirmMs: 300, ...opts.connTimings },
  });

  const forget = reportSource(() => engineReport(engine));
  const handle = engine.handle.bind(engine);
  engine.handle = (channel, req) => step(`call ${channel}`, handle(channel, req));

  const h: Harness = {
    engine,
    settings,
    events,
    dataDir,
    secrets,
    oauthSessions,
    oauthTokens,
    async addAccount(over = {}) {
      return (await engine.handle('accounts.add', {
        email: 'me@example.com',
        displayName: 'Me',
        authType: 'password',
        password: TEST_PASSWORD,
        username: TEST_USER,
        imap: { host: server.host, port: server.port, security: 'ssl' },
        smtp: opts.smtp
          ? { host: opts.smtp.host, port: opts.smtp.port, security: opts.smtp.security }
          : { host: server.host, port: 1, security: 'ssl' },
        syncDays: 30,
        ...over,
      } satisfies NewAccountInput)) as Account;
    },
    folderByPath(accountId, path) {
      const row = engine.ctx.folders.rowByPath(accountId, path);
      if (!row) throw new Error(`no local folder ${path}`);
      return engine.ctx.folders.get(row.id)!;
    },
    folderByRole(accountId, role) {
      const row = engine.ctx.folders.rowByRole(accountId, role as never);
      if (!row) throw new Error(`no local folder with role ${role}`);
      return engine.ctx.folders.get(row.id)!;
    },
    folderMessages(folderId) {
      const res = engine.ctx.messages.list({
        scope: { kind: 'folder', folderId },
        cursor: null,
        limit: 500,
      });
      return res.items;
    },
    inboxMessages(accountId) {
      return h.folderMessages(h.folderByRole(accountId, 'inbox').id);
    },
    eventsOfType<T extends AppEvent['type']>(type: T) {
      return events.filter((e) => e.type === type) as Extract<AppEvent, { type: T }>[];
    },
    async cleanup() {
      await step('engine shutdown', engine.shutdown().catch(() => undefined));
      forget();
      if (!opts.dataDir) await rm(dataDir, { recursive: true, force: true });
    },
  };
  return h;
}

/** The state of an engine, for the report of a test that hangs. */
function engineReport(engine: Engine): string {
  const { db } = engine.ctx;
  const rows = (title: string, sql: string) => {
    const all = db.prepare(sql).all().map((r) => `    ${JSON.stringify(r)}`);
    return all.length ? [`  ${title}:`, ...all] : [];
  };
  return [
    'Engine:',
    ...engine.sessions.statuses().map((s) => `  account ${s.state}${s.error ? ` (${s.error.code} ${s.error.message})` : ''}`),
    ...rows('folders', 'SELECT id, path, uidvalidity, uidnext, highestmodseq, server_exists FROM folder'),
    ...rows('newest messages', 'SELECT id, folder_id, uid, message_id, subject, draft_sync FROM message ORDER BY id DESC LIMIT 20'),
    ...rows('drafts', 'SELECT draft_id, message_id, server_folder_id, local_message_pk, server_dirty, rev, server_mark FROM draft_state'),
    ...rows('waiting changes', 'SELECT * FROM pending_op LIMIT 20'),
  ].join('\n');
}

/**
 * `WAIT_LATE_MS=300 npx vitest ...`: every `waitFor` answers that much later, as on a very slow PC. A test that looks at
 * a state that has passed by then goes red: it must note that state when it happens.
 */
const WAIT_LATE_MS = Number(process.env['WAIT_LATE_MS'] ?? 0);

/** Poll until `fn` returns a truthy value (or throw with `what` after the timeout). */
export async function waitFor<T>(
  what: string,
  fn: () => T | Promise<T>,
  timeoutMs = 30_000, // generous: polling returns as soon as true, so only a real hang pays it
): Promise<NonNullable<T>> {
  const start = Date.now();
  const s = openStep(what);
  let lastErr: unknown;
  try {
    for (;;) {
      try {
        const v = await fn();
        if (v) {
          if (WAIT_LATE_MS > 0) await new Promise((r) => setTimeout(r, WAIT_LATE_MS));
          return v as NonNullable<T>;
        }
      } catch (e) {
        lastErr = e;
        s.last = String(e);
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for ${what}${lastErr ? `: ${String(lastErr)}` : ''}`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    s.done();
  }
}

/**
 * Initial sync inserts rows first and saves the folder cursors (uidvalidity, oldest UID) last.
 * "Rows are visible" is therefore NOT "sync finished": loadOlder skips folders without cursors.
 * Wait for the cursors, which is the real completion signal.
 */
export async function waitForInboxCursors(hh: Harness, accountIds: string[]): Promise<void> {
  await waitFor('inbox cursors saved', () =>
    accountIds.every((id) => {
      const st = hh.engine.ctx.folders.syncState(hh.folderByRole(id, 'inbox').id);
      return st !== null && st.uidnext !== null && st.oldestSyncedUid !== null;
    }),
  );
}
