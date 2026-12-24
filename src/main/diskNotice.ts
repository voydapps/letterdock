// New mail cannot be saved because the disk is full: one line in the main window, now and then.

const AGAIN_MS = 60 * 60_000;

export const DISK_FULL_NOTICE = 'Your disk is full, so new mail cannot be saved. Free some space and it comes in by itself.';

export class DiskFullNotice {
  private toldAt = -Infinity;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A sync failed because of it. The text to show now, or null. `visible`: the user can see the main window. */
  next(visible: boolean): string | null {
    if (!visible || this.now() - this.toldAt < AGAIN_MS) return null;
    this.toldAt = this.now();
    return DISK_FULL_NOTICE;
  }
}
