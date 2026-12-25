// Stops a preview that hangs or eats the memory (DESIGN-SPEC 3.17.6). Three rules:
//  - no first page FIRST_PAGE_MS after the page got the file (waiting for a password does not count);
//  - no answer from the page for SILENT_MS;
//  - its process uses more than MEMORY_LIMIT_MB.
// It counts its own ticks and not the clock: after sleep, or when main itself was busy, the page is not to blame.

export const FIRST_PAGE_MS = 15_000;
export const SILENT_MS = 10_000;
/** Measured in the packaged app, see tests/unit/previewWatchdog.test.ts. */
export const MEMORY_LIMIT_MB = 1200;
export const TICK_MS = 250;
const PING_EVERY_MS = 2000;

export type StopReason = 'noFirstPage' | 'silent' | 'memory';

export interface WatchdogDeps {
  ping: (n: number) => void;
  /** Private memory of the process of the view in MB. Null: not known (it has just started, or is gone). */
  memoryMb: () => number | null;
  /** The window is minimised: the page draws nothing then. */
  asleep: () => boolean;
  onStop: (reason: StopReason, detail: { memoryMb: number | null }) => void;
}

export class PreviewWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private silentMs = 0;
  private noPageMs = 0;
  private sincePing = 0;
  private pinged = 0;
  private ponged = 0;
  private painted = false;
  private password = false;

  constructor(private readonly d: WatchdogDeps) {}

  /** The page has got the address of the file. */
  start(): void {
    this.stop();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  firstPage(): void {
    this.painted = true;
  }

  waitsForPassword(yes: boolean): void {
    this.password = yes;
    if (yes) this.noPageMs = 0; // after the password the file starts from the beginning
  }

  /** A page cannot answer ahead, and not twice. */
  pong(n: number): void {
    if (n <= this.ponged || n > this.pinged) return;
    this.ponged = n;
    this.silentMs = 0;
  }

  private tick(): void {
    const memoryMb = this.d.memoryMb();
    if (memoryMb !== null && memoryMb > MEMORY_LIMIT_MB) return this.end('memory', memoryMb);
    this.silentMs += TICK_MS;
    if (!this.painted && !this.password && !this.d.asleep()) this.noPageMs += TICK_MS;
    if (this.silentMs >= SILENT_MS) return this.end('silent', memoryMb);
    if (this.noPageMs >= FIRST_PAGE_MS) return this.end('noFirstPage', memoryMb);
    this.sincePing += TICK_MS;
    if (this.sincePing >= PING_EVERY_MS) {
      this.sincePing = 0;
      this.d.ping(++this.pinged);
    }
  }

  private end(reason: StopReason, memoryMb: number | null): void {
    this.stop();
    this.d.onStop(reason, { memoryMb });
  }
}
