// One AccountSession per enabled account: an IDLE connection on INBOX plus a small work pool.
// Handles reconnect with backoff, polling fallback and the state machine (ARCHITECTURE 5.4).
import type { ImapFlow } from 'imapflow';
import type {
  Account,
  AccountStatus,
  AppError,
  ConnectionState,
  FolderId,
  LoadOlderRes,
} from '../../shared/ipc';
import { AppException, makeError } from '../../shared/errors';
import { findProviderByHost } from '../../shared/providers';
import { pendingTotal, type EngineContext } from '../context';
import type { FolderRow, ListedFolder } from '../db/repos/folderRepo';
import {
  createImapClient,
  WorkPool,
  type IdleBudget,
  type Priority,
  type Semaphore,
} from './connectionPool';
import { classifyLoginError, mapNetworkError, type LoginRefusal } from './errors';
import { DEFAULT_TIMINGS, stepOf, type ConnTimings, type TimerHandle } from './connTimings';
import { dedupeRoles, mapRole, syncPriority } from './mailboxRoles';
import { backfillSnippetBatch, BACKFILL_BATCH } from './snippets';
import { loadOlder, syncFolder } from './syncFolder';
import { isWidenPending, pruneToWindow, setWidenPending, widenFolder } from './history';
import { newMailToAnnounce } from '../notify';
import { backfillThreadIdsBatch, markThreadIdsDone, threadIdsDone } from './threadIds';
import { Prefetcher } from '../messages/prefetch';

export interface SessionShared {
  semaphore: Semaphore;
  idleBudget: IdleBudget;
  /** The PC runs on battery (main tells the engine). The background download then skips the backfill. */
  power: { onBattery: boolean };
  /** Windows says the PC has a network. */
  net: { online: boolean };
}

/** Most rows per folder the snippet backfill looks at in one app session. */
const BACKFILL_MAX_PER_FOLDER = 2000;

/** A connection that lived this long was a good one: the backoff starts again from the beginning. */
const STABLE_MS = 60_000;

/** What asks for a reconnect now. `user` = Retry or Sync now; the others come from Windows. */
export type RetryReason = 'user' | 'resume' | 'unlock' | 'network';

type SignInState = 'auth_failed' | 'needs_reauth';

const errText = (e: unknown): string => String((e as Error)?.message ?? e);

/** The connection went away while we were busy with it (stop, restart, a newer attempt). */
const superseded = (): Error =>
  Object.assign(new Error('Connection not available'), { code: 'NoConnection' });

function closeQuietly(client: ImapFlow): void {
  try {
    client.close();
  } catch {
    /* already closed */
  }
}

export class AccountSession {
  private state: ConnectionState = 'disabled';
  private error: AppError | null = null;
  private nextRetryAt: number | null = null;
  private lastSyncAt: number | null = null;

  private idleClient: ImapFlow | null = null;
  private pool: WorkPool | null = null;
  private stopped = true;
  /** Old pools that are still closing; stop() waits for all of them. */
  private closing: Promise<unknown> = Promise.resolve();
  /** Connections that are being opened, so stop() can close them at once. */
  private opening = new Set<ImapFlow>();
  /** Changes with every stop(): work of an older run throws its result away. */
  private runId = 0;
  /** Changes with every connect() and stop(): only the newest attempt may change the state. */
  private connectGeneration = 0;
  /** The connection attempt that is running now (0 = none). */
  private attemptRunning = 0;
  private attemptIds = 0;
  private attemptDone: Promise<void> = Promise.resolve();

  private retryTimer: TimerHandle | null = null;
  private retryAt = 0;
  private idleDebounce: TimerHandle | null = null;
  private recheckTimer: TimerHandle | null = null;
  private recheckTries = 0;
  private ticker: TimerHandle | null = null;
  private watchdog: TimerHandle | null = null;
  private usesIdle = false;
  private idleSupported = true;
  private activeSyncs = 0;
  private lastOtherPoll = 0;
  private lastInboxPoll = 0;
  private inflight = new Map<FolderId, { promise: Promise<void>; rerun: boolean }>();
  private forceTokenRefresh = false;
  /** The folder list and the first pass over all folders did not finish on this connection yet. */
  private needBootstrap = true;

  // Refused logins. This memory survives stop() and start(), so a network that comes and goes cannot
  // cause a series of logins with a bad password. Only resetSignIn() (new credentials) clears it.
  /** Times of the refused logins that may count toward a lockout at the provider. */
  private refusals: number[] = [];
  /** The last refused login and how long nobody may try again after it. */
  private lastRefusal: { at: number; gap: { auto: number; user: number } } | null = null;
  /** Counts refused logins; tells a repeated refusal from one that ran at the same time. */
  private refusalSeq = 0;
  /** The sign-in was refused once. Providers do that to good passwords too: try again before asking. */
  private confirming = false;
  /** The account asks the user to sign in again. Slow silent retries go on behind it. */
  private signIn: { state: SignInState; error: AppError } | null = null;
  /**
   * The last login was refused: the work pool must not sign in (its jobs fail at once with `error`)
   * until the session's own next try, not before `until`, got through.
   */
  private hold: { until: number; error: AppError } | null = null;
  private networkTries = 0;
  private connectedAt = 0;
  private busyTries = 0;
  private signInTries = 0;

  // Log noise: a problem is logged once, then only when it changes, then when it is over.
  private downSince: number | null = null;
  private loggedFailures = new Set<string>();
  private loggedSyncErrors = new Map<string, string>();

  private aliveCheck = false;
  private backfillRunning = false;
  private backfilled = new Map<FolderId, number>();
  private readonly prefetcher: Prefetcher;
  private readonly t: ConnTimings;

  constructor(
    private readonly ctx: EngineContext,
    private account: Account,
    private readonly shared: SessionShared,
  ) {
    this.t = { ...DEFAULT_TIMINGS, ...ctx.connTimings };
    this.prefetcher = new Prefetcher(ctx, {
      accountId: account.id,
      ready: () => this.isReady(),
      userWorkQueued: () =>
        (this.pool?.pending('user') ?? 0) + (this.pool?.pending('sync') ?? 0) > 0,
      onBattery: () => this.shared.power.onBattery,
      statusChanged: () => this.refreshStatus(),
    });
  }

  /** The setting for the background download changed, or the PC switched between battery and mains. */
  prefetchSettingsChanged(): void {
    this.prefetcher.onSettingsChanged();
  }
  /** Run the background download now, without the start delay (tests). */
  prefetchNow(): void {
    this.prefetcher.startNow();
  }
  prefetchPowerChanged(): void {
    this.prefetcher.kick();
  }

  get id(): string {
    return this.account.id;
  }

  setAccount(a: Account): void {
    this.account = a;
  }

  getStatus(): AccountStatus {
    const prefetch = this.prefetcher.getProgress();
    return {
      accountId: this.account.id,
      state: this.state,
      lastSyncAt: this.lastSyncAt,
      error: this.error,
      nextRetryAt: this.nextRetryAt,
      pendingCount: pendingTotal(this.ctx, this.account.id),
      ...(prefetch ? { prefetch } : {}),
    };
  }

  private setState(state: ConnectionState, error: AppError | null = null): void {
    const prev = this.state;
    const prevErr = this.error;
    this.state = state;
    this.error = error;
    this.nextRetryAt =
      (state === 'retrying' || state === 'auth_failed' || state === 'needs_reauth') && this.retryTimer !== null
        ? this.retryAt
        : null;
    if (prev !== state || prevErr?.code !== error?.code || state === 'retrying') {
      this.ctx.hub.emit({ type: 'account:status', status: this.getStatus() });
    }
  }

  // ---------- lifecycle ----------
  //
  // stop() changes everything that belongs to the session before its first await, and start() is
  // synchronous. So they can be called in any order, also while an older stop() still waits for its
  // connections to close: the last call wins and nothing of the old run can touch the new one.

  start(): void {
    if (!this.stopped) return;
    if (!this.account.enabled) {
      this.setState('disabled');
      return;
    }
    this.stopped = false;
    this.networkTries = 0;
    this.needBootstrap = true;
    this.backfilled.clear();
    this.pool = new WorkPool(
      () => this.poolClient(),
      () => Math.min(4, Math.max(1, this.ctx.settings().maxWorkConnectionsPerAccount)),
      this.shared.semaphore,
      () => (this.usesIdle ? this.t.workIdleCloseMs : this.t.workIdleCloseNoIdleMs),
    );
    // A login that was refused a moment ago still counts: do not try again too soon.
    const wait = this.earliestLogin('auto') - this.ctx.now();
    if (wait > 0) {
      this.plan(wait);
      if (this.signIn) this.setState(this.signIn.state, this.signIn.error);
      else this.setState('retrying', this.hold?.error ?? null);
      return;
    }
    if (this.signIn) this.setState(this.signIn.state, this.signIn.error);
    this.launch();
  }

  async stop(finalState: ConnectionState = 'disabled'): Promise<void> {
    this.stopped = true;
    this.runId++;
    this.connectGeneration++;
    this.attemptRunning = 0;
    this.prefetcher.stop();
    this.clearTimers();
    this.shared.idleBudget.release(this.account.id);
    this.dropIdle();
    for (const c of this.opening) closeQuietly(c);
    const pool = this.pool;
    this.pool = null;
    if (finalState === 'offline') this.downSince ??= this.ctx.now();
    this.setState(finalState);
    const closing = Promise.all([this.closing, pool?.close()]);
    this.closing = closing;
    await closing;
  }

  /** New credentials or server settings: forget every refused login and connect without waiting. */
  resetSignIn(): void {
    this.refusals = [];
    this.lastRefusal = null;
    this.confirming = false;
    this.signIn = null;
    this.hold = null;
    this.busyTries = 0;
    this.signInTries = 0;
    this.forceTokenRefresh = false;
  }

  private clearTimers(): void {
    for (const t of [this.retryTimer, this.idleDebounce, this.recheckTimer, this.ticker, this.watchdog]) {
      if (t !== null) this.t.timers.clear(t);
    }
    this.retryTimer = null;
    this.idleDebounce = null;
    this.recheckTimer = null;
    this.ticker = null;
    this.watchdog = null;
  }

  private dropIdle(): void {
    const idle = this.idleClient;
    this.idleClient = null;
    if (!idle) return;
    idle.removeAllListeners('close');
    closeQuietly(idle);
  }

  private idleHealthy(): boolean {
    return this.idleClient !== null && this.idleClient.usable;
  }

  // ---------- signing in ----------

  /** Open one connection and sign in. Every login of the account goes through here. */
  private async makeClient(autoIdleDelayMs?: number): Promise<ImapFlow> {
    const run = this.runId;
    const force = this.forceTokenRefresh;
    this.forceTokenRefresh = false;
    const cred = await this.ctx.secrets.getCredential(this.account.id, force);
    if (run !== this.runId) throw superseded();
    const client = createImapClient(
      this.account,
      cred,
      this.ctx.log,
      this.ctx.imapTrustedCa,
      autoIdleDelayMs,
    );
    this.opening.add(client);
    try {
      await client.connect();
    } catch (e) {
      closeQuietly(client);
      const refusal = classifyLoginError(e);
      if (refusal && run === this.runId) this.noteRefusal(refusal);
      throw e;
    } finally {
      this.opening.delete(client);
    }
    if (run !== this.runId) {
      closeQuietly(client);
      throw superseded();
    }
    return client;
  }

  private noteRefusal(r: LoginRefusal): void {
    const now = this.ctx.now();
    this.refusalSeq++;
    const counts = r.kind === 'refused' || r.locked === true;
    if (counts) {
      this.refusals = this.refusals.filter((at) => now - at < this.t.authBudget.ms);
      this.refusals.push(now);
    }
    this.lastRefusal = { at: now, gap: counts ? this.t.authGapMs : this.t.busyGapMs };
  }

  /** The soonest time a login may be tried again. In the past when nothing was refused lately. */
  private earliestLogin(by: 'auto' | 'user'): number {
    const last = this.lastRefusal;
    if (!last) return 0;
    // Refused once, not confirmed yet: the second try may come soon, whoever asks for it.
    const gap = this.confirming && !this.signIn ? this.t.authConfirmMs : last.gap[by];
    const { max, ms } = this.t.authBudget;
    const nth = this.refusals[this.refusals.length - max];
    return Math.max(last.at + gap, nth === undefined ? 0 : nth + ms);
  }

  /** The server accepted a login: everything about refused ones is over. */
  private loginAccepted(): void {
    this.refusals = [];
    this.lastRefusal = null;
    this.confirming = false;
    this.hold = null;
    this.busyTries = 0;
    this.loggedFailures.clear();
  }

  private notConnected(): AppException {
    const e = this.signIn?.error ?? this.error;
    return e
      ? new AppException(e.code, e.message, e)
      : new AppException('HOST_UNREACHABLE', 'This account is not connected.');
  }

  /**
   * A connection for the work pool. Only while the account is online and logins are welcome: while it
   * reconnects, just the session itself signs in. (Every queued job used to try its own login then,
   * ten and more in a row with a refused password.)
   */
  private async poolClient(): Promise<ImapFlow> {
    if (!this.isReady()) throw this.notConnected();
    const hold = this.hold;
    // The planned test login (probe) decides when the pool may go on, so only one login is tried.
    if (hold) throw new AppException(hold.error.code, hold.error.message, hold.error);
    const run = this.runId;
    const seq = this.refusalSeq;
    try {
      const client = await this.makeClient();
      if (!this.signIn) this.loginAccepted();
      return client;
    } catch (e) {
      // connect() deals with refusals while it is at work.
      if (run === this.runId && this.isReady() && !this.signIn) {
        // Main could not give a credential (no saved password, Microsoft wants a new sign-in).
        const noCredential =
          e instanceof AppException &&
          (e.appError.code === 'AUTH_FAILED' || e.appError.code === 'OAUTH_REAUTH_REQUIRED') &&
          !this.hold;
        // Two logins refused at the same moment are one refusal: only the first one counts here.
        const refused = classifyLoginError(e) !== null && this.refusalSeq === seq + 1;
        if (noCredential || refused) this.connectFailed(e);
      }
      throw e;
    }
  }

  // ---------- connecting ----------

  /** Try to connect in `delay` ms. Replaces an earlier plan. */
  private plan(delay: number): void {
    if (this.retryTimer !== null) this.t.timers.clear(this.retryTimer);
    this.retryAt = this.ctx.now() + delay;
    this.retryTimer = this.t.timers.set(() => {
      this.retryTimer = null;
      this.launch();
    }, delay);
  }

  private launch(): void {
    if (this.stopped || this.attemptRunning !== 0) return;
    this.attemptDone = this.attempt();
  }

  private async attempt(): Promise<void> {
    if (!this.idleHealthy()) return this.connect();
    if (this.isReady() && !this.hold) {
      // A work connection got through in the meantime: nothing left to try.
      if (this.needBootstrap) void this.bootstrap(this.connectGeneration);
      return;
    }
    await this.probe();
  }

  /** Open the main connection (INBOX, IDLE). */
  private async connect(): Promise<void> {
    if (this.stopped) return;
    const gen = ++this.connectGeneration;
    const id = (this.attemptRunning = ++this.attemptIds);
    const stale = () => this.stopped || gen !== this.connectGeneration;
    this.dropIdle(); // never two of them
    // While the account asks for a sign-in the retries are silent: the message stays until one works.
    if (this.state !== 'retrying' && !this.signIn) this.setState('connecting');
    let client: ImapFlow | null = null;
    try {
      const ownIdle = this.shared.idleBudget.tryAcquire(this.account.id);
      // The dedicated INBOX connection should start IDLE almost at once: imapflow's 15 s default
      // would leave a window after every (re)connect where new mail is not pushed.
      client = await this.makeClient(ownIdle ? 1000 : undefined);
      if (stale()) return closeQuietly(client);
      if (ownIdle) {
        await client.mailboxOpen('INBOX', { readOnly: true });
        if (stale()) return closeQuietly(client);
        if (!client.usable) throw superseded(); // closed right after opening: no 'close' event will come
        this.idleSupported = client.capabilities.has('IDLE');
        this.attachIdle(client);
        this.usesIdle = this.idleSupported;
        if (!this.idleSupported) this.shared.idleBudget.release(this.account.id);
      } else {
        // Over the global IDLE budget: poll through the work pool instead.
        this.usesIdle = false;
        this.pool!.adopt(client);
      }
    } catch (e) {
      if (client) closeQuietly(client);
      if (this.attemptRunning === id) this.attemptRunning = 0;
      if (!stale()) this.connectFailed(e);
      return;
    }
    if (this.attemptRunning === id) this.attemptRunning = 0;
    this.connectedAt = this.ctx.now();
    if (!this.idleClient) this.networkTries = 0;
    this.connected();
    this.startTimers();
    void this.afterOnline(gen);
  }

  /**
   * The main connection is fine but a login for the work pool was refused: try one login. The main
   * connection stays up, whatever the answer is.
   */
  private async probe(): Promise<void> {
    const gen = this.connectGeneration;
    const id = (this.attemptRunning = ++this.attemptIds);
    let client: ImapFlow;
    try {
      client = await this.makeClient();
    } catch (e) {
      if (this.attemptRunning === id) this.attemptRunning = 0;
      if (!this.stopped && gen === this.connectGeneration) this.connectFailed(e);
      return;
    }
    if (this.attemptRunning === id) this.attemptRunning = 0;
    if (this.stopped || gen !== this.connectGeneration || !this.pool) return closeQuietly(client);
    this.pool.adopt(client);
    // The main connection was lost while we signed in (its own plan could not start then): "online"
    // without it would mean no new mail and no polling, so open it now.
    if (!this.idleHealthy()) return this.connect();
    const wasSignedOut = this.signIn !== null;
    this.connected();
    if (wasSignedOut || this.needBootstrap) void this.afterOnline(gen);
    else this.scheduleInboxSync(0);
  }

  /** Signed in and ready: clear every problem and say so in the log. */
  private connected(): void {
    if (this.retryTimer !== null) this.t.timers.clear(this.retryTimer);
    this.retryTimer = null;
    const id = this.account.id;
    const now = this.ctx.now();
    const secs = this.downSince === null ? null : Math.max(0, Math.round((now - this.downSince) / 1000));
    if (this.signIn) this.ctx.log.info({ accountId: id, afterSeconds: secs }, 'signed in again');
    else if (secs !== null) this.ctx.log.info({ accountId: id, afterSeconds: secs }, `online again after ${secs} s`);
    this.downSince = null;
    this.loggedFailures.clear();
    this.signIn = null;
    this.signInTries = 0;
    this.loginAccepted();
    if (!this.isReady()) this.setState('online');
  }

  /** Back online: first send the changes that were made while we could not reach the server. */
  private async afterOnline(gen: number): Promise<void> {
    try {
      await this.ctx.pendingOps?.flush(this.account.id);
    } catch (e) {
      this.ctx.log.warn({ accountId: this.account.id, err: errText(e) }, 'sending queued changes failed');
    }
    if (this.stopped || gen !== this.connectGeneration) return;
    // Drafts saved while we were offline: upload them in the background.
    void this.ctx.drafts
      ?.flush(this.account.id)
      .catch((e) => this.ctx.log.warn({ accountId: this.account.id, err: errText(e) }, 'uploading waiting drafts failed'));
    // Scheduled messages that were waiting for this account can go now.
    void this.ctx.scheduler
      ?.recheck()
      .catch((e) => this.ctx.log.warn({ err: errText(e) }, 'checking scheduled messages failed'));
    await this.bootstrap(gen);
  }

  /** The connection is up and can take commands (queued changes are only sent then). */
  isReady(): boolean {
    return !this.stopped && this.pool !== null && (this.state === 'online' || this.state === 'syncing');
  }

  /** Tell the UI the status changed (e.g. the number of waiting changes). */
  refreshStatus(): void {
    this.ctx.hub.emit({ type: 'account:status', status: this.getStatus() });
  }

  private attachIdle(client: ImapFlow): void {
    this.idleClient = client;
    const nudge = () => this.scheduleInboxSync();
    client.on('exists', nudge);
    client.on('expunge', nudge);
    client.on('flags', nudge);
    client.on('close', () => this.idleLost(client));
  }

  /** The main connection is gone (closed by the server, or it did not answer any more). */
  private idleLost(client: ImapFlow): void {
    if (this.stopped || this.idleClient !== client) return;
    this.dropIdle();
    this.shared.idleBudget.release(this.account.id);
    this.downSince ??= this.ctx.now();
    // A server that drops us right after every login must not get a login every second.
    if (this.ctx.now() - this.connectedAt >= STABLE_MS) this.networkTries = 0;
    this.ctx.log.debug({ accountId: this.account.id }, 'idle connection closed; reconnecting');
    // The account waits for a sign-in: its slow retry is planned already.
    if (!this.signIn) this.connectFailed(superseded(), true);
  }

  /**
   * A connection attempt failed, a login for the work pool was refused, or the main connection was
   * lost (`lost`). Decides what the user sees and when the next try is.
   */
  private connectFailed(e: unknown, lost = false): void {
    if (this.stopped) return;
    const oauth = this.account.authType === 'oauth2';
    let err = mapNetworkError(e);
    const refusal: LoginRefusal | null =
      err.code === 'AUTH_FAILED' ? { kind: 'refused' } : lost ? null : classifyLoginError(e);
    // The main connection still works: the account stays online.
    const stay = this.idleHealthy() && !this.signIn;
    let delay: number;
    let askUser = false;

    if (refusal?.kind === 'busy') {
      const wait = stepOf(this.t.busyDelaysMs, this.busyTries++) * (0.85 + this.t.rand() * 0.3);
      delay = Math.max(wait, refusal.waitMs ?? 0);
      this.hold = { until: this.ctx.now() + delay, error: err };
    } else if (refusal || err.code === 'OAUTH_REAUTH_REQUIRED') {
      // Microsoft: the access token may simply be stale, so the next try gets a brand-new one.
      this.forceTokenRefresh = oauth;
      if (refusal && !this.confirming && !this.signIn) {
        // Providers refuse good passwords now and then (seen with Gmail). Only a second refusal in a
        // row asks the user to sign in again.
        this.confirming = true;
        delay = this.t.authConfirmMs;
        err = { ...err, code: 'HOST_UNREACHABLE', retryable: true };
      } else {
        askUser = true;
        delay = stepOf(this.t.authRetryMs, this.signInTries++);
        if (refusal && oauth) {
          err = makeError('OAUTH_REAUTH_REQUIRED', 'Microsoft did not accept the sign-in. Sign in again.', {
            details: err.details,
          });
        }
      }
      delay = Math.max(delay, this.earliestLogin('auto') - this.ctx.now());
      this.hold = { until: this.ctx.now() + delay, error: err };
    } else {
      this.networkTries++;
      delay = lost && this.networkTries === 1 ? this.t.lostRetryMs : this.t.backoffMs(this.networkTries, this.t.rand);
      // Keep the distance to the last refused login.
      const until = this.signIn ? this.earliestLogin('auto') : (this.hold?.until ?? 0);
      delay = Math.max(delay, until - this.ctx.now());
    }
    this.logFailure(err, { refused: refusal?.kind, lost, askUser, retryInSeconds: Math.round(delay / 1000) });

    if (!stay) {
      if (!this.idleHealthy()) {
        this.shared.idleBudget.release(this.account.id);
        this.dropIdle();
        this.clearTimers();
      }
      this.downSince ??= this.ctx.now();
    }
    this.plan(delay);

    if (askUser) {
      const first = this.signIn === null;
      this.signIn = { state: err.code === 'OAUTH_REAUTH_REQUIRED' ? 'needs_reauth' : 'auth_failed', error: err };
      this.downSince ??= this.ctx.now();
      this.setState(this.signIn.state, err);
      // Once per problem: the retries behind it must not raise the notification again.
      if (first) {
        this.ctx.hub.emit({
          type: 'account:authRequired',
          accountId: this.account.id,
          reason: this.signIn.state === 'needs_reauth' ? 'oauth' : 'password',
        });
      }
    } else if (this.signIn) {
      this.setState(this.signIn.state, this.signIn.error);
    } else if (!stay) {
      if (!this.shared.net.online && !refusal && !lost) {
        // Windows says there is no network and it is right: back to "offline" until it returns.
        void this.stop('offline');
        return;
      }
      this.setState('retrying', err);
    }
  }

  /** Log a connection problem once, and again only when its kind changes. Repeats go to debug. */
  private logFailure(
    err: AppError,
    o: { refused?: string; lost: boolean; askUser: boolean; retryInSeconds: number },
  ): void {
    const line = {
      accountId: this.account.id,
      code: err.code,
      details: err.details,
      ...(o.refused ? { login: o.refused } : {}),
      retryInSeconds: o.retryInSeconds,
    };
    const key = `${err.code}|${o.refused ?? ''}|${o.askUser}`;
    // A lost connection is usually back a second later: "online again after N s" is enough then.
    if (o.lost || this.loggedFailures.has(key)) {
      this.ctx.log.debug(line, 'connection failure');
      return;
    }
    this.loggedFailures.add(key);
    this.ctx.log.warn(line, o.askUser ? 'sign-in refused; the user must sign in again' : 'connection failure');
  }

  /**
   * Connect now instead of waiting for the backoff: the PC woke up or was unlocked, the network is
   * back, or the user pressed Retry or Sync now. After a refused login it still keeps a distance, so
   * pressing Retry many times cannot lock the account at the provider.
   */
  retryNow(by: RetryReason): void {
    if (this.stopped) return;
    this.networkTries = 0;
    this.busyTries = 0;
    this.signInTries = 0;
    if (this.isReady() && by !== 'user') void this.checkAlive(by);
    if (this.isReady() && !this.hold) return;
    if (this.attemptRunning !== 0) return;
    const wait = this.earliestLogin(by === 'user' ? 'user' : 'auto') - this.ctx.now();
    if (wait > 0) {
      if (this.retryTimer !== null && this.retryAt <= this.ctx.now() + wait) return; // planned sooner
      this.plan(wait);
      if (!this.isReady()) {
        this.nextRetryAt = this.retryAt;
        this.refreshStatus();
      }
      return;
    }
    if (this.retryTimer !== null) this.t.timers.clear(this.retryTimer);
    this.retryTimer = null;
    this.launch();
  }

  /**
   * After sleep or a network change the sockets may be dead without knowing it. Ask the server; no
   * answer in time means: replace the connections now, not after the 5 minute socket timeout.
   */
  private async checkAlive(by: RetryReason): Promise<void> {
    this.pool?.dropIdle();
    const c = this.idleClient;
    if (!c) {
      if (by === 'resume') this.pool?.dropAll(); // only work connections: open them again when needed
      return;
    }
    if (this.aliveCheck) return;
    this.aliveCheck = true;
    let timer: TimerHandle | null = null;
    try {
      await Promise.race([
        c.noop(),
        new Promise((_, reject) => {
          timer = this.t.timers.set(() => reject(new Error('no answer')), this.t.aliveTimeoutMs);
        }),
      ]);
    } catch {
      if (this.idleClient === c) {
        this.pool?.dropAll();
        this.idleLost(c);
      }
    } finally {
      if (timer !== null) this.t.timers.clear(timer);
      this.aliveCheck = false;
    }
  }

  /** Run a job on the work pool. While the account connects, the job waits for the result of that. */
  async run<T>(priority: Priority, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    if (this.pool && !this.isReady()) {
      // Something is wanted from the server: a good moment to stop waiting for the backoff. Not after a
      // refused or unwelcome login: only the slow retries, Retry and Sync now may sign in then.
      if (priority === 'user' && this.attemptRunning === 0 && !this.signIn && !this.hold) this.retryNow('user');
      if (this.attemptRunning !== 0) await this.attemptDone;
    }
    const pool = this.pool;
    if (!pool || !this.isReady()) throw this.notConnected();
    try {
      return await pool.run(priority, fn);
    } catch (e) {
      const err = mapNetworkError(e);
      throw new AppException(err.code, err.message, {
        details: err.details,
        retryable: err.retryable,
      });
    }
  }

  // ---------- timers ----------

  private startTimers(): void {
    this.lastInboxPoll = this.ctx.now();
    this.lastOtherPoll = this.ctx.now();
    const every = (ms: number, slot: 'ticker' | 'watchdog', fn: () => void) => {
      const old = this[slot];
      if (old !== null) this.t.timers.clear(old);
      this[slot] = this.t.timers.set(() => {
        every(ms, slot, fn);
        fn();
      }, ms);
    };
    every(this.t.tickMs, 'ticker', () => this.tick());
    if (this.usesIdle) {
      every(this.t.watchdogMs, 'watchdog', () => {
        const c = this.idleClient;
        if (c) c.noop().catch(() => this.idleLost(c));
      });
    }
  }

  private tick(): void {
    if (!this.isReady()) return;
    const now = this.ctx.now();
    const inboxEvery = this.usesIdle
      ? this.t.pollIdleMs
      : this.idleSupported
        ? this.t.pollNoBudgetMs
        : this.t.pollNoIdleMs;
    const inboxDue = now - this.lastInboxPoll >= inboxEvery;
    const othersDue = now - this.lastOtherPoll >= this.t.pollOthersMs;
    if (inboxDue) this.lastInboxPoll = now;
    if (othersDue) this.lastOtherPoll = now;
    // One after the other, so a poll needs one connection and not two.
    if (othersDue) {
      void (inboxDue ? this.syncInbox() : Promise.resolve())
        .then(() => this.syncOthers())
        .catch((e) => this.syncFailed('(poll)', e));
    }
    else if (inboxDue) void this.syncInbox();
  }

  private scheduleInboxSync(delay = 500): void {
    if (this.stopped) return;
    if (this.idleDebounce !== null) this.t.timers.clear(this.idleDebounce);
    this.idleDebounce = this.t.timers.set(() => {
      this.idleDebounce = null;
      void this.syncInbox();
    }, delay);
  }

  /** Sync the Inbox. When it fails while we are online it is tried again soon, not at the next poll. */
  private async syncInbox(): Promise<void> {
    if (this.stopped) return;
    const inbox = this.ctx.folders.rowByRole(this.account.id, 'inbox');
    if (!inbox) return;
    try {
      await this.syncFolderRow(inbox, 'sync');
      this.recheckTries = 0;
    } catch (e) {
      this.syncFailed(inbox.path, e);
      this.scheduleRecheck();
    }
  }

  private scheduleRecheck(): void {
    if (!this.isReady() || this.recheckTimer !== null) return;
    this.recheckTimer = this.t.timers.set(() => {
      this.recheckTimer = null;
      if (!this.isReady()) return;
      if (this.needBootstrap) void this.bootstrap(this.connectGeneration);
      else void this.syncInbox();
    }, stepOf(this.t.recheckMs, this.recheckTries++));
  }

  /**
   * A sync did not work. Logged once per folder and reason (a repeat goes to debug), and only when the
   * connection is up: a sync that fails because we are offline is no news.
   */
  private syncFailed(folder: string, e: unknown): void {
    const code = mapNetworkError(e).code;
    const line = { accountId: this.account.id, folder, code, err: errText(e) };
    if (!this.isReady() || this.loggedSyncErrors.get(folder) === code) {
      this.ctx.log.debug(line, 'folder sync failed');
      return;
    }
    this.loggedSyncErrors.set(folder, code);
    this.ctx.log.warn(line, 'folder sync failed');
  }

  // ---------- sync ----------

  private syncableFolders(): FolderRow[] {
    const skip = findProviderByHost(this.account.imap.host)?.skipSyncRoles ?? [];
    return this.ctx.folders
      .rowsForAccount(this.account.id)
      .filter(
        (f) =>
          f.selectable === 1 &&
          !(f.role && (skip as string[]).includes(f.role)) &&
          !this.ctx.pendingOps?.isFolderPending?.(this.account.id, f.id),
      )
      .sort((a, b) => syncPriority(a.role) - syncPriority(b.role) || a.id - b.id);
  }

  /** Read the folder list, then sync every folder. Stops when a newer connection took over. */
  private async bootstrap(gen: number): Promise<void> {
    const stale = () => this.stopped || gen !== this.connectGeneration;
    if (stale()) return;
    let complete = true;
    try {
      await this.discoverFolders();
      for (const f of this.syncableFolders()) {
        if (stale()) return;
        await this.syncFolderRow(f, 'sync').catch((e) => {
          this.syncFailed(f.path, e);
          // Logins are refused right now: do the rest after that. Any other passing problem gets a few
          // more tries, because a folder that never finished its first sync is not polled.
          if (this.hold) complete = false;
          else if (mapNetworkError(e).retryable && this.recheckTries < this.t.recheckMs.length) complete = false;
          // The Inbox must not wait for the next poll (10 minutes with IDLE).
          if (f.role === 'inbox' && !stale()) this.scheduleRecheck();
        });
      }
      if (stale()) return;
      this.needBootstrap = !complete;
      if (!complete) this.scheduleRecheck();
    } catch (e) {
      if (stale()) return;
      this.syncFailed('(folder list)', e);
      this.scheduleRecheck();
    }
    await this.widenHistory();
    if (stale()) return;
    void this.backfillSnippets();
    void this.backfillThreadIds();
    this.prefetcher.start();
  }

  private threadIdsRunning = false;
  private threadIdsUnsupported = false;

  /**
   * Gmail tells which messages belong to one conversation. Rows stored before we asked for that get
   * it now, folder by folder, on the lowest-priority lane. Once per folder (kv marker).
   */
  private async backfillThreadIds(): Promise<void> {
    if (this.threadIdsRunning || this.stopped || this.threadIdsUnsupported) return;
    this.threadIdsRunning = true;
    try {
      for (const f of this.syncableFolders()) {
        if (f.uidvalidity === null || threadIdsDone(this.ctx, f)) continue;
        const below = { uid: Number.MAX_SAFE_INTEGER };
        for (;;) {
          if (this.stopped) return;
          const fresh = this.ctx.folders.row(f.id);
          if (!fresh) break;
          const n = await this.run('background', async (c) => {
            await c.mailboxOpen(fresh.path, { readOnly: true });
            return backfillThreadIdsBatch(this.ctx, c, fresh, below);
          });
          if (n === null) {
            this.threadIdsUnsupported = true;
            return;
          }
          if (n === 0) {
            markThreadIdsDone(this.ctx, fresh);
            break;
          }
        }
      }
    } catch (e) {
      this.ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'conversation id backfill stopped');
    } finally {
      this.threadIdsRunning = false;
    }
  }

  private widening = false;
  private widenAgain = false;
  /** Changes whenever the window is narrowed; a widening that started before it stops. */
  private historyEpoch = 0;
  /** Widening and narrowing never run at the same time: both change the folder cursors. */
  private historyLane: Promise<unknown> = Promise.resolve();

  private onHistoryLane<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.historyLane.then(fn, fn);
    this.historyLane = run.catch(() => undefined);
    return run;
  }

  /**
   * The user made the "keep mail for" window wider: fetch the older headers down to it. If the
   * account cannot be reached now, the request stays saved and runs after the next connect.
   */
  async widenHistory(): Promise<void> {
    if (this.widening) {
      this.widenAgain = true; // a running widening picks the new request up when it is done
      return;
    }
    if (!this.isReady() || !isWidenPending(this.ctx, this.account.id)) return;
    this.widening = true;
    try {
      await this.onHistoryLane(async () => {
        const epoch = this.historyEpoch;
        const cancelled = () => this.stopped || epoch !== this.historyEpoch;
        do {
          this.widenAgain = false;
          for (const f of this.syncableFolders()) {
            if (cancelled()) return;
            const fresh = this.ctx.folders.row(f.id);
            if (!fresh || fresh.uidvalidity === null) continue;
            await this.run('sync', (c) =>
              widenFolder(this.ctx, c, fresh, this.account.syncDays, cancelled),
            );
          }
          if (cancelled()) return;
          if (!this.widenAgain) setWidenPending(this.ctx, this.account.id, false);
        } while (this.widenAgain);
      });
    } catch (e) {
      this.ctx.log.warn(
        { accountId: this.account.id, err: String((e as Error)?.message ?? e) },
        'fetching older mail failed; will try again after the next connect',
      );
    } finally {
      this.widening = false;
    }
  }

  /**
   * The user made the window narrower: stop a widening that is running, wait until it has let go
   * of the folder cursors, then remove the older mail from this PC.
   */
  async pruneHistory(syncDays: number): Promise<number> {
    this.historyEpoch++;
    setWidenPending(this.ctx, this.account.id, false);
    return this.onHistoryLane(() => pruneToWindow(this.ctx, this.account.id, syncDays));
  }

  /**
   * Fill list snippets for rows synced before snippets existed. Runs on the lowest-priority lane in
   * small batches, so user actions and sync always go first. Bounded per folder and per session.
   */
  private async backfillSnippets(): Promise<void> {
    if (this.backfillRunning || this.stopped) return;
    this.backfillRunning = true;
    try {
      for (const f of this.syncableFolders()) {
        // Only folders that finished their first sync.
        if (f.uidvalidity === null) continue;
        while (!this.stopped && (this.backfilled.get(f.id) ?? 0) < BACKFILL_MAX_PER_FOLDER) {
          const fresh = this.ctx.folders.row(f.id);
          if (!fresh) break;
          const n = await this.run('background', async (c) => {
            await c.mailboxOpen(fresh.path, { readOnly: true });
            return backfillSnippetBatch(this.ctx, c, fresh, BACKFILL_BATCH);
          }).catch((e) => {
            this.ctx.log.debug({ folder: f.path, err: String(e?.message ?? e) }, 'snippet backfill stopped');
            return 0;
          });
          if (n === 0) break;
          this.backfilled.set(f.id, (this.backfilled.get(f.id) ?? 0) + n);
        }
        if (this.stopped) return;
      }
    } catch (e) {
      // E.g. the engine is shutting down. The backfill is best effort.
      this.ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'snippet backfill failed');
    } finally {
      this.backfillRunning = false;
    }
  }

  private async syncOthers(): Promise<void> {
    for (const f of this.syncableFolders()) {
      if (this.stopped) return;
      if (f.role === 'inbox' || f.uidvalidity === null) continue;
      await this.syncFolderRow(f, 'background').catch((e) => this.syncFailed(f.path, e));
    }
  }

  /** Sync all folders now (manual refresh / F9). */
  async syncAll(): Promise<void> {
    // Not connected: retryNow() connects, and a new connection syncs every folder by itself.
    if (!this.isReady()) return;
    await this.discoverFolders().catch((e) => this.syncFailed('(folder list)', e));
    for (const f of this.syncableFolders()) {
      if (!this.isReady()) return;
      if (f.role === 'inbox') await this.syncInbox();
      else await this.syncFolderRow(f, 'sync').catch((e) => this.syncFailed(f.path, e));
    }
  }

  syncFolderById(id: FolderId, priority: Priority = 'user'): Promise<void> {
    const row = this.ctx.folders.row(id);
    if (!row || row.account_id !== this.account.id) {
      throw new AppException('NOT_FOUND', 'Folder not found.');
    }
    // Logged here: many callers start a sync in the background and do not look at the result.
    return this.syncFolderRow(row, priority).catch((e) => {
      this.syncFailed(row.path, e);
      throw e;
    });
  }

  /** Coalesces concurrent requests: one run in flight, at most one queued re-run. */
  private syncFolderRow(folder: FolderRow, priority: Priority): Promise<void> {
    // A folder that is created or renamed here but not on the server yet cannot be synced.
    if (this.ctx.pendingOps?.isFolderPending?.(this.account.id, folder.id)) return Promise.resolve();
    const cur = this.inflight.get(folder.id);
    if (cur) {
      cur.rerun = true;
      return cur.promise;
    }
    const entry = { rerun: false, promise: Promise.resolve() };
    const exec = async () => {
      this.beginSync();
      try {
        // Queued changes go first: a sync must not undo them or find the message twice.
        await this.ctx.pendingOps?.barrier(this.account.id).catch((e) =>
          this.ctx.log.warn({ accountId: this.account.id, err: errText(e) }, 'waiting changes were not sent before the sync'),
        );
        do {
          entry.rerun = false;
          const fresh = this.ctx.folders.row(folder.id);
          if (!fresh) return;
          const res = await this.withFolderLock(folder.id, () =>
            this.run(priority, (c) => syncFolder(this.ctx, c, fresh, this.account.syncDays)),
          );
          this.lastSyncAt = this.ctx.now();
          this.loggedSyncErrors.delete(fresh.path);
          if (fresh.role === 'inbox') {
            // New Inbox mail is downloaded in the background; other ticks also let a download that
            // stopped at the cache limit look again.
            if (res.kind === 'incremental') this.prefetcher.noteArrivals(res.added);
            else this.prefetcher.kick();
          }
          // Rules sort the new mail first, so mail that is moved, read or deleted does not notify.
          await this.ctx.rules?.onNewMail(fresh, res).catch((e) =>
            this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'rules failed on new mail'),
          );
          // Choices for single senders: mail that goes straight to Trash does not notify either.
          await this.ctx.senders?.afterSync(fresh, res).catch((e) =>
            this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'the choices for senders failed on new mail'),
          );
          // Mute and "a reply wakes the snoozed conversation" (also before the notification).
          await this.ctx.light?.onNewMail(fresh, res).catch((e) =>
            this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'light features failed on new mail'),
          );
          const fresh2 = newMailToAnnounce(this.ctx, fresh, res);
          // An account hidden from All inboxes sends no new-mail notifications. Read fresh: this.account
          // is a copy that a settings change does not always replace.
          if (fresh2.length > 0 && this.ctx.accounts.get(this.account.id)?.inUnified !== false) {
            this.ctx.hub.emit({
              type: 'notify:newMail',
              accountId: this.account.id,
              messages: fresh2,
              archiveAvailable: !!(
                this.ctx.folders.rowByRole(this.account.id, 'archive') ||
                this.ctx.folders.rowByRole(this.account.id, 'all')
              ),
            });
          }
        } while (entry.rerun && !this.stopped);
      } finally {
        this.inflight.delete(folder.id);
        this.endSync();
      }
    };
    entry.promise = exec();
    this.inflight.set(folder.id, entry);
    return entry.promise;
  }

  private beginSync(): void {
    this.activeSyncs++;
    if (this.state === 'online') this.setState('syncing');
  }
  private endSync(): void {
    this.activeSyncs = Math.max(0, this.activeSyncs - 1);
    if (this.activeSyncs === 0 && this.state === 'syncing') this.setState('online');
    else if (this.activeSyncs === 0)
      this.ctx.hub.emit({ type: 'account:status', status: this.getStatus() });
  }

  private olderRuns = new Map<FolderId, Promise<LoadOlderRes>>();
  private folderLocks = new Map<FolderId, Promise<unknown>>();

  /**
   * One writer per folder at a time: a folder sync and a "load older" never overlap, in either
   * direction. Callers queue in order. The lock is always given back (error, disconnect, shutdown).
   * Duplicate syncs are already merged by `syncFolderRow` and duplicate load-olders by `olderRuns`,
   * so the queue stays short.
   */
  private async withFolderLock<T>(folderId: FolderId, fn: () => Promise<T>): Promise<T> {
    const prev = this.folderLocks.get(folderId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.folderLocks.set(folderId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.folderLocks.get(folderId) === tail) this.folderLocks.delete(folderId);
    }
  }

  /** One "load older" per folder at a time; a second request gets the answer of the running one. */
  loadOlderFor(folderId: FolderId): Promise<LoadOlderRes> {
    const running = this.olderRuns.get(folderId);
    if (running) return running;
    const job = this.withFolderLock(folderId, () =>
      this.run('user', (c) => loadOlder(this.ctx, c, folderId)),
    );
    this.olderRuns.set(folderId, job);
    const done = () => {
      if (this.olderRuns.get(folderId) === job) this.olderRuns.delete(folderId);
    };
    job.then(done, done);
    return job;
  }

  // ---------- folders ----------

  async discoverFolders(): Promise<void> {
    // A folder change from the queue may finish while we read the list: then read it again.
    let entries: Awaited<ReturnType<ImapFlow['list']>> = [];
    for (let i = 0; i < 3; i++) {
      const gen = this.ctx.pendingOps?.folderGen?.(this.account.id) ?? 0;
      const got = await this.run('user', async (c) => ({
        entries: await c.list(),
        prefix: c.namespace?.prefix ?? '',
      }));
      entries = got.entries;
      this.ctx.pendingOps?.rememberNamespace?.(this.account.id, got.prefix);
      if ((this.ctx.pendingOps?.folderGen?.(this.account.id) ?? 0) === gen) break;
    }
    const listedFromServer: ListedFolder[] = entries.map((e) => ({
      path: e.path,
      name: e.name,
      delimiter: e.delimiter || null,
      role: mapRole({ path: e.path, name: e.name, specialUse: e.specialUse }),
      subscribed: e.subscribed !== false,
      selectable: !e.flags.has('\\Noselect') && !e.flags.has('\\NonExistent'),
    }));
    const deduped = dedupeRoles(listedFromServer);
    const listed = this.ctx.pendingOps?.projectFolders?.(this.account.id, deduped) ?? deduped;
    const changed = this.ctx.folders.syncListed(this.account.id, listed);
    if (changed) {
      this.ctx.hub.emit({ type: 'folders:changed', accountId: this.account.id });
      this.ctx.hub.touchCounts();
    }
  }
}
