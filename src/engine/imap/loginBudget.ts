// How many refused logins a server gets to see from us. Mail servers lock an account, or block the
// whole IP address (fail2ban: usually 5 refused logins in 10 minutes), so there is one budget per
// account and one per server, shared by all accounts on it. A login that still runs may be refused
// too, so it takes a place until its answer is there.
import { findProviderByHost } from '../../shared/providers';

export class LoginBudget {
  private refusals: number[] = [];
  private running = 0;
  private waiters = new Set<() => void>();

  constructor(
    private readonly now: () => number,
    private readonly windowMs: number,
    /** Refused logins allowed per window. */
    readonly max: number,
  ) {}

  /**
   * Refusals that still count, oldest first. When the PC's clock was set back, a refusal can lie in the
   * future: it then counts as "just now", so nothing waits longer than one normal window.
   */
  private recent(): number[] {
    const now = this.now();
    this.refusals = this.refusals.map((at) => Math.min(at, now)).filter((at) => now - at < this.windowMs);
    return this.refusals;
  }

  /** When there are fewer than `limit` refusals in the window (0 = already now). */
  freeAt(limit: number): number {
    const r = this.recent();
    return r.length < limit ? 0 : r[r.length - limit]! + this.windowMs;
  }

  /** All places are taken by refusals and logins that wait for their answer. */
  full(limit: number): boolean {
    return this.recent().length + this.running >= limit;
  }

  begin(): void {
    this.running++;
  }

  /** The login is over. `counts`: the server refused it (or may have, and we did not see the answer). */
  end(counts: boolean): void {
    this.running--;
    if (counts) this.add();
    this.changed();
  }

  private add(): void {
    this.recent().push(this.now());
  }

  /**
   * A password that the user typed in a dialog was refused. It counts, but never takes the last place:
   * typing mistakes must not keep accounts that work from signing in.
   */
  addTyped(): void {
    if (this.recent().length < this.max - 1) this.add();
  }

  clear(): void {
    this.refusals = [];
    this.changed();
  }

  /** Calls `fn` once at the next change. Returns a function that forgets it. */
  onChange(fn: () => void): () => void {
    this.waiters.add(fn);
    return () => void this.waiters.delete(fn);
  }

  private changed(): void {
    const all = [...this.waiters];
    this.waiters.clear();
    for (const w of all) w();
  }
}

/** One budget per server name. */
export class HostBudgets {
  private hosts = new Map<string, LoginBudget>();

  constructor(
    private readonly now: () => number,
    private readonly o: { ms: number; maxPerHost: number; maxPerBigProvider: number },
  ) {}

  /** Big providers (Gmail, Outlook...) count per account; a private server usually blocks the address. */
  for(host: string): LoginBudget {
    const key = host.trim().toLowerCase();
    let b = this.hosts.get(key);
    if (!b) {
      const max = findProviderByHost(key) ? this.o.maxPerBigProvider : this.o.maxPerHost;
      this.hosts.set(key, (b = new LoginBudget(this.now, this.o.ms, max)));
    }
    return b;
  }
}
