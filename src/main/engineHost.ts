// Forks and supervises the engine utility process (ARCHITECTURE section 2).
import { utilityProcess, type UtilityProcess } from 'electron';
import type { AppEvent } from '../shared/ipc';
import { makeError, STILL_PREPARING, toAppError } from '../shared/errors';
import type { DbProblem, DbRecovery, DbRepairSummary, EngineInit, EngineInitResult } from '../shared/internal';
import { RpcPeer, type WireMessage } from '../shared/rpcPeer';
import { JobWatch } from './jobWatch';
import { EngineWatchdog, type WatchdogTimers } from './engineWatchdog';
import type { Logger } from './logger';

/** What the user chose when the mail database cannot be used. */
export type DbDecision = { action: 'retry' } | { action: 'recover'; recovery: DbRecovery } | { action: 'quit' } | { action: 'later' };

export interface EngineHostOptions {
  entry: string;
  buildInit: () => EngineInit;
  onEvent: (e: AppEvent) => void;
  /** Requests initiated by the engine (secrets). */
  handleEngineRequest: (channel: string, payload: unknown) => Promise<unknown>;
  onFatal: () => void;
  /**
   * The mail database cannot be used. `running`: the engine still works (damage found while running).
   * For 'quit' the callback closes the app itself.
   */
  onDbProblem: (problem: DbProblem, running: boolean) => Promise<DbDecision>;
  /** Starting takes unusually long. `done` fires when it is over, so a dialog can close itself. */
  onSlowStart?: (done: AbortSignal) => void;
  onRepaired?: (summary: DbRepairSummary) => void;
  /** Restart an engine that does not answer. Off in development (a debugger stops the engine too). */
  watchdog?: boolean;
  log: Logger;
  /** Test-only. */
  watchdogClock?: { now: () => number; timers: WatchdogTimers };
}

const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60_000;
export const SLOW_START_MS = 30_000;
/** After a kill the process must be gone (its files are free) before the next one starts. */
const EXIT_WAIT_MS = 10_000;
const REPAIR_FINISH_MS = 5000;

/** The problem inside the error of a failed start (see engine/index.ts). */
function problemFrom(e: unknown): DbProblem {
  const err = toAppError(e);
  try {
    const p = JSON.parse(err.details ?? '') as DbProblem;
    if (typeof p.kind === 'string') return p;
  } catch {
    /* another kind of error */
  }
  return { kind: 'other', detail: err.details ?? err.message };
}

/** Not INTERNAL: a window that still asks for something while the app closes is no problem to report. */
const closingError = () => makeError('CANCELLED', 'Letterdock is closing.');

export class EngineHost {
  private child: UtilityProcess | null = null;
  private peer: RpcPeer | null = null;
  private ready: Promise<void> = Promise.resolve();
  private restarts: number[] = [];
  private stopping = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly jobs = new JobWatch();
  /** The engine was up at least once in this run. */
  private wasUp = false;
  /** The engine of this moment has answered its start. */
  private up = false;
  /** A question about the database is on screen. */
  private asking = false;
  /** The engine could not start while a question was on screen. */
  private missed: DbProblem | null = null;
  private closing: Promise<void> | null = null;
  private readonly watchdog: EngineWatchdog;

  constructor(private readonly opts: EngineHostOptions) {
    this.watchdog = new EngineWatchdog({
      ping: () => this.peer?.request('engine.ping') ?? Promise.resolve(),
      onHang: (silentMs) => this.restartHung(silentMs),
      ...opts.watchdogClock,
    });
  }

  start(): void {
    this.spawn(false);
  }

  /** The PC woke up: the time asleep is not silence of the engine. */
  resumed(): void {
    this.watchdog.reset();
  }

  private spawn(isRestart: boolean, recovery?: DbRecovery): void {
    const child = utilityProcess.fork(this.opts.entry, [], { serviceName: 'mail-engine' });
    this.child = child;
    this.up = false;
    const peer = new RpcPeer(
      (msg) => child.postMessage(msg),
      (ch, p) => this.fromEngine(child, ch, p),
      // While it closes the windows are hidden already: nothing to refresh, nothing to ask.
      (e) => {
        this.jobs.event(e);
        if (!this.stopping) this.opts.onEvent(e);
      },
    );
    this.peer = peer;
    child.on('message', (msg: WireMessage) => peer.handleMessage(msg));
    child.on('exit', (code) => this.onExit(child, peer, code));

    let open!: () => void;
    let refuse!: (e: unknown) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      open = resolve;
      refuse = reject;
    });
    this.ready.catch(() => undefined);
    // A slow start is not a failed one: a database update may take minutes and must not be cut off. But
    // nobody waits longer than this for an answer; the windows load again when the engine is up.
    let late = false;
    const done = new AbortController();
    const slow = setTimeout(() => {
      if (this.stopping) return;
      late = true;
      this.opts.log.warn('the engine needs long to start');
      refuse(makeError('INTERNAL', 'Letterdock is still preparing your mail. Try again in a moment.', { retryable: true, details: STILL_PREPARING }));
      this.opts.onSlowStart?.(done.signal);
    }, SLOW_START_MS);
    const over = (): void => {
      clearTimeout(slow);
      done.abort();
    };
    peer.request<EngineInitResult | undefined>('engine.init', { ...this.opts.buildInit(), ...(recovery ? { recovery } : {}) }).then(
      (res) => {
        over();
        if (child !== this.child) return;
        this.wasUp = true;
        this.up = true;
        this.missed = null;
        if (late) this.ready = Promise.resolve();
        open();
        if (this.opts.watchdog && !this.stopping) this.watchdog.start();
        if (isRestart || late) this.opts.onEvent({ type: 'engine:restarted' });
        if (res?.repaired) this.opts.onRepaired?.(res.repaired);
      },
      (e) => {
        over();
        refuse(e);
        if (child !== this.child || this.stopping) return; // the process died: onExit deals with it
        const problem = problemFrom(e);
        this.opts.log.error({ problem }, 'engine init failed');
        void this.askAboutDb(problem, false);
      },
    );
  }

  private async fromEngine(child: UtilityProcess, channel: string, payload: unknown): Promise<unknown> {
    if (channel === 'engine.longTask') {
      if (child === this.child) this.watchdog.longTask((payload as { running: boolean }).running);
      return undefined;
    }
    if (channel === 'engine.dbProblem') {
      if (child === this.child) void this.askAboutDb(payload as DbProblem, true);
      return undefined;
    }
    return this.opts.handleEngineRequest(channel, payload);
  }

  /** Ask the user, then start the engine again the way they chose. */
  private async askAboutDb(problem: DbProblem, running: boolean): Promise<void> {
    if (this.stopping) return;
    if (this.asking) {
      if (!running) this.missed = problem;
      return;
    }
    this.asking = true;
    let next: DbProblem | null = null;
    try {
      // An engine that could not start is of no use, and it may hold the file.
      if (!running) await this.killAndWait();
      const d = await this.opts.onDbProblem(problem, running);
      if (d.action === 'later' && !this.up) next = this.missed;
      this.missed = null;
      if (this.stopping || d.action === 'quit' || d.action === 'later') return;
      if (running) {
        await this.finishWork();
        await this.killAndWait();
      }
      if (this.stopping) return;
      this.spawn(true, d.action === 'recover' ? d.recovery : undefined);
    } finally {
      this.asking = false;
      // "Later" was meant for an engine that works. Without one there is no later: ask what to do now.
      if (next) void this.askAboutDb(next, false);
    }
  }

  /** Before a repair: let a message that is being sent right now finish, so it is not left unclear. */
  private async finishWork(): Promise<void> {
    const peer = this.peer;
    if (!peer) return;
    this.watchdog.stop();
    await peer.request('engine.shutdown', { limitMs: REPAIR_FINISH_MS }, REPAIR_FINISH_MS + 1500).catch((e) =>
      this.opts.log.warn({ err: toAppError(e) }, 'the engine did not finish its work before the repair'),
    );
  }

  /** Stop the engine without the automatic restart, and wait until the process is gone. */
  private async killAndWait(): Promise<void> {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.watchdog.stop();
    const child = this.child;
    const peer = this.peer;
    this.up = false;
    this.child = null;
    this.peer = null;
    this.ready = Promise.reject(makeError('INTERNAL', 'The mail database is not ready yet.', { retryable: true }));
    this.ready.catch(() => undefined);
    const cut = this.jobs.engineStopped();
    if (!this.stopping) for (const e of cut) this.opts.onEvent(e);
    peer?.failAll(makeError('INTERNAL', 'The mail engine stopped. Restarting.', { retryable: true }));
    if (!child) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, EXIT_WAIT_MS);
      child.on('exit', () => {
        clearTimeout(t);
        resolve();
      });
      child.kill();
    });
  }

  private restartHung(silentMs: number): void {
    const child = this.child;
    const peer = this.peer;
    if (!child || !peer || this.stopping) return;
    this.opts.log.error({ silentMs }, 'the engine did not answer; restarting it');
    child.kill();
    // Normally the 'exit' event follows at once and restarts the engine.
    setTimeout(() => this.onExit(child, peer, -1), EXIT_WAIT_MS).unref?.();
  }

  private onExit(child: UtilityProcess, peer: RpcPeer, code: number): void {
    if (child !== this.child) return;
    const cut = this.jobs.engineStopped();
    this.watchdog.stop();
    peer.failAll(
      this.stopping
        ? closingError()
        : makeError('INTERNAL', 'The mail engine stopped. Restarting.', { retryable: true }),
    );
    this.up = false;
    this.child = null;
    this.peer = null;
    if (this.stopping) return;
    this.opts.log.error({ code }, 'engine exited unexpectedly');
    for (const e of cut) this.opts.onEvent(e);
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restarts.length >= MAX_RESTARTS) {
      if (this.wasUp) this.opts.onFatal();
      else {
        // It never came up: most likely the database stops it. Offer the repair instead of a dead app.
        this.restarts = [];
        void this.askAboutDb({ kind: 'other', detail: `The mail engine stops while it starts (code ${code}).` }, false);
      }
      return;
    }
    this.restarts.push(now);
    const delay = Math.min(1000 * 2 ** (this.restarts.length - 1), 30_000);
    this.restartTimer = setTimeout(() => this.spawn(true), delay);
  }

  async request<T = unknown>(channel: string, payload?: unknown): Promise<T> {
    if (this.stopping) throw closingError();
    await this.ready;
    if (!this.peer)
      throw makeError('INTERNAL', 'The mail engine is restarting. Try again.', { retryable: true });
    const answer = this.peer.request<T>(channel, payload);
    this.jobs.request(channel, payload, answer);
    return answer;
  }

  /**
   * Let the engine finish and close its database, then end its process; after `limitMs` it is ended
   * anyway. Never fails: the database is safe either way, the next start goes on from there. A second call
   * (Windows signs out while the user quits) joins the first.
   */
  shutdown(limitMs: number): Promise<void> {
    return (this.closing ??= this.close(limitMs));
  }

  private async close(limitMs: number): Promise<void> {
    this.stopping = true; // its exit is no crash any more
    this.watchdog.stop();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const peer = this.peer;
    if (peer) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((r) => {
        timer = setTimeout(() => r('late'), limitMs);
      });
      // The engine gets a little less, so that it can still answer.
      const limit = { limitMs: Math.max(0, limitMs - 1500) };
      const done = this.ready
        .then(() => peer.request('engine.shutdown', limit))
        .catch((e) => this.opts.log.warn({ err: toAppError(e) }, 'the engine did not shut down cleanly'));
      if ((await Promise.race([done, late])) === 'late') this.opts.log.warn('the engine did not shut down in time');
      clearTimeout(timer);
    }
    this.stop();
  }

  private stop(): void {
    this.stopping = true;
    this.watchdog.stop();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.child?.kill();
    this.child = null;
    this.peer?.failAll(closingError());
    this.peer = null;
  }
}
