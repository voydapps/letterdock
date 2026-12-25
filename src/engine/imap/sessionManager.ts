import type { Account, AccountStatus } from '../../shared/ipc';
import { AppException } from '../../shared/errors';
import { pendingStatus, type EngineContext } from '../context';
import { AccountSession, type RetryReason, type SessionShared } from './accountSession';
import { IdleBudget, Semaphore } from './connectionPool';
import { HostBudgets } from './loginBudget';
import { DEFAULT_TIMINGS, type ConnTimings, type TimerHandle } from './connTimings';

const MAX_TOTAL_IDLE = 40; // "maxTotalConnections" in ARCHITECTURE 5.4 (IDLE slots)
const MAX_CONCURRENT_WORK = 12;
/** Of these, only for what a user waits for: work of many accounts at once must not hold up a click. */
const WORK_FOR_USER = 2;

export class SessionManager {
  private sessions = new Map<string, AccountSession>();
  private readonly shared: SessionShared;
  /** Accounts that wait for their turn to connect, and what to do then. */
  private turns = new Map<string, { timer: TimerHandle; fn: (s: AccountSession) => void }>();
  private readonly t: ConnTimings;
  /** The app closes: nothing may connect any more, whatever event still comes in. */
  private closed = false;

  /** `online`: what Windows says about the network when the engine starts. */
  constructor(
    private readonly ctx: EngineContext,
    online = true,
  ) {
    this.t = { ...DEFAULT_TIMINGS, ...ctx.connTimings };
    this.shared = {
      semaphore: new Semaphore(MAX_CONCURRENT_WORK, WORK_FOR_USER),
      idleBudget: new IdleBudget(MAX_TOTAL_IDLE),
      power: { onBattery: false },
      net: { online },
      hosts: new HostBudgets(ctx.now, this.t.authBudget),
    };
  }

  /** Start every enabled account, one shortly after the other. */
  startAll(): void {
    const online = this.shared.net.online;
    for (const a of this.ctx.accounts.list()) {
      const s = this.ensure(a);
      if (a.enabled && !online) void s.stop('offline');
    }
    if (online) this.inTurn((s) => s.start());
    else this.ctx.log.info('no network at start; the accounts connect when it is back');
  }

  /**
   * Do something with every enabled account, spread out a little so that not all of them sign in at
   * the same moment (many can be at the same provider). An account that still waits for an earlier
   * turn does both things when its new turn comes.
   */
  private inTurn(fn: (s: AccountSession) => void): void {
    if (this.closed) return;
    let i = 0;
    for (const s of [...this.sessions.values()]) {
      if (!this.enabled(s)) continue;
      const waiting = this.turns.get(s.id);
      if (waiting) this.t.timers.clear(waiting.timer);
      this.turns.delete(s.id);
      const todo = waiting
        ? (x: AccountSession) => {
            waiting.fn(x);
            fn(x);
          }
        : fn;
      if (i === 0) todo(s);
      else {
        const go = () => {
          this.turns.delete(s.id);
          // The account may have been removed or switched off while it waited.
          if (this.sessions.get(s.id) === s && this.enabled(s)) todo(s);
        };
        const timer = this.t.timers.set(go, i * this.t.staggerMs + this.t.rand() * this.t.jitterMs);
        this.turns.set(s.id, { timer, fn: todo });
      }
      i++;
    }
  }

  private cancelTurns(): void {
    for (const w of this.turns.values()) this.t.timers.clear(w.timer);
    this.turns.clear();
  }

  private enabled(s: AccountSession): boolean {
    return this.ctx.accounts.get(s.id)?.enabled === true;
  }

  private ensure(a: Account): AccountSession {
    let s = this.sessions.get(a.id);
    if (!s) {
      s = new AccountSession(this.ctx, a, this.shared);
      this.sessions.set(a.id, s);
    } else {
      s.setAccount(a);
    }
    return s;
  }

  get(accountId: string): AccountSession {
    const s = this.sessions.get(accountId);
    if (!s) throw new AppException('NOT_FOUND', 'Account not found.');
    return s;
  }

  has(accountId: string): boolean {
    return this.sessions.has(accountId);
  }

  addAndStart(a: Account): void {
    const s = this.ensure(a);
    if (!a.enabled || this.closed) return;
    s.resetSignIn(true); // accounts.add has just signed in with this password
    if (this.shared.net.online) s.start();
    else void s.stop('offline');
  }

  /** Apply an account edit (server, user name, password, on/off): connect again from a clean state. */
  async applyUpdate(a: Account, verified = false): Promise<void> {
    const s = this.ensure(a);
    s.resetSignIn(verified);
    await s.stop(!a.enabled ? 'disabled' : this.shared.net.online ? 'connecting' : 'offline');
    // Things may have changed while the old connections closed: look at the account as it is now.
    if (this.closed || this.sessions.get(a.id) !== s) return;
    if (this.shared.net.online && this.enabled(s)) s.start();
  }

  /** Take over an edited account without touching its connection. */
  updateAccount(a: Account): void {
    this.ensure(a);
  }

  /** Connect again. `verified`: with credentials that were just accepted (new password, Microsoft sign-in). */
  async restart(accountId: string, verified = true): Promise<void> {
    const a = this.ctx.accounts.get(accountId);
    if (a) await this.applyUpdate(a, verified);
  }

  async remove(accountId: string): Promise<void> {
    const s = this.sessions.get(accountId);
    if (!s) return;
    // Out of the list first, so nothing can start it again while its connections close.
    this.sessions.delete(accountId);
    await s.stop('disabled');
  }

  /** A password the user typed was refused (add account, new password): the server counted that too. */
  noteRefusedTest(host: string): void {
    this.shared.hosts.for(host).addTyped();
  }

  statuses(): AccountStatus[] {
    return this.ctx.accounts.list().map((a) => {
      const s = this.sessions.get(a.id);
      return (
        s?.getStatus() ?? {
          accountId: a.id,
          state: a.enabled ? 'connecting' : 'disabled',
          lastSyncAt: null,
          error: null,
          nextRetryAt: null,
          ...pendingStatus(this.ctx, a.id),
        }
      );
    });
  }

  /**
   * The renderer and main report the network (ARCHITECTURE 5.4). Both may report the same change, and
   * "online" may come without an "offline" before it: every "online" ends the waiting of accounts that
   * are not connected.
   */
  async setOnline(online: boolean): Promise<void> {
    const changed = online !== this.shared.net.online;
    this.shared.net.online = online;
    if (changed) this.ctx.log.info({ online }, online ? 'network is back' : 'network is gone');
    if (online) {
      this.retryNow('network');
      return;
    }
    if (!changed) return;
    this.cancelTurns();
    // All at once: stop() takes effect immediately, only closing the sockets takes time. So an
    // "online" that arrives meanwhile finds every session stopped and can start it.
    await Promise.all(
      [...this.sessions.values()].filter((s) => this.enabled(s)).map((s) => s.stop('offline')),
    );
  }

  /**
   * Stop waiting and connect now: all accounts, or one. The user may try even when Windows says there
   * is no network (that is sometimes wrong); the other reasons wait for the network.
   */
  retryNow(by: RetryReason, accountId?: string): void {
    if (this.closed || (by !== 'user' && !this.shared.net.online)) return;
    const wake = (s: AccountSession) => {
      s.start(); // does nothing when it runs already
      s.retryNow(by);
    };
    if (accountId === undefined) return this.inTurn(wake);
    const s = this.get(accountId);
    if (this.enabled(s)) wake(s);
  }

  /** Main reports the power source. On battery the background download skips the backfill. */
  setOnBattery(onBattery: boolean): void {
    if (this.shared.power.onBattery === onBattery) return;
    this.shared.power.onBattery = onBattery;
    for (const s of this.sessions.values()) s.prefetchPowerChanged();
  }

  get onBattery(): boolean {
    return this.shared.power.onBattery;
  }

  /** The user, or a sync, waits for an answer of a server. */
  workQueued(): boolean {
    for (const s of this.sessions.values()) if (s.workQueued()) return true;
    return false;
  }

  /** The setting `prefetchDays` changed (read live from the settings): a bigger window starts at once. */
  prefetchSettingsChanged(): void {
    for (const s of this.sessions.values()) s.prefetchSettingsChanged();
  }

  /** Some list snippets are to be read again, and the backfill may have run already (SnippetRepair): read them now. */
  readSnippetsAgain(): void {
    for (const s of this.sessions.values()) s.readSnippetsAgain();
  }

  /** Test hook: start every account's background download without the start delay. */
  prefetchNow(): void {
    for (const s of this.sessions.values()) s.prefetchNow();
  }

  async syncAll(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map((s) =>
        s.syncAll().catch((e) =>
          this.ctx.log.warn({ accountId: s.id, err: String((e as Error)?.message ?? e) }, 'checking for mail failed'),
        ),
      ),
    );
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.cancelTurns();
    await Promise.all([...this.sessions.values()].map((s) => s.stop('disabled')));
  }
}
