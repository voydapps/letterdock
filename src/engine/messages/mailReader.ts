// Reads raw messages for the engine. Ordinary mail is parsed right here (as fast as before). Big mail
// and mail with very many tags goes to a worker thread: the engine keeps answering, and a message that
// takes longer than the limit is stopped for good (a worker can be terminated, a running function
// cannot). A worker that finished its message is kept for a few minutes, because starting one takes
// about half a second. If a worker cannot be started at all, the mail is parsed here: then the counter
// of failed tries in the database and the watchdog in the main process are the safety net.
import { Worker } from 'node:worker_threads';
import type { Logger } from '../logger';
import { PARSE_WORKER_ROLE, parseSource, type ParsedSource, type ParseJob, type ParseWorkerMessage } from './parseSource';

/** From this size a message is parsed in a worker. */
export const WORKER_MIN_BYTES = 1024 * 1024;
/** ... and also a smaller one with more "<" than this. */
export const WORKER_MIN_TAGS = 20_000;
/** A message that is not parsed after this time is given up. */
export const PARSE_LIMIT_MS = 12_000;
const WORKER_HEAP_MB = 1024;
const WORKER_IDLE_MS = 5 * 60_000;

export type ParseFailureReason = 'timeout' | 'memory' | 'error' | 'stopped';

export class ParseFailure extends Error {
  constructor(
    readonly reason: ParseFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'ParseFailure';
  }
}

/** The worker never came up (file missing, not allowed): not the fault of the message. */
class WorkerNotStarted extends Error {}

export function needsWorker(source: Uint8Array): boolean {
  if (source.byteLength >= WORKER_MIN_BYTES) return true;
  let n = 0;
  for (let i = source.indexOf(0x3c); i >= 0; i = source.indexOf(0x3c, i + 1)) if (++n > WORKER_MIN_TAGS) return true;
  return false;
}

export interface ReadOptions {
  /** A background download: one at a time, so it never uses more than one worker. */
  background?: boolean;
  limitMs?: number;
}

/** One worker thread. It reads one message at a time and is thrown away after any problem. */
class ReaderThread {
  private readonly worker: Worker;
  private started = false;
  private dead = false;
  private nextId = 1;
  private job: { id: number; resolve: (v: ParsedSource) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;

  constructor(file: string) {
    this.worker = new Worker(file, {
      workerData: { role: PARSE_WORKER_ROLE },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    });
    this.worker.unref();
    this.worker.on('message', (m: ParseWorkerMessage) => {
      if (m.kind === 'started') this.started = true;
      else if (m.id === this.job?.id) {
        if (m.kind === 'done') this.settle((j) => j.resolve(m.value));
        else this.settle((j) => j.reject(new ParseFailure('error', m.message)));
      }
    });
    this.worker.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ERR_WORKER_OUT_OF_MEMORY') this.kill(new ParseFailure('memory', 'Reading the message needed too much memory.'));
      else this.kill(this.started ? new ParseFailure('error', e.message) : new WorkerNotStarted(e.message));
    });
    this.worker.on('exit', () => {
      const why = 'The mail reader stopped.';
      this.kill(this.started ? new ParseFailure('error', why) : new WorkerNotStarted(why));
    });
  }

  get usable(): boolean {
    return !this.dead;
  }

  private settle(fn: (j: NonNullable<ReaderThread['job']>) => void): void {
    const j = this.job;
    if (!j) return;
    this.job = null;
    clearTimeout(j.timer);
    this.worker.unref();
    fn(j);
  }

  read(source: Uint8Array, limitMs: number): Promise<ParsedSource> {
    return new Promise<ParsedSource>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => this.kill(new ParseFailure('timeout', 'Reading the message took too long.')), limitMs);
      this.job = { id, resolve, reject, timer };
      this.worker.ref();
      this.worker.postMessage({ id, source } satisfies ParseJob);
    });
  }

  kill(reason: Error): void {
    this.dead = true;
    this.settle((j) => j.reject(reason));
    void this.worker.terminate().catch(() => undefined);
  }
}

export class MailReader {
  private threads = new Set<ReaderThread>();
  private idle: ReaderThread | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private background: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    /** The built parseSource file. Null: everything is parsed in this process (tests). */
    private workerFile: string | null,
    private readonly log: Pick<Logger, 'warn'>,
    private readonly defaultLimitMs = PARSE_LIMIT_MS,
  ) {}

  /** A big download starts: get a worker ready meanwhile, so it costs no extra time. */
  warm(): void {
    if (this.closed || !this.workerFile || this.idle?.usable || this.threads.size > 0) return;
    try {
      this.keep(this.open());
    } catch {
      /* read() finds out and logs it */
    }
  }

  /** Rejects with ParseFailure when the message cannot be read (in time). */
  read(source: Uint8Array, opts: ReadOptions = {}): Promise<ParsedSource> {
    const limit = opts.limitMs ?? this.defaultLimitMs;
    if (!this.workerFile || !needsWorker(source)) return this.here(source, limit);
    if (!opts.background) return this.inThread(source, limit);
    const p = this.background.then(() => this.inThread(source, limit));
    this.background = p.catch(() => undefined);
    return p;
  }

  private open(): ReaderThread {
    const t = new ReaderThread(this.workerFile!);
    this.threads.add(t);
    return t;
  }

  /** Keep one finished worker for the next big message; a second one is not needed. */
  private keep(t: ReaderThread): void {
    if (!t.usable || this.closed || this.idle?.usable) {
      this.drop(t);
      return;
    }
    if (this.idle) this.threads.delete(this.idle); // it stopped by itself
    this.idle = t;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.idle) this.drop(this.idle);
      this.idle = null;
    }, WORKER_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private drop(t: ReaderThread): void {
    this.threads.delete(t);
    t.kill(new ParseFailure('stopped', 'The engine is closing.'));
  }

  private async inThread(source: Uint8Array, limit: number): Promise<ParsedSource> {
    if (this.closed) throw new ParseFailure('stopped', 'The engine is closing.');
    if (!this.workerFile) return this.here(source, limit);
    let t: ReaderThread | null = null;
    try {
      t = this.idle?.usable ? this.idle : this.open();
      if (t === this.idle) this.idle = null;
      return await t.read(source, limit);
    } catch (e) {
      if (e instanceof ParseFailure) throw e;
      this.log.warn({ err: String((e as Error)?.message ?? e) }, 'the mail reader thread could not start; reading mail in the engine');
      this.workerFile = null;
      return this.here(source, limit);
    } finally {
      if (t) this.keep(t);
    }
  }

  private here(source: Uint8Array, limitMs: number): Promise<ParsedSource> {
    return new Promise<ParsedSource>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ParseFailure('timeout', 'Reading the message took too long.')), limitMs);
      parseSource(source).then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          reject(new ParseFailure('error', String((e as Error)?.message ?? e)));
        },
      );
    });
  }

  /** The engine is closing: stop the workers. */
  close(): void {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idle = null;
    for (const t of [...this.threads]) this.drop(t);
  }
}
