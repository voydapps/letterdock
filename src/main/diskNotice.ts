// New mail cannot be saved because the disk is full: a notice in the main window, now and then. It goes away
// by itself when there is space again, or when new mail could be saved again.

const AGAIN_MS = 60 * 60_000;
/** Nearly full: some mail can be saved and some cannot. Not a notice for each one. */
const AFTER_SAVED_MS = 10 * 60_000;
const LOOK_MS = 30_000;
/** This much free space is "space again": more than a sync with attachments needs. */
const ENOUGH_BYTES = 200 * 1024 * 1024;

export const DISK_FULL_NOTICE = 'Your disk is full, so new mail cannot be saved. Free some space and it comes in by itself.';

export class DiskFullNotice {
  private quietUntil = -Infinity;
  private looking: { timer: ReturnType<typeof setInterval>; gone: () => void } | null = null;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A sync failed because of it. The text to show now, or null. `visible`: the user can see the main window. */
  next(visible: boolean): string | null {
    if (!visible || this.now() < this.quietUntil) return null;
    this.quietUntil = this.now() + AGAIN_MS;
    return DISK_FULL_NOTICE;
  }

  /** After the notice was shown: looks now and then, and calls `gone` once when there is space again. */
  watch(freeBytes: () => Promise<number>, gone: () => void): void {
    if (this.looking) return;
    const timer = setInterval(() => {
      void freeBytes().then(
        (free) => {
          if (free >= ENOUGH_BYTES && this.looking?.timer === timer) this.over(-Infinity);
        },
        () => undefined,
      );
    }, LOOK_MS);
    timer.unref?.();
    this.looking = { timer, gone };
  }

  /** New mail was saved after a sync that could not. */
  saved(): void {
    this.over(this.now() + AFTER_SAVED_MS);
  }

  private over(quietUntil: number): void {
    if (!this.looking) return;
    const { timer, gone } = this.looking;
    clearInterval(timer);
    this.looking = null;
    this.quietUntil = quietUntil;
    gone();
  }
}
