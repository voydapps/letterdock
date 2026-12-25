// Main's side of the channel with the preview page. What it is and why it is safe: shared/previewChannel.ts.
import { MAX_SIGNAL_URL, SIGNALS, type PreviewCommand, type PreviewSignal, type SignalName } from '../../shared/previewChannel';

/** More requests than this in one second is no page of ours any more. */
export const MAX_REQUESTS_PER_SECOND = 400;
/** Commands that wait for a page that does not read them. */
const MAX_WAITING = 200;

/**
 * Reads `/signal/<number>/<name>/<value>`. Null for everything that is not exactly that. `after`: the number of the
 * last signal; numbers only go up, so a signal is never taken twice and an old one never overrules a newer one.
 */
export function readSignal(url: string, after: number): { signal: PreviewSignal; seq: number } | null {
  if (url.length > MAX_SIGNAL_URL) return null;
  const m = /^letterdock-view:\/\/[0-9a-f]{48}\/signal\/(\d{1,9})\/([a-z]{1,10})\/([^/?#]*)$/i.exec(url);
  if (!m) return null;
  const seq = Number(m[1]);
  if (seq <= after || !Object.hasOwn(SIGNALS, m[2]!)) return null;
  let value: string;
  try {
    value = decodeURIComponent(m[3]!);
  } catch {
    return null;
  }
  const name = m[2] as SignalName;
  return SIGNALS[name].test(value) ? { signal: { name, value }, seq } : null;
}

/** Counts requests. `true`: too many. */
export class RequestMeter {
  private second = 0;
  private count = 0;
  constructor(private readonly now: () => number = Date.now) {}
  tooMany(): boolean {
    const s = Math.floor(this.now() / 1000);
    if (s !== this.second) {
      this.second = s;
      this.count = 0;
    }
    return ++this.count > MAX_REQUESTS_PER_SECOND;
  }
}

/** The answer to `/commands`. Sending never waits and never throws, also when the page is stuck or gone. */
export class CommandLine {
  private readonly encoder = new TextEncoder();
  private waiting: PreviewCommand[] = [];
  private out: ReadableStreamDefaultController<Uint8Array> | null = null;
  private taken = false;
  private over = false;

  /** The stream for the page. Null the second time. */
  open(): ReadableStream<Uint8Array> | null {
    if (this.taken || this.over) return null;
    this.taken = true;
    return new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          this.out = c;
          const all = this.waiting;
          this.waiting = [];
          for (const x of all) this.send(x);
        },
        cancel: () => this.close(),
      },
      { highWaterMark: 0 },
    );
  }

  send(c: PreviewCommand): void {
    if (this.over) return;
    if (!this.out) {
      if (this.waiting.length < MAX_WAITING) this.waiting.push(c);
      return;
    }
    // A page that hangs reads nothing: do not pile up.
    if ((this.out.desiredSize ?? 0) < -MAX_WAITING) return;
    try {
      this.out.enqueue(this.encoder.encode(`${JSON.stringify(c)}\n`));
    } catch {
      this.over = true;
    }
  }

  close(): void {
    if (this.over) return;
    this.over = true;
    this.waiting = [];
    try {
      this.out?.close();
    } catch {
      /* the page is gone already */
    }
    this.out = null;
  }
}
