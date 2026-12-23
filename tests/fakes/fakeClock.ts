// A clock and timers for the connection logic that only move when a test says so. Sockets stay real,
// so `advance()` returns after the due timers fired; use waitFor() for what they started.
import type { Timers } from '../../src/engine/imap/connTimings';

interface Entry {
  at: number;
  fn: () => void;
}

export class FakeClock {
  private t = Date.now();
  private entries = new Set<Entry>();

  now = (): number => this.t;

  readonly timers: Timers = {
    set: (fn, ms) => {
      const e: Entry = { at: this.t + Math.max(0, ms), fn };
      this.entries.add(e);
      return e;
    },
    clear: (h) => void this.entries.delete(h as Entry),
  };

  /** The user or Windows sets the clock back. Timers do not care: they keep their remaining time. */
  setBack(ms: number): void {
    this.t -= ms;
    for (const e of this.entries) e.at -= ms;
  }

  /** Timers that wait. */
  get waiting(): number {
    return this.entries.size;
  }

  /** Move the time forward and fire what is due, oldest first. */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: Entry | null = null;
      for (const e of this.entries) if (e.at <= end && (!next || e.at < next.at)) next = e;
      if (!next) break;
      this.entries.delete(next);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
}
