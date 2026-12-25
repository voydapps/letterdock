import { ImapFlow, type SearchObject } from 'imapflow';
import type { Account } from '../../shared/ipc';
import type { Credential } from '../../shared/internal';
import type { Logger } from '../logger';
import { uploadTimeMs, whileUploading } from '../uploads';
import { DEFAULT_TIMINGS } from './connTimings';

export type Priority = 'user' | 'sync' | 'background';

/** What the server said when it refused the last command (never message content or credentials). */
export interface CommandFailure {
  status?: string;
  text?: string;
  code?: string;
  command?: string;
}

/** Connections that ended because the server sent nothing while a command waited for its answer. */
const silent = new WeakSet<ImapFlow>();

const lastFailure = new WeakMap<ImapFlow, CommandFailure>();

function noteCommandFailure(client: ImapFlow | undefined, entry: unknown): void {
  const err = (entry as { err?: Record<string, unknown> } | null)?.err;
  if (!client || !err || typeof err !== 'object') return;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  // (For a refused FETCH imapflow leaves the code in the answer as it was read.)
  const read = (err.response as { attributes?: { section?: { value?: unknown }[] }[] } | undefined)?.attributes?.[0]?.section?.[0]?.value;
  const f: CommandFailure = {
    status: str(err.responseStatus),
    text: str(err.responseText),
    code: str(err.serverResponseCode) ?? str(read),
    command: str(err.executedCommand),
  };
  if (f.status || f.text || f.code) lastFailure.set(client, f);
}

/** The server's answer to the command that just failed (and forget it). */
export function takeCommandFailure(client: ImapFlow): CommandFailure | undefined {
  const f = lastFailure.get(client);
  lastFailure.delete(client);
  return f;
}

/** Forget an old answer before sending a command whose refusal we want to read. */
export function clearCommandFailure(client: ImapFlow): void {
  lastFailure.delete(client);
}

/**
 * Windows takes a whole upload into its own buffers at once, so its progress cannot be seen: the line
 * looks silent until the server answers. Give an upload time by its size instead.
 */
function allowUploads(client: ImapFlow, silenceMs: number): void {
  const append = client.append.bind(client);
  const setLimit = (ms: number) => {
    const { socket } = client as unknown as { socket?: { setTimeout?(ms: number): void } | false | null };
    if (socket) socket.setTimeout?.(ms);
  };
  client.append = async (path, content, ...rest) => {
    const bytes = Buffer.byteLength(content);
    setLimit(silenceMs + uploadTimeMs(bytes));
    try {
      return await whileUploading(bytes, () => append(path, content, ...rest));
    } finally {
      setLimit(silenceMs);
    }
  };
}

/**
 * Deleting on a server without UIDPLUS ends with a plain EXPUNGE, and that removes every mail of the folder that is
 * marked as deleted, also those that another program marked and the user may still want. When there are such mails,
 * ours are only marked: they are hidden here and in other programs, and nothing else is lost. (imapflow uses the
 * same call for a move on servers without MOVE.)
 */
function deleteOnlyWhatWasAsked(client: ImapFlow): void {
  const remove = client.messageDelete.bind(client);
  client.messageDelete = async (range, options) => {
    if (client.capabilities.has('UIDPLUS')) return remove(range, options);
    const byUid = { uid: options?.uid === true };
    const mine = await client.search(typeof range === 'string' ? (byUid.uid ? { uid: range } : { seq: range }) : (range as SearchObject), { uid: true });
    const marked = await client.search({ deleted: true }, { uid: true });
    if (!mine || !marked) return false;
    const asked = new Set(mine);
    if (marked.every((u) => asked.has(u))) return remove(range, options);
    return client.messageFlagsAdd(range, ['\\Deleted'], { ...options, silent: true });
  };
}

export function createImapClient(
  account: Pick<Account, 'imap' | 'username'>,
  cred: Credential,
  log?: Logger,
  /** Test-only: extra trusted CA (e.g. a fixture server's self-signed cert). Verification stays on. */
  trustedCa?: string | Buffer,
  /** Quiet time before imapflow enters IDLE (its default is 15 s). */
  autoIdleDelayMs?: number,
  /**
   * A command that waits for its answer while no byte comes in or goes out for this long ends with a
   * closed connection. Every byte starts the time again, so a slow download is never cut; an upload
   * gets extra time for its size.
   * A connection that is quiet by design (IDLE) gets a NOOP instead.
   */
  silenceMs = 90_000,
): ImapFlow {
  const auth =
    cred.kind === 'password'
      ? { user: account.username, pass: cred.password }
      : { user: account.username, accessToken: cred.accessToken };
  const client: ImapFlow = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.security === 'ssl',
    // STARTTLS is mandatory when security is 'starttls' (no downgrade to cleartext).
    doSTARTTLS: account.imap.security === 'starttls' ? true : undefined,
    auth,
    // imapflow swallows a refused command (it returns false). Keep the server's answer so the
    // caller can say why. Nothing else is logged.
    logger: {
      debug: () => undefined,
      info: () => undefined,
      error: () => undefined,
      warn: (entry: unknown) => noteCommandFailure(client, entry),
    },
    ...(autoIdleDelayMs !== undefined ? { autoIdleDelay: autoIdleDelayMs } : {}),
    connectionTimeout: 20_000,
    greetingTimeout: 16_000,
    socketTimeout: silenceMs,
    // Certificates are always verified (ARCHITECTURE 5.2: never silently ignore TLS errors).
    tls: trustedCa ? { rejectUnauthorized: true, ca: trustedCa } : { rejectUnauthorized: true },
  });
  allowUploads(client, silenceMs);
  deleteOnlyWhatWasAsked(client);
  // imapflow emits 'error' on socket problems; an unhandled one would crash the process.
  client.on('error', (err: Error & { code?: string }) => {
    if (err.code === 'ETIMEOUT') silent.add(client);
    log?.debug({ err: err.message }, 'imap client error');
  });
  return client;
}

/** Counting semaphore for the global limit of simultaneous work connections. */
export class Semaphore {
  private waiters: (() => void)[] = [];
  /** Jobs that a user waits for: they go before the others. */
  private urgent: (() => void)[] = [];
  private used = 0;
  /** `forUser`: this many places are only for jobs that a user waits for. */
  constructor(
    private readonly max: number,
    private readonly forUser = 0,
  ) {}

  /** Gives the free places away, to the user first. (At once: a new job must not take one in between.) */
  private serve(): void {
    while (this.urgent.length > 0 && this.used < this.max) {
      this.used++;
      this.urgent.shift()!();
    }
    while (this.waiters.length > 0 && this.used < this.max - this.forUser) {
      this.used++;
      this.waiters.shift()!();
    }
  }

  /** `turn.hurry` is there while the request waits behind the urgent ones, and makes it one of them. */
  async acquire(urgent = false, turn: { hurry?: () => void } = {}): Promise<() => void> {
    await new Promise<void>((res) => {
      const go = () => {
        delete turn.hurry;
        res();
      };
      if (urgent) this.urgent.push(go);
      else {
        this.waiters.push(go);
        turn.hurry = () => {
          delete turn.hurry;
          this.waiters.splice(this.waiters.indexOf(go), 1);
          this.urgent.push(go);
          this.serve();
        };
      }
      this.serve();
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used--;
      this.serve();
    };
  }
}

/** Caps how many accounts keep a dedicated IDLE connection (the rest fall back to polling). */
export class IdleBudget {
  private used = new Set<string>();
  constructor(public max: number) {}
  tryAcquire(accountId: string): boolean {
    if (this.used.has(accountId)) return true;
    if (this.used.size >= this.max) return false;
    this.used.add(accountId);
    return true;
  }
  release(accountId: string): void {
    this.used.delete(accountId);
  }
}

interface Job {
  priority: Priority;
  since: number;
  run: (c: ImapFlow) => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  /** Of the user: another job was ended to make place for this one. */
  helped?: boolean;
  /** Of a sync or background job: how often it was ended for a click. */
  ends?: number;
}

/** The pool was closed (stop, going offline): a connection problem, never the fault of the job. */
function poolClosed(): Error {
  return Object.assign(new Error('pool closed'), { code: 'NoConnection' });
}

const PRIORITY_ORDER: Priority[] = ['user', 'sync', 'background'];

/** How the job that runs on this connection got it (for the log line about a slow open). */
export interface JobStart {
  /** Waited until a connection was free. */
  queueMs: number;
  /** Checked the old connection, or opened a new one and signed in. */
  connectMs: number;
  newConnection: boolean;
}
const jobStarts = new WeakMap<ImapFlow, JobStart>();
export const jobStartOf = (c: ImapFlow): JobStart | undefined => jobStarts.get(c);

/** So long after its last late answer a server counts as slow. */
const SLOW_KEEP_MS = 30 * 60_000;

/** `since` of a resting connection that may be dead (see `doubt`). */
const DOUBTED = -Infinity;

/**
 * Per-account pool of work connections. Jobs run with exclusive use of one client.
 * FIFO within a priority; `user` jobs jump ahead of `sync`, which jump ahead of `background`.
 * Background jobs leave one connection free (when more than one is allowed), so a click does not wait for them.
 * Only when one of them takes long (or is stuck) the next may use that one too.
 */
export class WorkPool {
  private idle: { client: ImapFlow; since: number; timer: ReturnType<typeof setTimeout> }[] = [];
  private active = 0;
  /** When the running background jobs began. */
  private background = new Map<Job, number>();
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  /** The free connection was opened (or tried) since the last background job began. */
  private spareAsked = false;
  /** Jobs that will take a resting connection in a moment. */
  private starting = 0;
  private queues: Record<Priority, Job[]> = { user: [], sync: [], background: [] };
  private closed = false;
  /** Clients that a running job uses, and a way to wait until those jobs are over. */
  private busy = new Set<ImapFlow>();
  private waitIdle: (() => void)[] = [];
  /** One more connection than the limit, on its way while an old one does not answer. Never two of them. */
  private extra: Promise<ImapFlow> | null = null;
  /** Ends the jobs that wait for one of the two (`dropAll`, `close`). */
  private cuts = new Set<() => void>();
  private drops = 0;
  /** Jobs that wait for a place in the limit over all accounts. */
  private turns = new Set<{ job: Job; hurry?: () => void }>();
  /** The running jobs: their connection, and since when it gives nothing. */
  private running = new Map<Job, { client: ImapFlow; bytes: number; at: number; asked: boolean; ended: boolean }>();
  private lookTimer: ReturnType<typeof setTimeout> | null = null;
  /** The longest time that a sync or background job waited for an answer that did come, and when that was last so. */
  private slowest = { ms: 0, at: -Infinity };
  /** When the user opened something last. */
  private userAt = -Infinity;

  constructor(
    private readonly create: () => Promise<ImapFlow>,
    private readonly maxSize: () => number,
    private readonly global: Semaphore,
    /** How long an unused connection stays open. */
    private readonly idleCloseMs: () => number = () => 60_000,
    /** A connection went silent in the middle of a job (the network may be gone without a word). */
    private readonly onSilent: () => void = () => undefined,
    /** When a rested connection is checked before the user's job (connTimings.ts, `workRest`). */
    private readonly rest: { afterMs: number; checkMs: number; graceMs: number } = DEFAULT_TIMINGS.workRest,
    /** One unused connection stays open for this long after `keepForUser`. */
    private readonly keepMs = 0,
    /** A background job that runs longer than this does not hold up the others any more. */
    private readonly backgroundLongMs = DEFAULT_TIMINGS.backgroundLongMs,
    /**
     * The user waits, and a connection gives nothing for `ms`: `ask` whether the line is dead. After `endMs` a sync
     * or background job gives its place to a click that has none.
     */
    private readonly quiet: { ms: number; endMs: number; ask: () => void } = {
      ms: DEFAULT_TIMINGS.openSilenceMs,
      endMs: DEFAULT_TIMINGS.readSilenceMs,
      ask: () => undefined,
    },
  ) {}

  /** Jobs of `sync` and `background` may run more than once (see `look`), so they must only read on the server. */
  run<T>(priority: Priority, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(poolClosed());
    return new Promise<T>((resolve, reject) => {
      this.queues[priority].push({
        priority,
        since: performance.now(),
        run: fn as Job['run'],
        resolve: resolve as Job['resolve'],
        reject,
      });
      this.pump();
      if (priority !== 'user') return;
      this.takeTurn();
      if (this.queues.user.length > 0) this.look();
    });
  }

  /** Jobs of this lane that wait for a connection (not the ones that run). */
  pending(priority: Priority): number {
    return this.queues[priority].length;
  }

  private next(): Job | undefined {
    for (const p of PRIORITY_ORDER) {
      if (p === 'background' && !this.backgroundMayStart()) return this.openForUser();
      const j = this.queues[p].shift();
      if (j) return j;
    }
    return undefined;
  }

  private backgroundMayStart(): boolean {
    const now = performance.now();
    const quick = [...this.background.values()].map((at) => at + this.backgroundLongMs - now).filter((left) => left > 0);
    if (quick.length < Math.max(1, this.maxSize() - 1)) return true;
    if (this.queues.background.length === 0) return false;
    if (this.backgroundTimer === null) {
      this.backgroundTimer = setTimeout(() => {
        this.backgroundTimer = null;
        this.pump();
      }, Math.min(...quick) + 1);
    }
    return false;
  }

  /**
   * A background job has to wait, and no connection rests: open one all the same, as that job would have done. It
   * rests for the user's click, which then needs no login. One try per background job, so there are no more logins
   * than when they ran side by side.
   */
  private openForUser(): Job | undefined {
    if (this.queues.background.length === 0 || this.spareAsked || this.idle.length > this.starting) return undefined;
    this.spareAsked = true;
    const nothing = () => undefined;
    return { priority: 'sync', since: performance.now(), run: async () => undefined, resolve: nothing, reject: nothing };
  }

  /** A click has no place, but another job here only waits for other accounts: the click goes in its turn. */
  private takeTurn(): void {
    const turn = [...this.turns].reverse().find((t) => t.hurry); // (the last one: the others keep their order)
    const job = turn && this.queues.user.shift();
    if (!job) return;
    this.queues[turn.job.priority].unshift(turn.job);
    this.background.delete(turn.job);
    turn.job = job;
    turn.hurry!();
  }

  /** Looks at the running jobs now and then, for the user who waits (see `quiet`). */
  private look(): void {
    if (this.lookTimer) clearTimeout(this.lookTimer);
    this.lookTimer = null;
    if (this.closed || this.running.size === 0) return;
    const now = performance.now();
    for (const [job, r] of this.running) {
      const bytes = r.client.stats?.().received ?? 0;
      if (bytes !== r.bytes) this.gotBytes(job, r, bytes, now);
    }
    const quiet = [...this.running].filter(([, r]) => now - r.at >= this.quiet.ms);
    const queued = this.queues.user.length > 0;
    // A click has no place: a sync or background job that hangs gives its own back, one for one click. They only
    // read, and are done again (see `execute`). It may only be slow, so each time it gets twice as long as before.
    const click = this.active >= this.maxSize() ? this.queues.user.find((j) => !j.helped) : undefined;
    if (click) {
      const hang = [...this.running].filter(([job, r]) => job.priority !== 'user' && !r.ended && now - r.at >= this.timeFor(job, now));
      const [job, r] = hang.find(([j]) => j.priority === 'background') ?? hang[0] ?? [];
      if (job && r) {
        click.helped = true;
        r.ended = true;
        job.ends = (job.ends ?? 0) + 1;
        this.discard(r.client);
      }
    }
    // Silence alone proves nothing, a search may take long. The main connection tells whether the line is dead.
    const ask = queued || [...this.running.keys()].some((job) => job.priority === 'user') ? quiet.filter(([, r]) => !r.asked) : [];
    for (const [, r] of ask) r.asked = true;
    this.lookTimer = setTimeout(() => this.look(), this.quiet.ms / 5);
    if (ask.length > 0) this.quiet.ask();
  }

  private gotBytes(job: Job, r: { bytes: number; at: number; asked: boolean }, bytes: number, now: number): void {
    const ms = now - r.at;
    if (job.priority !== 'user' && ms >= this.quiet.endMs) {
      this.slowest = { ms: now - this.slowest.at > SLOW_KEEP_MS ? ms : Math.max(ms, this.slowest.ms), at: now };
    }
    Object.assign(r, { bytes, at: now, asked: false });
  }

  /**
   * How long this job may get nothing before it gives its place to a click. Twice as long after each end. On a server
   * that was seen to answer late, at once as long as that takes (at most 160 s: one answer after minutes, or a PC that
   * slept, must not keep a click waiting that long): else every job is ended some times for nothing.
   */
  private timeFor(job: Job, now: number): number {
    let ms = this.quiet.endMs * 2 ** (job.ends ?? 0);
    if (now - this.slowest.at <= SLOW_KEEP_MS) while (ms <= this.slowest.ms && ms < this.quiet.endMs * 8) ms *= 2;
    return ms;
  }

  private pump(): void {
    while (!this.closed && this.active < this.maxSize()) {
      const job = this.next();
      if (!job) return;
      this.active++;
      this.starting++;
      if (job.priority === 'background') {
        this.background.set(job, performance.now());
        this.spareAsked = false;
      }
      void this.execute(job);
    }
  }

  private async execute(first: Job): Promise<void> {
    const turn: { job: Job; hurry?: () => void } = { job: first };
    this.turns.add(turn);
    const release = await this.global.acquire(first.priority === 'user', turn);
    this.turns.delete(turn);
    const job = turn.job;
    let client: ImapFlow | null = null;
    const got = performance.now();
    try {
      this.starting--;
      const pooled = this.idle.pop();
      if (pooled) clearTimeout(pooled.timer);
      const old = pooled?.client.usable ? pooled.client : null;
      if (this.closed) {
        client = old;
        throw poolClosed(); // closed while waiting for a slot: do not connect
      }
      if (!old) client = await this.create();
      else if (got - pooled!.since < this.rest.afterMs) client = old;
      else if (pooled!.since === DOUBTED) client = await this.checkedAlone(old, this.rest.checkMs);
      else client = await (job.priority === 'user' ? this.checked(old) : this.checkedAlone(old, this.rest.checkMs + this.rest.graceMs));
      const newConnection = client !== old;
      if (this.closed) throw poolClosed(); // closed while connecting: do not start work
      this.busy.add(client);
      jobStarts.set(client, { queueMs: got - job.since, connectMs: performance.now() - got, newConnection });
      this.running.set(job, { client, bytes: client.stats?.().received ?? 0, at: performance.now(), asked: false, ended: false });
      if (!this.lookTimer) this.look();
      const result = await job.run(client);
      const r = this.running.get(job);
      const bytes = client.stats?.().received ?? 0;
      if (r && bytes !== r.bytes) this.gotBytes(job, r, bytes, performance.now()); // (its last answer)
      if (r?.ended) throw poolClosed(); // (some commands answer "nothing" then, instead of an error)
      job.resolve(result);
      this.giveBack(client);
    } catch (e) {
      if (client) this.discard(client);
      if (client && silent.has(client)) {
        this.dropIdle(); // most likely just as dead: the next job must not wait for them as well
        this.onSilent();
      }
      if (this.running.get(job)?.ended && !this.closed) this.queues[job.priority].unshift(job);
      else job.reject(e);
    } finally {
      if (client) this.busy.delete(client);
      this.running.delete(job);
      release();
      this.active--;
      this.background.delete(job);
      if (this.active === 0) for (const w of this.waitIdle.splice(0)) w();
      this.pump();
    }
  }

  /**
   * A connection for a job the user waits for, when the next one rested: the network may have lost it without
   * a word. No answer in time: open a new one as well, and take the first of the two that works. The old one
   * stays until then, because it may only be slow, and the server may refuse the new login.
   */
  private async checked(old: ImapFlow): Promise<ImapFlow> {
    this.busy.add(old); // (`close` and `dropAll` close it)
    const asked = old.noop().then(
      () => old.usable,
      () => false,
    );
    let cut: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiting = true;
    /** The new one, until the job takes it: whatever happens, it must not get lost. */
    let spare: Promise<{ client: ImapFlow } | { error: unknown }> | null = null;
    const drops = this.drops;
    try {
      const late = new Promise<null>((res) => (timer = setTimeout(() => res(null), this.rest.checkMs)));
      const inTime = await Promise.race([asked, late]);
      if (inTime) return old;
      if (this.closed) throw poolClosed();
      if (inTime === false) {
        this.gone(old);
        return await this.create();
      }

      const ended = new Promise<never>((_, no) => (cut = () => no(poolClosed())));
      this.cuts.add(cut!);
      const opened = this.openExtra(() => waiting).then(
        (client) => ({ client }),
        (error: unknown) => ({ error }),
      );
      spare = opened;
      let first = await Promise.race([ended, opened, asked]);
      if (first === true) return old;
      if (first === false) {
        this.gone(old);
        first = await Promise.race([ended, opened]);
        if ('error' in first) throw first.error;
        spare = null;
        return first.client;
      }
      if ('error' in first) {
        // Its answer still counts, for a while: the job holds a place that others wait for.
        const tooLate = new Promise<null>((res) => (timer = setTimeout(() => res(null), this.rest.graceMs)));
        const last = await Promise.race([ended, asked, tooLate]);
        if (last) return old;
        if (last === null) this.dead(old);
        else this.gone(old);
        throw first.error;
      }
      // Signed in anew, and still no word from the old one.
      spare = null;
      this.dead(old);
      return first.client;
    } finally {
      waiting = false;
      clearTimeout(timer);
      if (cut) this.cuts.delete(cut);
      this.busy.delete(old);
      // The job took the old one, or is over: the new one comes too late for it.
      void spare?.then((o) => {
        if ('client' in o) this.keepOrClose(o.client, drops);
      });
    }
  }

  /**
   * The same without a second one at the same time: the old one gets `waitMs`, and only then a new one is opened.
   * For sync and background jobs, which have time (a server that is only slow gets no login more), and `doubt`.
   */
  private async checkedAlone(old: ImapFlow, waitMs: number): Promise<ImapFlow> {
    this.busy.add(old);
    let cut: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        old.noop().then(
          () => old.usable,
          () => false,
        ),
        new Promise<null>((res) => (timer = setTimeout(() => res(null), waitMs))),
        new Promise<never>((_, no) => this.cuts.add((cut = () => no(poolClosed())))),
      ]);
      if (answer) return old;
      if (answer === null) this.dead(old);
      else this.gone(old);
    } finally {
      clearTimeout(timer);
      if (cut) this.cuts.delete(cut);
      this.busy.delete(old);
    }
    if (this.closed) throw poolClosed();
    return this.create();
  }

  /**
   * A connection is silent in the middle of a job: the resting ones are checked before their next job. One that
   * does not answer either is closed before a new one is opened: the silent one is still there, so an extra one
   * would be more than the limit allows.
   */
  doubt(): void {
    for (const i of this.idle) i.since = DOUBTED;
  }

  /** It never answered, and another one did: end its job, and ask the main connection whether it is alive. */
  giveUp(client: ImapFlow): void {
    if (!this.busy.has(client)) return;
    this.discard(client);
    this.onSilent();
  }

  /** The user cancelled what this connection does. Nothing is wrong with the others. */
  drop(client: ImapFlow): void {
    if (this.busy.has(client)) this.discard(client);
  }

  /** The connection ended while it was asked. Closed by the server says nothing about the others; silence does. */
  private gone(old: ImapFlow): void {
    if (silent.has(old)) this.dead(old);
    else this.discard(old);
  }

  /** It never answered: the other resting ones are most likely dead too, and the main connection is asked. */
  private dead(old: ImapFlow): void {
    this.discard(old);
    this.dropIdle();
    this.onSilent();
  }

  /** One at a time. Who waits for the turn shares a failure: no second login after a refused one. */
  private async openExtra(wanted: () => boolean): Promise<ImapFlow> {
    while (this.extra) await this.extra;
    if (this.closed || !wanted()) throw poolClosed();
    const mine = this.create();
    this.extra = mine;
    const over = () => {
      if (this.extra === mine) this.extra = null;
    };
    mine.then(over, over);
    return mine;
  }

  /** A new connection that is not needed any more rests here, if the limit leaves a place. */
  private keepOrClose(client: ImapFlow, drops: number): void {
    if (this.closed || drops !== this.drops) this.discard(client);
    else if (this.idle.length + this.active < this.maxSize()) this.giveBack(client);
    else client.logout().catch(() => client.close());
  }

  private giveBack(client: ImapFlow): void {
    if (this.closed || !client.usable) {
      this.discard(client);
      return;
    }
    const due = () => {
      // Background work goes on: this one stays free for the user. (It would be in use without that rule.)
      if (this.queues.background.length > 0) return void (rests.timer = setTimeout(due, this.idleCloseMs()));
      // The user may open the next mail soon: the last one waits for that. (Never two, and none after a sync.)
      const left = this.idle.length === 1 ? this.userAt + this.keepMs - performance.now() : 0;
      if (left > 0) rests.timer = setTimeout(close, left);
      else close();
    };
    const rests = { client, since: performance.now(), timer: setTimeout(due, this.idleCloseMs()) };
    const close = () => {
      this.idle = this.idle.filter((i) => i !== rests);
      client.logout().catch(() => client.close());
    };
    this.idle.push(rests);
  }

  /** Take over a client that is already signed in; the next job uses it. */
  adopt(client: ImapFlow): void {
    this.giveBack(client);
  }

  /** The user opened something, and may open more soon. (The 'user' lane also has jobs that nobody clicked.) */
  keepForUser(): void {
    this.userAt = performance.now();
  }

  /** Close the unused connections (after sleep they are most likely dead without knowing it). */
  dropIdle(): void {
    for (const i of this.idle.splice(0)) {
      clearTimeout(i.timer);
      this.discard(i.client);
    }
  }

  /** The open connections, also the resting ones. */
  clients(): ImapFlow[] {
    return [...this.busy, ...this.idle.map((i) => i.client)];
  }

  /** Close every connection, also the ones in use (their jobs fail and can be tried again). */
  dropAll(): void {
    this.drops++;
    for (const cut of this.cuts) cut();
    this.dropIdle();
    for (const c of this.busy) this.discard(c);
  }

  private discard(client: ImapFlow): void {
    try {
      client.close();
    } catch {
      /* already closed */
    }
  }

  /**
   * Close everything; queued jobs are rejected. Running jobs lose their connection and end with an
   * error; this waits (a short while at most) until they are over, so nothing touches the database
   * or a socket after the caller went on to close them.
   */
  async close(): Promise<void> {
    this.closed = true;
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    if (this.lookTimer) clearTimeout(this.lookTimer);
    for (const p of PRIORITY_ORDER) {
      for (const j of this.queues[p].splice(0)) j.reject(poolClosed());
    }
    this.dropAll();
    if (this.active > 0) {
      await new Promise<void>((res) => {
        const t = setTimeout(res, 3_000);
        this.waitIdle.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
  }
}
