// New mail cannot be saved because the disk is full: a notice in the main window, now and then. It goes away
// by itself when there is space again.

const AGAIN_MS = 60 * 60_000;
const LOOK_MS = 30_000;
/** This much free space is "space again": more than a sync with attachments needs. */
const ENOUGH_BYTES = 200 * 1024 * 1024;

export const DISK_FULL_NOTICE = 'Your disk is full, so new mail cannot be saved. Free up some space and it arrives by itself.';

export class DiskFullNotice {
  private toldAt = -Infinity;
  private looking: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A sync failed because of it. The text to show now, or null. `visible`: the user can see the main window. */
  next(visible: boolean): string | null {
    if (!visible || this.now() - this.toldAt < AGAIN_MS) return null;
    this.toldAt = this.now();
    return DISK_FULL_NOTICE;
  }

  /** After the notice was shown: looks now and then, and calls `gone` once when there is space again. */
  watch(freeBytes: () => Promise<number>, gone: () => void): void {
    if (this.looking) return;
    const timer = setInterval(() => {
      void freeBytes().then(
        (free) => {
          if (free < ENOUGH_BYTES || this.looking !== timer) return;
          clearInterval(timer);
          this.looking = null;
          this.toldAt = -Infinity;
          gone();
        },
        () => undefined,
      );
    }, LOOK_MS);
    timer.unref?.();
    this.looking = timer;
  }
}
