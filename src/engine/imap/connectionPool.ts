import { ImapFlow, type SearchObject } from 'imapflow';
import type { Account } from '../../shared/ipc';
import type { Credential } from '../../shared/internal';
import type { Logger } from '../logger';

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

/** An upload is given at least this speed before it counts as dead. */
const MIN_UPLOAD_BYTES_PER_MS = 32;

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
    setLimit(silenceMs + Math.ceil(Buffer.byteLength(content) / MIN_UPLOAD_BYTES_PER_MS));
    try {
      return await append(path, content, ...rest);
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
  private used = 0;
  constructor(private readonly max: number) {}

  async acquire(): Promise<() => void> {
    if (this.used >= this.max) await new Promise<void>((res) => this.waiters.push(res));
    this.used++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used--;
      this.waiters.shift()?.();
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
  run: (c: ImapFlow) => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

/** The pool was closed (stop, going offline): a connection problem, never the fault of the job. */
function poolClosed(): Error {
  return Object.assign(new Error('pool closed'), { code: 'NoConnection' });
}

const PRIORITY_ORDER: Priority[] = ['user', 'sync', 'background'];

/**
 * Per-account pool of work connections. Jobs run with exclusive use of one client.
 * FIFO within a priority; `user` jobs jump ahead of `sync`, which jump ahead of `background`.
 */
export class WorkPool {
  private idle: { client: ImapFlow; timer: ReturnType<typeof setTimeout> }[] = [];
  private active = 0;
  private queues: Record<Priority, Job[]> = { user: [], sync: [], background: [] };
  private closed = false;
  /** Clients that a running job uses, and a way to wait until those jobs are over. */
  private busy = new Set<ImapFlow>();
  private waitIdle: (() => void)[] = [];

  constructor(
    private readonly create: () => Promise<ImapFlow>,
    private readonly maxSize: () => number,
    private readonly global: Semaphore,
    /** How long an unused connection stays open. */
    private readonly idleCloseMs: () => number = () => 60_000,
    /** A connection went silent in the middle of a job (the network may be gone without a word). */
    private readonly onSilent: () => void = () => undefined,
  ) {}

  run<T>(priority: Priority, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(poolClosed());
    return new Promise<T>((resolve, reject) => {
      this.queues[priority].push({
        priority,
        run: fn as Job['run'],
        resolve: resolve as Job['resolve'],
        reject,
      });
      this.pump();
    });
  }

  /** Jobs of this lane that wait for a connection (not the ones that run). */
  pending(priority: Priority): number {
    return this.queues[priority].length;
  }

  private next(): Job | undefined {
    for (const p of PRIORITY_ORDER) {
      const j = this.queues[p].shift();
      if (j) return j;
    }
    return undefined;
  }

  private pump(): void {
    while (!this.closed && this.active < this.maxSize()) {
      const job = this.next();
      if (!job) return;
      this.active++;
      void this.execute(job);
    }
  }

  private async execute(job: Job): Promise<void> {
    const release = await this.global.acquire();
    let client: ImapFlow | null = null;
    try {
      const pooled = this.idle.pop();
      if (pooled) {
        clearTimeout(pooled.timer);
        client = pooled.client;
      }
      if (client && !client.usable) client = null;
      if (this.closed) throw poolClosed(); // closed while waiting for a slot: do not connect
      if (!client) client = await this.create();
      if (this.closed) throw poolClosed(); // closed while connecting: do not start work
      this.busy.add(client);
      const result = await job.run(client);
      job.resolve(result);
      this.giveBack(client);
    } catch (e) {
      if (client) this.discard(client);
      if (client && silent.has(client)) {
        this.dropIdle(); // most likely just as dead: the next job must not wait for them as well
        this.onSilent();
      }
      job.reject(e);
    } finally {
      if (client) this.busy.delete(client);
      release();
      this.active--;
      if (this.active === 0) for (const w of this.waitIdle.splice(0)) w();
      this.pump();
    }
  }

  private giveBack(client: ImapFlow): void {
    if (this.closed || !client.usable) {
      this.discard(client);
      return;
    }
    const timer = setTimeout(() => {
      this.idle = this.idle.filter((i) => i.client !== client);
      client.logout().catch(() => client.close());
    }, this.idleCloseMs());
    this.idle.push({ client, timer });
  }

  /** Take over a client that is already signed in; the next job uses it. */
  adopt(client: ImapFlow): void {
    this.giveBack(client);
  }

  /** Close the unused connections (after sleep they are most likely dead without knowing it). */
  dropIdle(): void {
    for (const i of this.idle.splice(0)) {
      clearTimeout(i.timer);
      this.discard(i.client);
    }
  }

  /** Close every connection, also the ones in use (their jobs fail and can be tried again). */
  dropAll(): void {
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
