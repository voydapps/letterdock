// Notices an engine process that is alive but does not answer any more (a hang), so EngineHost can
// restart it. It must never fire for a healthy engine:
//   - only time while the PC was awake counts: the check runs every few seconds, and when much more time
//     passed since the last check (sleep, a blocked main process, a changed clock) it starts again;
//   - during announced long work (deleting an account, a big clean-up) the limit is much higher;
//   - it runs only after the engine finished starting (a big database update can take minutes).
// No Electron imports: tests use a fake clock.

export interface WatchdogTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface WatchdogOptions {
  /** Resolves when the engine answered. */
  ping: () => Promise<unknown>;
  /** Called once: no answer for `silentMs` of awake time. */
  onHang: (silentMs: number) => void;
  now?: () => number;
  timers?: WatchdogTimers;
}

export const CHECK_MS = 5000;
export const HANG_MS = 60_000;
export const LONG_TASK_HANG_MS = 20 * 60_000;
/** A check that comes this late means that the PC slept or this process was blocked. */
const GAP_MS = 3 * CHECK_MS;

const realTimers: WatchdogTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as NodeJS.Timeout),
};

export class EngineWatchdog {
  private readonly now: () => number;
  private readonly timers: WatchdogTimers;
  private timer: unknown = null;
  /** Goes up at every start and stop: answers to older pings are ignored. */
  private round = 0;
  private last = 0;
  private silent = 0;
  private waiting = false;
  private longTasks = 0;

  constructor(private readonly o: WatchdogOptions) {
    this.now = o.now ?? (() => Date.now());
    this.timers = o.timers ?? realTimers;
  }

  start(): void {
    this.stop();
    this.last = this.now();
    this.arm();
  }

  stop(): void {
    this.round++;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    this.silent = 0;
    this.waiting = false;
    this.longTasks = 0;
  }

  /** The PC woke up: the time before does not count. */
  reset(): void {
    this.silent = 0;
    this.last = this.now();
  }

  longTask(running: boolean): void {
    this.longTasks = Math.max(0, this.longTasks + (running ? 1 : -1));
    this.silent = 0; // it just spoke to us
  }

  private arm(): void {
    this.timer = this.timers.set(() => this.check(), CHECK_MS);
  }

  private check(): void {
    const now = this.now();
    const passed = now - this.last;
    this.last = now;
    if (passed < 0 || passed > GAP_MS) this.silent = 0;
    else if (this.waiting) this.silent += passed;
    if (this.waiting && this.silent >= (this.longTasks > 0 ? LONG_TASK_HANG_MS : HANG_MS)) {
      const silent = this.silent;
      this.stop();
      this.o.onHang(silent);
      return;
    }
    if (!this.waiting) {
      this.waiting = true;
      this.silent = 0;
      const round = this.round;
      // A refused ping is an answer too: the other side is alive.
      const answered = () => {
        if (round !== this.round) return;
        this.waiting = false;
        this.silent = 0;
      };
      this.o.ping().then(answered, answered);
    }
    this.arm();
  }
}
