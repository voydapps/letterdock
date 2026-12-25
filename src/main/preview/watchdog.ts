// Stops a preview that hangs or eats the memory (DESIGN-SPEC 3.17.6). Three rules:
//  - no first page FIRST_PAGE_MS after the page got the file (waiting for a password does not count);
//  - no answer from the page for SILENT_MS;
//  - its process uses more than VIEW_LIMIT_MB, or the graphics process grew by more than GRAPHICS_LIMIT_MB, or main and
//    its helpers grew by more than HELPERS_LIMIT_MB.
// It counts its own ticks and not the clock: after sleep, or when main itself was busy, the page is not to blame.

/** A long time, for a big scan on a slow PC. A page that does not answer meanwhile is stopped by SILENT_MS. */
export const FIRST_PAGE_MS = 45_000;
export const SILENT_MS = 10_000;
/**
 * Measured in the installed form of the app (private memory; page / graphics grew by):
 *   1 page 73 / 60 MB; 500 pages, scrolled 220 / 370; 50 MB of scans, scrolled and at 400 % 360 / 410;
 *   a picture of 50 megapixels 35 / 450; a PDF with pictures of 50 megapixels 470 / 280; a JPEG 2000 of 600 dpi 310 / 210.
 * A file made to eat memory (slow.pdf) passes 800 MB after 2 seconds and would go on to 1.5 GB and more.
 */
export const VIEW_LIMIT_MB = 800;
export const GRAPHICS_LIMIT_MB = 1200;
/** Normal files: up to 62 MB (a PDF of 34 MB). Blobs or IndexedDB filled by a page: over the limit in 1 to 2 seconds. */
export const HELPERS_LIMIT_MB = 500;
export const TICK_MS = 250;
const PING_EVERY_MS = 2000;

export type StopReason = 'noFirstPage' | 'silent' | 'memory';

export interface Memory {
  /** Private memory of the process of the view. */
  viewMb: number;
  /** What the graphics process (one for the whole app) got since the view is there. */
  graphicsMb: number;
  /** What main and its helpers got since then. The rest of the app works there too, so the limit is far away. */
  helpersMb: number;
}

export interface WatchdogDeps {
  ping: (n: number) => void;
  /** Null: not known (it has just started, or is gone). */
  memory: () => Memory | null;
  /** The window is minimised: the page draws nothing then. */
  asleep: () => boolean;
  onStop: (reason: StopReason, detail: Partial<Memory>) => void;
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
    const memory = this.d.memory();
    if (memory && (memory.viewMb > VIEW_LIMIT_MB || memory.graphicsMb > GRAPHICS_LIMIT_MB || memory.helpersMb > HELPERS_LIMIT_MB)) return this.end('memory', memory);
    this.silentMs += TICK_MS;
    if (!this.painted && !this.password && !this.d.asleep()) this.noPageMs += TICK_MS;
    if (this.silentMs >= SILENT_MS) return this.end('silent', memory);
    if (this.noPageMs >= FIRST_PAGE_MS) return this.end('noFirstPage', memory);
    this.sincePing += TICK_MS;
    if (this.sincePing >= PING_EVERY_MS) {
      this.sincePing = 0;
      this.d.ping(++this.pinged);
    }
  }

  private end(reason: StopReason, memory: Memory | null): void {
    this.stop();
    this.d.onStop(reason, memory ?? {});
  }
}
