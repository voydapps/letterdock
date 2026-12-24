// The order of the clicks. An action can wait for the server before it changes anything here (a command about the same
// mail is running), and what was clicked later must not go first when it deletes mail for good: Empty Trash or Spam,
// Delete folder, "delete for good". So every action takes its place when it comes in, before its first wait, and gives it
// back when its change is written here. (Not when the server has it: from there on the queue keeps the order.)
import type { AccountId, MessageId } from '../../shared/ipc';

export interface Turn {
  /** Its change is written, or it failed. More than once is fine. */
  end(): void;
}

interface Place extends Turn {
  readonly n: number;
  /** Null: it is not known. */
  readonly accounts: ReadonlySet<AccountId> | null;
  readonly ids: ReadonlySet<MessageId> | null;
  readonly folders: boolean;
  readonly over: Promise<void>;
}

const meet = <T>(a: ReadonlySet<T> | null, b: ReadonlySet<T> | null): boolean => {
  if (!a || !b) return true;
  const [few, many] = a.size < b.size ? [a, b] : [b, a];
  for (const x of few) if (many.has(x)) return true;
  return false;
};

export class Turns {
  private last = 0;
  /** In the order of the clicks. */
  private readonly open = new Set<Place>();

  /**
   * Call this before the first `await`. `ids`: the mail it is about, when that is known. `folders`: it changes folders.
   * An action that waits (`before`) must not be started by one that still has a place: only what the user clicks waits.
   */
  take(accounts: Iterable<AccountId> | null, about: { ids?: Iterable<MessageId>; folders?: boolean } = {}): Turn {
    let over!: () => void;
    const place: Place = {
      n: ++this.last,
      accounts: accounts && new Set(accounts),
      ids: about.ids ? new Set(about.ids) : null,
      folders: about.folders ?? false,
      over: new Promise<void>((r) => (over = r)),
      end: () => {
        this.open.delete(place);
        over();
      },
    };
    this.open.add(place);
    return place;
  }

  /** `work` has a place from now until it is over. */
  async during<T>(accounts: Iterable<AccountId> | null, work: () => Promise<T>): Promise<T> {
    const turn = this.take(accounts);
    try {
      return await work();
    } finally {
      turn.end();
    }
  }

  /** Wait for what was clicked before this one (`folders`: only for changes of folders). It never waits for a later one. */
  async before(turn: Turn, only: { folders?: boolean } = {}): Promise<void> {
    const me = turn as Place;
    const first = [...this.open].filter((p) => p.n < me.n && (!only.folders || p.folders) && meet(p.accounts, me.accounts) && meet(p.ids, me.ids));
    for (const p of first) await p.over;
  }

  /** The app closes: nobody waits any more. */
  stop(): void {
    for (const p of [...this.open]) p.end();
  }
}
