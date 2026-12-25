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
import { AppException, DISK_FULL_TEXT, makeError } from '../../shared/errors';
import { findProviderByHost } from '../../shared/providers';
import { pendingStatus, type EngineContext } from '../context';
import type { FolderRow, ListedFolder } from '../db/repos/folderRepo';
import {
  createImapClient,
  WorkPool,
  type IdleBudget,
  type Priority,
  type Semaphore,
} from './connectionPool';
import { classifyLoginError, mapNetworkError, type LoginRefusal } from './errors';
import { LoginBudget, type HostBudgets } from './loginBudget';
import { DEFAULT_TIMINGS, stepOf, type ConnTimings, type TimerHandle } from './connTimings';
import { dedupeRoles, mapRole, syncPriority } from './mailboxRoles';
import { backfillSnippetBatch, BACKFILL_BATCH } from './snippets';
import { isNeverSynced } from './findByMessageId';
import { checkUnsyncedFolder, forgetRowsChecked, noteWrongRow, rowsCheckedFor } from './rowCheck';
import { loadOlder, syncFolder } from './syncFolder';
import { GapRunner } from './gapRunner';
import { isWidenPending, pruneToWindow, setWidenPending, widenFolder } from './history';
import { anyNotes, askAgainIn, deliverNews, dueWaits } from './newMail';
import { newMailToAnnounce } from '../notify';
import { backfillThreadIdsBatch, markThreadIdsDone, threadIdsDone } from './threadIds';
import { Prefetcher } from '../messages/prefetch';
import { uploadsTimeMs } from '../uploads';

interface Question {
  /** Silence for this long means that the main connection is dead. */
  limitMs: number;
  /** Then the work connections are most likely dead too. */
  dropWork: boolean;
  /** The line may only be full: see `pingIdle`. */
  maybeFull: boolean;
  /** How long it waits, and how long nothing came on any connection of the account. */
  askedMs: number;
  silentMs: number;
}

export interface SessionShared {
  semaphore: Semaphore;
  idleBudget: IdleBudget;
  /** The PC runs on battery (main tells the engine). The background download then skips the backfill. */
  power: { onBattery: boolean };
  /** Windows says the PC has a network. */
  net: { online: boolean };
  /** Refused logins per server, over all accounts. */
  hosts: HostBudgets;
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

/** Who wants the login: `auto` = the session itself, `user` = Retry or Sync now, `work` = a queued job. */
type LoginBy = 'auto' | 'user' | 'work';

/** No login now, to stay below the limits of the server. Not a failure: try again in `waitMs`. */
class LoginDeferred extends AppException {
  constructor(readonly waitMs: number) {
    super('HOST_UNREACHABLE', 'Letterdock waits a moment before it signs in to this server again.');
  }
}

/** A connection from its first step until the session or the pool has taken it over. */
interface Opening {
  since: number;
  client: ImapFlow | null;
  /** Rejects when the connection is given up; every wait on the way races against it. */
  gaveUp: Promise<never>;
  /** Close it, whatever it waits for. Does nothing once it is over. */
  giveUp(e: Error): void;
  /** Taken over: it is no longer "being opened". */
  finish(): void;
  /** Starts the time limit (after waiting for a free login place). */
  startLimit(): void;
  cancelled: boolean;
}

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
  /**
   * Connections that are being opened, until the INBOX is open or the pool has them: stop() closes
   * them at once, and a new start gives up the old ones.
   */
  private opening = new Set<Opening>();
  /** Changes with every stop(): work of an older run throws its result away. */
  private runId = 0;
  /** Changes with every connect() and stop(): only the newest attempt may change the state. */
  private connectGeneration = 0;
  /** The connection attempt that is running now (0 = none). */
  private attemptRunning = 0;
  private attemptIds = 0;
  private attemptOpening: Opening | null = null;
  private attemptDone: Promise<void> = Promise.resolve();

  private retryTimer: TimerHandle | null = null;
  private retryAt = 0;
  private idleDebounce: TimerHandle | null = null;
  private recheckTimer: TimerHandle | null = null;
  private recheckTries = 0;
  private askAgainTimer: TimerHandle | null = null;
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
  private readonly budget: LoginBudget;
  /** The last refused login and how long nobody may try again after it. */
  private lastRefusal: { at: number; auto: number; user: number; confirm: boolean } | null = null;
  /** The credentials were checked with the server a moment ago: the next login needs no caution. */
  private sure = false;
  /** Counts refused logins; tells a repeated refusal from one that ran at the same time. */
  private refusalSeq = 0;
  /** The sign-in was refused once. Providers do that to good passwords too: try again before asking. */
  private confirming = false;
  /** The account asks the user to sign in again. Slow silent retries go on behind it. */
  private signIn: { state: SignInState; error: AppError } | null = null;
  /**
   * The last login was refused: the work pool must not sign in (its jobs fail at once with this
   * error) until the session's own next try got through.
   */
  private hold: AppError | null = null;
  private networkTries = 0;
  private connectedAt = 0;
  private busyTries = 0;
  private signInTries = 0;

  // Log noise: a problem is logged once, then only when it changes, then when it is over.
  private downSince: number | null = null;
  private loggedFailures = new Set<string>();
  private loggedSyncErrors = new Map<string, string>();

  /** The question to the main connection that waits for its answer. */
  private question: Question | null = null;
  private backfillRunning = false;
  private backfillAgain = false;
  private backfilled = new Map<FolderId, number>();
  private readonly prefetcher: Prefetcher;
  private readonly gaps: GapRunner;
  private readonly t: ConnTimings;

  constructor(
    private readonly ctx: EngineContext,
    private account: Account,
    private readonly shared: SessionShared,
  ) {
    this.t = { ...DEFAULT_TIMINGS, ...ctx.connTimings };
    this.budget = new LoginBudget(ctx.now, this.t.authBudget.ms, this.t.authBudget.max);
    this.gaps = new GapRunner(ctx, {
      folders: () => this.syncableFolders(),
      days: () => this.account.syncDays,
      ready: () => this.isReady(),
      // It never waits for a folder while it holds a connection: a sync that has the folder may need that one.
      step: (id, fn) =>
        this.run('background', async (c) =>
          this.widening || this.folderLocks.has(id) ? 'later' : this.withFolderLock(id, () => fn(c)),
        ).finally(() => this.handOver(id)),
    });
    this.prefetcher = new Prefetcher(ctx, {
      accountId: account.id,
      ready: () => this.isReady(),
      userWorkQueued: () => this.workQueued(),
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
  workQueued(): boolean {
    return (this.pool?.pending('user') ?? 0) + (this.pool?.pending('sync') ?? 0) > 0;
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
      ...pendingStatus(this.ctx, this.account.id),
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
      () => void this.pingIdle(this.t.watchdogTimeoutMs, false),
      this.t.workRest,
      this.t.workKeepMs,
      this.t.backgroundLongMs,
      { ms: this.t.openSilenceMs, endMs: this.t.readSilenceMs, ask: () => void this.pingIdle(this.t.aliveTimeoutMs, true, true) },
    );
    // A login that was refused a moment ago still counts: do not try again too soon.
    const wait = this.loginWait('auto');
    if (wait > 0) return this.defer(wait, 'auto');
    if (this.signIn) this.setState(this.signIn.state, this.signIn.error);
    this.launch('auto');
  }

  async stop(finalState: ConnectionState = 'disabled'): Promise<void> {
    this.stopped = true;
    this.runId++;
    this.connectGeneration++;
    this.attemptRunning = 0;
    this.attemptOpening = null;
    this.prefetcher.stop();
    this.gaps.stop();
    this.clearTimers();
    this.shared.idleBudget.release(this.account.id);
    this.dropIdle();
    for (const o of [...this.opening]) o.giveUp(superseded());
    const pool = this.pool;
    this.pool = null;
    if (finalState === 'offline') this.downSince ??= this.ctx.now();
    this.setState(finalState);
    const closing = Promise.all([this.closing, pool?.close()]);
    this.closing = closing;
    await closing;
  }

  /**
   * New credentials or server settings: forget the refused logins of this account. `verified`: the
   * server has just accepted these credentials, so the next login need not wait for anything.
   */
  resetSignIn(verified: boolean): void {
    this.budget.clear();
    this.sure = verified;
    this.lastRefusal = null;
    this.confirming = false;
    this.signIn = null;
    this.hold = null;
    this.busyTries = 0;
    this.signInTries = 0;
    this.forceTokenRefresh = false;
  }

  private clearTimers(): void {
    for (const t of [this.retryTimer, this.idleDebounce, this.recheckTimer, this.askAgainTimer, this.ticker, this.watchdog]) {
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

  private beginOpening(): Opening {
    let reject!: (e: Error) => void;
    const gaveUp = new Promise<never>((_, no) => (reject = no));
    gaveUp.catch(() => undefined);
    let timer: TimerHandle | null = null;
    const o: Opening = {
      since: this.ctx.now(),
      client: null,
      cancelled: false,
      gaveUp,
      giveUp: (e) => {
        if (!this.opening.has(o)) return;
        o.cancelled = true;
        o.finish();
        if (o.client) closeQuietly(o.client);
        reject(e);
      },
      finish: () => {
        if (timer !== null) this.t.timers.clear(timer);
        timer = null;
        this.opening.delete(o);
      },
      startLimit: () => {
        timer = this.t.timers.set(
          () =>
            o.giveUp(
              Object.assign(new Error('The server did not answer the sign-in in time'), { code: 'CONNECT_TIMEOUT' }),
            ),
          this.t.loginTimeoutMs,
        );
      },
    };
    this.opening.add(o);
    return o;
  }

  /**
   * Open one connection and sign in. Every login of the account goes through here. The caller calls
   * `o.finish()` when it has taken the client over, or `o.giveUp()`.
   */
  private async makeClient(o: Opening, by: LoginBy, autoIdleDelayMs?: number): Promise<ImapFlow> {
    const run = this.runId;
    const release = await this.loginPlace(o, by);
    o.startLimit();
    const force = this.forceTokenRefresh;
    this.forceTokenRefresh = false;
    try {
      // The account and its password as one pair (they may be changing right now).
      const { account, cred } = await Promise.race([this.ctx.signInGate.read(this.account.id, force), o.gaveUp]);
      if (o.cancelled) throw superseded();
      const client = createImapClient(
        account,
        cred,
        this.ctx.log,
        this.ctx.imapTrustedCa,
        autoIdleDelayMs,
        autoIdleDelayMs === undefined ? this.t.workSilenceMs : this.t.idleSilenceMs,
      );
      o.client = client;
      await Promise.race([client.connect(), o.gaveUp]);
      this.sure = false;
      release(false);
      return client;
    } catch (e) {
      if (o.cancelled && !o.client && force) this.forceTokenRefresh = true; // was not used
      const refusal = run === this.runId ? classifyLoginError(e) : null;
      // The local errors of main (no saved password) never reached the server.
      const seen = refusal !== null && !(e instanceof AppException);
      // We stopped listening: with a password that is in doubt, the answer may have been "no".
      const unseen = o.cancelled && o.client !== null && this.lastRefusal !== null;
      if (seen) {
        this.sure = false;
        this.noteRefusal(refusal);
      }
      release((seen && (refusal.kind === 'refused' || refusal.locked === true)) || unseen);
      o.giveUp(e as Error);
      throw e;
    }
  }

  /**
   * Wait until a login may start without breaking the limits of the server, and take a place. Waits
   * only for logins that are running (each has a time limit). When refused logins fill the budget it
   * throws LoginDeferred at once.
   */
  private async loginPlace(o: Opening, by: LoginBy): Promise<(counts: boolean) => void> {
    const host = this.shared.hosts.for(this.account.imap.host);
    while (!this.sure) {
      const wait = this.loginWait(by);
      if (wait > 0) {
        o.finish();
        throw new LoginDeferred(wait);
      }
      const limits = this.limits(by, host);
      if (!this.budget.full(limits.own) && !host.full(limits.host)) break;
      let forget: (() => void)[] = [];
      try {
        await Promise.race([
          new Promise<void>((res) => (forget = [this.budget.onChange(res), host.onChange(res)])),
          o.gaveUp,
        ]);
      } finally {
        for (const f of forget) f();
      }
    }
    this.budget.begin();
    host.begin();
    return (counts) => {
      this.budget.end(counts);
      host.end(counts);
    };
  }

  /**
   * How many refusals a login of this kind may find in the budgets. Queued jobs run in parallel: they
   * leave places for the second try and for the user. An account whose password is in doubt never
   * takes the last place at the server, also not for Retry: the accounts that work need it.
   */
  private limits(by: LoginBy, host: LoginBudget): { own: number; host: number } {
    return {
      own: by === 'work' ? Math.max(1, this.budget.max - 2) : this.budget.max,
      host: this.lastRefusal ? Math.max(1, host.max - 1) : host.max,
    };
  }

  private noteRefusal(r: LoginRefusal): void {
    this.refusalSeq++;
    const counts = r.kind === 'refused' || r.locked === true;
    const gap = counts ? this.t.authGapMs : this.t.busyGapMs;
    const wait = r.waitMs ?? 0;
    this.lastRefusal = {
      at: this.ctx.now(),
      // The server said how long to stay away: nothing automatic comes back sooner.
      auto: Math.max(gap.auto, wait),
      // The user may try sooner, but not within seconds: a locked account needs real distance.
      user: r.locked ? this.t.authGapMs.auto : wait > 0 ? this.t.authGapMs.user : gap.user,
      confirm: r.kind === 'refused',
    };
  }

  /** How long a login must still wait (0 = it may start now). */
  private loginWait(by: LoginBy): number {
    if (this.sure) return 0;
    const now = this.ctx.now();
    const last = this.lastRefusal;
    let at = 0;
    if (last) {
      last.at = Math.min(last.at, now); // the clock was set back: count from now, not from "tomorrow"
      // Refused once, not confirmed yet: the second try may come soon, whoever asks for it.
      const confirm = this.confirming && !this.signIn && last.confirm;
      at = last.at + (confirm ? this.t.authConfirmMs : by === 'user' ? last.user : last.auto);
    }
    const host = this.shared.hosts.for(this.account.imap.host);
    const limits = this.limits(by, host);
    return Math.max(0, Math.max(at, this.budget.freeAt(limits.own), host.freeAt(limits.host)) - now);
  }

  /** The server accepted a login: everything about refused ones is over. */
  private loginAccepted(): void {
    this.budget.clear();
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
    // The planned test login (probe) decides when the pool may go on, so only one login is tried.
    if (this.hold) throw new AppException(this.hold.code, this.hold.message, this.hold);
    const run = this.runId;
    const seq = this.refusalSeq;
    const o = this.beginOpening();
    try {
      const client = await this.makeClient(o, 'work');
      o.finish();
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
      } else if (run === this.runId && !this.signIn && classifyLoginError(e)?.kind === 'refused') {
        // The main connection was lost meanwhile. This was the first refusal: the reconnect is the second try.
        this.confirming = true;
      }
      throw e;
    }
  }

  // ---------- connecting ----------

  /** Try to connect in `delay` ms. Replaces an earlier plan. */
  private plan(delay: number, by: 'auto' | 'user' = 'auto'): void {
    this.cancelPlan();
    this.retryAt = this.ctx.now() + delay;
    this.retryTimer = this.t.timers.set(() => {
      this.retryTimer = null;
      this.launch(by);
    }, delay);
  }

  private cancelPlan(): void {
    if (this.retryTimer !== null) this.t.timers.clear(this.retryTimer);
    this.retryTimer = null;
  }

  /** No login yet, to stay below the limits of the server: say when the next try is. */
  private defer(wait: number, by: 'auto' | 'user'): void {
    this.plan(wait, by);
    if (this.isReady()) return;
    if (this.signIn) this.setState(this.signIn.state, this.signIn.error);
    else this.setState('retrying', this.hold ?? this.error);
  }

  private launch(by: 'auto' | 'user'): void {
    if (this.stopped || this.attemptRunning !== 0) return;
    this.attemptDone = this.attempt(by);
  }

  private async attempt(by: 'auto' | 'user'): Promise<void> {
    if (this.isReady() && this.idleHealthy() && !this.hold) {
      // A work connection got through in the meantime: nothing left to try.
      if (this.needBootstrap) void this.bootstrap(this.connectGeneration);
      return;
    }
    // The plan may be old: other logins (also of other accounts on this server) were refused since.
    const wait = this.loginWait(by);
    if (wait > 0) return this.defer(wait, by);
    if (this.idleHealthy()) await this.probe(by);
    else await this.connect(by);
  }

  /** The attempt is over, or given up for a new one. */
  private endAttempt(id: number): void {
    if (this.attemptRunning !== id) return;
    this.attemptRunning = 0;
    this.attemptOpening = null;
  }

  /**
   * Connections that got no answer for a while are most likely dead (the PC slept, the network was
   * gone): give them up, so that new ones can start now. Returns true when there were any.
   */
  private giveUpOld(): boolean {
    const now = this.ctx.now();
    let any = false;
    for (const o of [...this.opening]) {
      if (now >= o.since && now - o.since < this.t.staleAttemptMs) continue;
      any = true;
      if (o === this.attemptOpening) this.endAttempt(this.attemptRunning);
      o.giveUp(superseded());
    }
    return any;
  }

  /** Open the main connection (INBOX, IDLE). */
  private async connect(by: 'auto' | 'user'): Promise<void> {
    if (this.stopped) return;
    const gen = ++this.connectGeneration;
    const id = (this.attemptRunning = ++this.attemptIds);
    const stale = () => this.stopped || gen !== this.connectGeneration || this.attemptRunning !== id;
    this.dropIdle(); // never two of them
    // While the account asks for a sign-in the retries are silent: the message stays until one works.
    if (this.state !== 'retrying' && !this.signIn) this.setState('connecting');
    const o = (this.attemptOpening = this.beginOpening());
    try {
      const ownIdle = this.shared.idleBudget.tryAcquire(this.account.id);
      // The dedicated INBOX connection should start IDLE almost at once: imapflow's 15 s default
      // would leave a window after every (re)connect where new mail is not pushed.
      const client = await this.makeClient(o, by, ownIdle ? 1000 : undefined);
      if (ownIdle) await Promise.race([client.mailboxOpen('INBOX', { readOnly: true }), o.gaveUp]);
      if (stale()) return o.giveUp(superseded());
      if (!client.usable) throw superseded(); // closed right after opening: no 'close' event will come
      if (ownIdle) {
        this.idleSupported = client.capabilities.has('IDLE');
        this.attachIdle(client);
        this.usesIdle = this.idleSupported;
        if (!this.idleSupported) this.shared.idleBudget.release(this.account.id);
      } else {
        // Over the global IDLE budget: poll through the work pool instead.
        this.usesIdle = false;
        this.pool!.adopt(client);
      }
      o.finish();
    } catch (e) {
      o.giveUp(superseded());
      const old = stale();
      this.endAttempt(id);
      if (!old) this.attemptFailed(e, by);
      return;
    }
    this.endAttempt(id);
    this.connectedAt = this.ctx.now();
    if (!this.idleClient) this.networkTries = 0;
    this.connected();
    this.startTimers();
    void this.afterOnline(gen);
  }

  private attemptFailed(e: unknown, by: 'auto' | 'user'): void {
    if (e instanceof LoginDeferred) this.defer(e.waitMs, by);
    else this.connectFailed(e);
  }

  /**
   * The main connection is fine but a login for the work pool was refused: try one login. The main
   * connection stays up, whatever the answer is.
   */
  private async probe(by: 'auto' | 'user'): Promise<void> {
    const gen = this.connectGeneration;
    const id = (this.attemptRunning = ++this.attemptIds);
    const stale = () => this.stopped || gen !== this.connectGeneration || this.attemptRunning !== id;
    const o = (this.attemptOpening = this.beginOpening());
    let client: ImapFlow;
    try {
      client = await this.makeClient(o, by);
    } catch (e) {
      const old = stale();
      this.endAttempt(id);
      if (!old) this.attemptFailed(e, by);
      return;
    }
    if (stale() || !this.pool) {
      this.endAttempt(id);
      return o.giveUp(superseded());
    }
    this.endAttempt(id);
    this.pool.adopt(client);
    o.finish();
    // The main connection was lost while we signed in (its own plan could not start then): "online"
    // without it would mean no new mail and no polling, so open it now.
    if (!this.idleHealthy()) {
      this.loginAccepted();
      return this.connect(by);
    }
    const wasSignedOut = this.signIn !== null;
    this.connected();
    if (wasSignedOut || this.needBootstrap) return void this.afterOnline(gen);
    // Logins work again: what waited for one goes on (looks into Sent for unclear mail, copies, drafts). After
    // the Inbox, over the same connection: a server that just had too many must not get a second one now.
    void this.syncInbox()
      .then(() => (this.stopped || gen !== this.connectGeneration ? undefined : this.ctx.drafts?.flush(this.account.id)))
      .catch((e) => this.ctx.log.warn({ accountId: this.account.id, err: errText(e) }, 'uploading waiting drafts failed'));
  }

  /** Signed in and ready: clear every problem and say so in the log. */
  private connected(): void {
    this.cancelPlan();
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

  /** See `ConnTimings.openSilenceMs`, `WorkPool.doubt`, `giveUp`, `drop` and `keepForUser`. */
  get openSilenceMs(): number {
    return this.t.openSilenceMs;
  }
  keepForUser(): void {
    this.pool?.keepForUser();
  }
  doubtResting(): void {
    this.pool?.doubt();
  }
  giveUp(client: ImapFlow): void {
    this.pool?.giveUp(client);
  }

  drop(client: ImapFlow): void {
    this.pool?.drop(client);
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
    const age = this.ctx.now() - this.connectedAt; // (negative: the clock was set back)
    if (age >= STABLE_MS || age < 0) this.networkTries = 0;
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
      delay = Math.max(wait, refusal.waitMs ?? 0, this.loginWait('auto'));
      this.hold = err;
    } else if (refusal || err.code === 'OAUTH_REAUTH_REQUIRED') {
      // Microsoft: the access token may simply be stale, so the next try gets a brand-new one.
      this.forceTokenRefresh = oauth;
      const second = this.confirming;
      this.confirming = true;
      // Providers refuse good passwords now and then (seen with Gmail). Only a second refusal in a row
      // asks the user to sign in again (or the first one, when the limits allow no second try soon).
      const soon = Math.max(this.t.authConfirmMs, this.loginWait('auto'));
      if (refusal && !second && !this.signIn && soon <= this.t.confirmMaxMs) {
        delay = soon;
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
      delay = Math.max(delay, this.loginWait('auto'));
      this.hold = err;
    } else {
      this.networkTries++;
      delay = lost && this.networkTries === 1 ? this.t.lostRetryMs : this.t.backoffMs(this.networkTries, this.t.rand);
      // Keep the distance to the last refused login.
      delay = Math.max(delay, this.loginWait('auto'));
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
    const old = this.giveUpOld();
    if (this.isReady() && by !== 'user') void this.checkAlive(by);
    if (this.isReady() && !this.hold) {
      if (old) this.scheduleInboxSync(0); // new mail may have waited for the connection we gave up
      return;
    }
    if (this.attemptRunning !== 0) return;
    const who = by === 'user' ? 'user' : 'auto';
    const wait = this.loginWait(who);
    if (wait > 0) {
      if (this.retryTimer !== null && this.retryAt <= this.ctx.now() + wait) return; // planned sooner
      this.plan(wait, who);
      if (!this.isReady()) {
        this.nextRetryAt = this.retryAt;
        this.refreshStatus();
      }
      return;
    }
    this.cancelPlan();
    this.launch(who);
  }

  /**
   * After sleep or a network change the sockets may be dead without knowing it. Ask the server; no
   * answer in time means: replace the connections now, not after the 5 minute socket timeout.
   */
  private async checkAlive(by: RetryReason): Promise<void> {
    this.pool?.dropIdle();
    if (!this.idleClient) {
      if (by === 'resume') this.pool?.dropAll(); // only work connections: open them again when needed
      return;
    }
    await this.pingIdle(this.t.aliveTimeoutMs, true);
  }

  /**
   * Ask the main connection for a sign of life; without one it is replaced. `dropWork`: running work
   * connections are most likely dead too (after sleep). Otherwise they have their own silence limit.
   * `maybeFull`: the user waits, and that alone does not mean that the line is dead. When something fills the upload
   * line, the question waits behind it. So every byte that comes on any connection counts as a sign of life, and
   * what is uploaded here gets the time that it may need. All together never longer than `watchdogTimeoutMs`.
   */
  private async pingIdle(limitMs: number, dropWork: boolean, maybeFull = false): Promise<void> {
    const c = this.idleClient;
    if (!c) return;
    if (this.question) {
      // It was asked already, and that answer counts for both. The one who has less time decides.
      const q = this.question;
      if (!dropWork) return;
      q.maybeFull = maybeFull && (q.maybeFull || !q.dropWork);
      q.dropWork = true;
      q.limitMs = Math.min(limitMs, q.limitMs);
      if (!maybeFull) q.askedMs = 0; // (it was asked before the sleep)
      return;
    }
    const q: Question = { limitMs, dropWork, maybeFull, askedMs: 0, silentMs: 0 };
    this.question = q;
    let timer: TimerHandle | null = null;
    let lineWorks = false;
    try {
      await Promise.race([
        c.noop(),
        new Promise((_, reject) => {
          const every = Math.min(limitMs, this.t.aliveTimeoutMs) / 10;
          const received = () => new Map([c, ...(this.pool?.clients() ?? [])].map((x) => [x, x.stats?.().received ?? 0]));
          let before = received();
          let uploadMs = 0;
          const look = () => {
            const now = received();
            const came = [...now].some(([x, bytes]) => bytes > (before.get(x) ?? 0));
            before = now;
            q.askedMs += every;
            q.silentMs = came ? 0 : q.silentMs + every;
            uploadMs = Math.max(uploadMs, uploadsTimeMs()); // (when it is done, its last part may still be on the way)
            const most = Math.max(q.limitMs, this.t.watchdogTimeoutMs);
            const dead = q.maybeFull ? q.silentMs >= Math.min(q.limitMs + uploadMs, most) : q.askedMs >= q.limitMs;
            if (!dead && q.askedMs < most) return void (timer = this.t.timers.set(look, every));
            lineWorks = !dead;
            reject(new Error('no answer'));
          };
          timer = this.t.timers.set(look, every);
        }),
      ]);
    } catch {
      if (this.idleClient === c) {
        if (q.dropWork && !lineWorks) this.pool?.dropAll();
        this.idleLost(c);
      }
    } finally {
      if (timer !== null) this.t.timers.clear(timer);
      this.question = null;
    }
  }

  /**
   * A read that the user waits for. When its connection is lost in the middle, it is done once more. Never for a
   * change on the server (a move, a delete, an upload): it may have worked, and only its owner can find that out.
   * A connection that gives nothing for `readSilenceMs` is ended here, so it counts as lost. (Not both at the same
   * time: a read stores what it gets, and a folder has one writer.) The second time there is no limit but the usual one.
   */
  private readonly lost = Symbol('lost');
  async read<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    let lost = false;
    const once = async (c: ImapFlow): Promise<T | symbol> => {
      const end = this.whenQuiet(c, () => {
        this.pool?.doubt();
        this.pool?.giveUp(c);
      });
      try {
        const got = await fn(c);
        lost = !c.usable; // (some commands answer "nothing" then, instead of an error)
        return lost ? this.lost : got;
      } catch (e) {
        lost = !c.usable;
        throw e;
      } finally {
        end();
      }
    };
    const got = await this.run('user', once).catch((e: unknown) => {
      if (!lost || this.stopped) throw e;
      return this.lost;
    });
    return got === this.lost ? this.run('user', fn) : (got as T);
  }

  /** Calls `fn` when this connection gives nothing for `readSilenceMs`. Returns the end of the watch. */
  private whenQuiet(c: ImapFlow, fn: () => void): () => void {
    const every = this.t.readSilenceMs / 20;
    let bytes = c.stats().received;
    let looks = 0; // (not the clock: after a long pause of the PC or the engine, the data is still to be read)
    const timer = setInterval(() => {
      const now = c.stats().received;
      looks = now === bytes ? looks + 1 : 0;
      bytes = now;
      if (looks < 20) return;
      clearInterval(timer);
      this.ctx.log.info({ accountId: this.account.id }, 'a connection gave nothing for a long time; reading again over another one');
      fn();
    }, every);
    return () => clearInterval(timer);
  }

  /**
   * Run a job on the work pool. While the account connects, the job waits for the result of that. The same when the
   * line turned out to be dead while a job of the user still waited for its turn: nothing of it was done yet.
   */
  async run<T>(priority: Priority, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const ready = this.isReady();
    let begun = false;
    const job = (c: ImapFlow) => {
      begun = true;
      return fn(c);
    };
    return this.runOnce(priority, job).catch((e: unknown) => {
      if (priority !== 'user' || begun || !ready || this.isReady() || this.stopped) throw e;
      return this.runOnce(priority, job);
    });
  }

  private async runOnce<T>(priority: Priority, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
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
      every(this.t.watchdogMs, 'watchdog', () => void this.pingIdle(this.t.watchdogTimeoutMs, false));
    }
  }

  private tick(): void {
    if (!this.isReady()) return;
    const now = this.ctx.now();
    // The clock was set back: count from now, or the next poll would be hours away.
    this.lastInboxPoll = Math.min(this.lastInboxPoll, now);
    this.lastOtherPoll = Math.min(this.lastOtherPoll, now);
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

  /** The server refused new mail: sync those folders again soon, then less and less often. */
  private planAskAgain(): void {
    if (this.stopped) return;
    const { recheckMs, timers } = this.t;
    const waits = (anyNotes(this.ctx) ? this.syncableFolders() : [])
      .map((f) => askAgainIn(this.ctx, f.id, recheckMs[0]!, recheckMs.at(-1)!))
      .filter((ms) => ms !== null);
    if (this.askAgainTimer !== null) timers.clear(this.askAgainTimer);
    this.askAgainTimer = null;
    if (waits.length === 0) return;
    this.askAgainTimer = timers.set(() => {
      this.askAgainTimer = null;
      if (!this.isReady()) return; // (the next connection syncs every folder)
      const due = this.syncableFolders().filter((f) => dueWaits(this.ctx, f.id, Infinity).length > 0);
      if (due.length === 0) this.planAskAgain();
      for (const f of due) {
        if (f.role === 'inbox') void this.syncInbox();
        else void this.syncFolderRow(f, 'background').catch((e) => this.syncFailed(f.path, e));
      }
    }, Math.min(...waits));
  }

  /** Rules, light features and the notification for new mail that was stored, also by a sync that broke off. */
  private async handOver(folderId: FolderId): Promise<void> {
    if (this.stopped) return; // the next start does it
    await deliverNews(this.ctx, folderId).catch((e) =>
      this.ctx.log.warn({ folderId, err: errText(e) }, 'new mail was stored but not announced yet; trying again at the next sync'),
    );
  }

  /**
   * A sync did not work. Logged once per folder and reason (a repeat goes to debug), and only when the
   * connection is up: a sync that fails because we are offline is no news.
   */
  private syncFailed(folder: string, e: unknown): void {
    const { code, message } = mapNetworkError(e);
    if (message === DISK_FULL_TEXT) {
      this.ctx.diskFull = true;
      this.ctx.hub.emit({ type: 'disk:full' });
    }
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
    this.gaps.start();
    void this.checkUnsynced(stale);
  }

  /** Folders that are never synced can hold rows too (mail found by a search, pinned): are they still there? */
  private async checkUnsynced(stale: () => boolean): Promise<void> {
    const synced = new Set(this.syncableFolders().map((f) => f.id));
    for (const f of this.ctx.folders.rowsForAccount(this.account.id)) {
      if (stale()) return;
      if (synced.has(f.id) || f.selectable !== 1 || f.uidnext !== null) continue;
      if (this.ctx.pendingOps?.isFolderPending?.(this.account.id, f.id) || this.ctx.messages.minUid(f.id) === null) continue;
      if (rowsCheckedFor(this.ctx, f.id) !== null) continue;
      await this.withFolderLock(f.id, async () => {
        // (A newer connection may have done it while this one waited.)
        if (!stale() && rowsCheckedFor(this.ctx, f.id) === null) await this.run('background', (c) => checkUnsyncedFolder(this.ctx, c, f));
      }).catch((e) =>
        this.syncFailed(f.path, e),
      );
    }
  }

  private threadIdsRunning = false;
  private threadIdsUnsupported = false;
  private threadIdsAgain = false;

  /**
   * Gmail tells which messages belong to one conversation. Rows stored before we asked for that get
   * it now, folder by folder, on the lowest-priority lane. Once per folder (kv marker).
   */
  private async backfillThreadIds(): Promise<void> {
    if (this.stopped || this.threadIdsUnsupported) return;
    if (this.threadIdsRunning) {
      this.threadIdsAgain = true; // it may be ending right now, together with the old connection
      return;
    }
    this.threadIdsRunning = true;
    try {
      for (const f of this.syncableFolders()) {
        if (f.uidvalidity === null || f.uidnext === null || threadIdsDone(this.ctx, f)) continue;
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
      if (this.threadIdsAgain) {
        this.threadIdsAgain = false;
        void this.backfillThreadIds();
      }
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
          let failed: unknown = null;
          for (const f of this.syncableFolders()) {
            if (cancelled()) return;
            const fresh = this.ctx.folders.row(f.id);
            if (!fresh || fresh.uidvalidity === null) continue;
            await this.run('sync', (c) =>
              widenFolder(this.ctx, c, fresh, this.account.syncDays, cancelled),
            ).catch((e) => {
              if (!this.isReady()) throw e;
              failed ??= e; // the other folders do not wait for this one
            });
          }
          if (cancelled()) return;
          if (failed) throw failed;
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

  /** Empty snippets came up later. Before the first sync there is nothing to do: the backfill runs after it. */
  readSnippetsAgain(): void {
    if (this.backfillRunning) this.backfillAgain = true;
    else if (this.isReady() && !this.needBootstrap) void this.backfillSnippets();
  }

  /**
   * Fill list snippets for rows synced before snippets existed. Runs on the lowest-priority lane in
   * small batches, so user actions and sync always go first. Bounded per folder and per session.
   */
  private async backfillSnippets(): Promise<void> {
    if (this.stopped) return;
    if (this.backfillRunning) {
      this.backfillAgain = true;
      return;
    }
    this.backfillRunning = true;
    try {
      for (const f of this.syncableFolders()) {
        // Only folders that finished their first sync.
        if (f.uidvalidity === null || f.uidnext === null) continue;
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
      this.ctx.messages.tidySnippetsToReadAgain();
    } catch (e) {
      // E.g. the engine is shutting down. The backfill is best effort.
      this.ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'snippet backfill failed');
    } finally {
      this.backfillRunning = false;
      if (this.backfillAgain) {
        this.backfillAgain = false;
        void this.backfillSnippets();
      }
    }
    if (this.backfillAgain && !this.stopped) {
      this.backfillAgain = false;
      await this.backfillSnippets();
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

  /** Somebody saw that a row of this folder has the number of another mail. The repair runs by itself: do not wait for it. */
  repairFolder(id: FolderId, uids: readonly number[]): void {
    const row = this.ctx.folders.row(id);
    if (!row || row.account_id !== this.account.id || this.stopped) return;
    const synced = !isNeverSynced(this.ctx, row);
    if (synced) noteWrongRow(this.ctx, row, uids);
    else forgetRowsChecked(this.ctx, id);
    // (Not inside of the job that found it: that one holds a connection.)
    setImmediate(() => {
      if (this.stopped || !this.isReady()) return; // (the next connection syncs every folder)
      if (synced) void this.syncFolderRow(row, 'sync').catch((e) => this.syncFailed(row.path, e));
      else void this.checkUnsynced(() => this.stopped);
    });
  }

  /** Folder -> what its first sync stored, until one gets to its end. */
  private firstSyncs = new Map<FolderId, Set<number>>();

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
          const stored = this.firstSyncs.get(fresh.id) ?? new Set<number>();
          this.firstSyncs.set(fresh.id, stored);
          let brokeOff = false;
          const sync = (c: ImapFlow) => {
            brokeOff ||= stored.size > 0;
            return syncFolder(this.ctx, c, fresh, this.account.syncDays, stored);
          };
          const res = await this.withFolderLock(folder.id, () => (priority === 'user' ? this.read(sync) : this.run(priority, sync))).catch(async (e) => {
            await this.handOver(fresh.id);
            throw e;
          });
          this.firstSyncs.delete(fresh.id);
          // A first sync reads previews only for mail that is new to it, not for what an earlier try has stored.
          if (brokeOff) void this.backfillSnippets();
          this.lastSyncAt = this.ctx.now();
          // (Without new mail: the try before may have saved all of it and then failed.)
          if (this.ctx.diskFull !== false && (res.added.length > 0 || this.loggedSyncErrors.get(fresh.path) === 'DB_ERROR')) {
            this.ctx.diskFull = false;
            this.ctx.hub.emit({ type: 'disk:room' });
          }
          this.loggedSyncErrors.delete(fresh.path);
          this.gaps.synced(fresh.id);
          if (fresh.role === 'inbox') {
            // New Inbox mail is downloaded in the background; other ticks also let a download that
            // stopped at the cache limit look again.
            if (res.kind === 'incremental') this.prefetcher.noteArrivals(res.added);
            else this.prefetcher.kick();
          } else if (fresh.role === 'sent') {
            // The same for Sent: mail that was just sent (here or elsewhere) opens at once.
            if (res.kind === 'incremental') this.prefetcher.noteArrivals(res.added);
            else if (res.kind !== 'unchanged') this.prefetcher.kick();
          }
          if (res.kind === 'initial') {
            // Muted conversations get their mark; and from now on, new mail is announced.
            await this.ctx.light?.onNewMail(fresh, res).catch((e) =>
              this.ctx.log.warn({ err: errText(e) }, 'light features failed on new mail'),
            );
            newMailToAnnounce(this.ctx, fresh, res);
          }
          await this.handOver(fresh.id);
          // (New mail went through the choices for senders there. This is the first look at the whole Inbox.)
          await this.ctx.senders?.afterSync(fresh, { added: res.kind === 'initial' ? res.added : [] }).catch((e) =>
            this.ctx.log.warn({ err: errText(e) }, 'the choices for senders failed after a sync'),
          );
        } while (entry.rerun && !this.stopped);
      } finally {
        this.inflight.delete(folder.id);
        this.endSync();
        this.planAskAgain();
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
      this.read((c) => loadOlder(this.ctx, c, folderId)),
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
    // A folder change from the queue may finish while we read the list: then read it again. An old list is never used
    // (a folder that was just made would go away here). Every new round needs a change that finished, so this ends.
    let entries: Awaited<ReturnType<ImapFlow['list']>>;
    for (;;) {
      const gen = this.ctx.pendingOps?.folderGen?.(this.account.id) ?? 0;
      const got = await this.read(async (c) => ({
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
    const have = new Set(listed.map((l) => l.path));
    const gone = this.ctx.folders.rowsForAccount(this.account.id).filter((r) => !have.has(r.path));
    if (gone.length > 0) this.ctx.pendingOps?.foldersGone?.(this.account.id, gone);
    const changed = this.ctx.folders.syncListed(this.account.id, listed);
    if (changed) {
      this.ctx.hub.emit({ type: 'folders:changed', accountId: this.account.id });
      this.ctx.hub.touchCounts();
    }
  }
}
