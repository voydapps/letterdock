// Forks and supervises the engine utility process (ARCHITECTURE section 2).
import { utilityProcess, type UtilityProcess } from 'electron';
import type { AppEvent } from '../shared/ipc';
import { makeError, toAppError } from '../shared/errors';
import type { EngineInit } from '../shared/internal';
import { RpcPeer, type WireMessage } from '../shared/rpcPeer';
import { JobWatch } from './jobWatch';
import type { Logger } from './logger';

export interface EngineHostOptions {
  entry: string;
  buildInit: () => EngineInit;
  onEvent: (e: AppEvent) => void;
  /** Requests initiated by the engine (secrets). */
  handleEngineRequest: (channel: string, payload: unknown) => Promise<unknown>;
  onFatal: () => void;
  log: Logger;
}

const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60_000;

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

  constructor(private readonly opts: EngineHostOptions) {}

  start(): void {
    this.spawn(false);
  }

  private spawn(isRestart: boolean): void {
    const child = utilityProcess.fork(this.opts.entry, [], { serviceName: 'mail-engine' });
    this.child = child;
    const peer = new RpcPeer(
      (msg) => child.postMessage(msg),
      (ch, p) => this.opts.handleEngineRequest(ch, p),
      // While it closes the windows are hidden already: nothing to refresh, nothing to ask.
      (e) => {
        this.jobs.event(e);
        if (!this.stopping) this.opts.onEvent(e);
      },
    );
    this.peer = peer;
    child.on('message', (msg: WireMessage) => peer.handleMessage(msg));
    child.on('exit', (code) => this.onExit(child, peer, code));
    this.ready = peer.request('engine.init', this.opts.buildInit(), 30_000).then(
      () => {
        if (isRestart) this.opts.onEvent({ type: 'engine:restarted' });
      },
      (e) => {
        this.opts.log.error({ err: toAppError(e) }, 'engine init failed');
        throw e;
      },
    );
    this.ready.catch(() => undefined);
  }

  private onExit(child: UtilityProcess, peer: RpcPeer, code: number): void {
    if (child !== this.child) return;
    const cut = this.jobs.engineStopped();
    peer.failAll(
      this.stopping
        ? closingError()
        : makeError('INTERNAL', 'The mail engine stopped. Restarting.', { retryable: true }),
    );
    this.child = null;
    this.peer = null;
    if (this.stopping) return;
    this.opts.log.error({ code }, 'engine exited unexpectedly');
    for (const e of cut) this.opts.onEvent(e);
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restarts.length >= MAX_RESTARTS) {
      this.opts.onFatal();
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
   * anyway. Never fails: the database is safe either way, the next start goes on from there.
   */
  async shutdown(limitMs: number): Promise<void> {
    this.stopping = true; // its exit is no crash any more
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
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.child?.kill();
    this.child = null;
    this.peer?.failAll(closingError());
    this.peer = null;
  }
}
