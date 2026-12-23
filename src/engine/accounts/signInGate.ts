// A password belongs to a server. When the user moves an account to other servers, both change, one
// after the other. This gate makes that one step for everybody who signs in: whoever reads the account
// and its password together gets the old pair or the new pair, never a mix.
import type { Account } from '../../shared/ipc';
import type { Credential } from '../../shared/internal';
import { AppException } from '../../shared/errors';

export class SignInGate {
  /** The change that runs (or waits for its turn) per account. */
  private changing = new Map<string, Promise<unknown>>();
  private versions = new Map<string, number>();

  constructor(
    private readonly account: (id: string) => Account | null,
    private readonly credential: (id: string, forceRefresh: boolean) => Promise<Credential>,
  ) {}

  /** Change the account and / or its password. Readers wait; a second change waits for its turn. */
  async change<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const before = this.changing.get(id) ?? Promise.resolve();
    const run = before.then(fn);
    const over = run.catch(() => undefined);
    this.changing.set(id, over);
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
    try {
      return await run;
    } finally {
      if (this.changing.get(id) === over) this.changing.delete(id);
    }
  }

  /** The account and the password that belongs to it. */
  async read(id: string, forceRefresh = false): Promise<{ account: Account; cred: Credential }> {
    for (;;) {
      for (let c = this.changing.get(id); c; c = this.changing.get(id)) await c;
      const version = this.versions.get(id);
      const account = this.account(id);
      if (!account) throw new AppException('NOT_FOUND', 'The account was removed.');
      const cred = await this.credential(id, forceRefresh);
      // A change that started while we waited for the password: this pair may be mixed.
      if (this.versions.get(id) === version) return { account, cred };
    }
  }
}
