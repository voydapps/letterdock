// Some database work on a very large mailbox blocks the engine for a while (deleting an account, a
// migration). The main process restarts an engine that does not answer, so such work is announced:
// while a long task runs, the watchdog in main waits much longer (src/main/engineWatchdog.ts).
let listener: ((running: boolean, label: string) => void) | null = null;

export function setLongTaskListener(fn: typeof listener): void {
  listener = fn;
}

/** Run blocking work and tell the main process about it. */
export function longTask<T>(label: string, fn: () => T): T {
  listener?.(true, label);
  try {
    return fn();
  } finally {
    listener?.(false, label);
  }
}
