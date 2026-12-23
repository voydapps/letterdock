// The server said "not now" to a change (a locked mailbox, for example). That change waits for its next try, and what
// has nothing to do with it goes on. This is the list of what has to wait too, for one pass over the queue:
//   - every later change of the same mail (also of a second mail that looks the same: a search could mix them up);
//   - behind a folder change: every other folder change, and mail in that folder;
//   - a folder change behind mail that is still to go into, out of or away in that folder. Deleting or emptying a
//     folder too early would delete that mail for good.
// What was refused also rests until its own next try (`Resting`): a pass that starts because the user changed something
// else passes over it without asking the server. And a pass ends after some refusals: the next one passes over
// those and goes on behind them.
import { isFolderOp, type PendingOp } from './pendingQueue';

export interface OpPlaces {
  /** The server folders of a change of a mail (the source and the target of a move). */
  mail: string[];
  /** The folder that a folder change is about, before and after it. */
  folder: string[];
  delimiter: string | null;
}

/** After this many refused commands of one kind for the same folders, the others of that kind wait too. */
const ENOUGH = 2;
/** After this many refused commands the pass ends. */
const MAX_REFUSED = 6;

/** Nothing rests longer than this. A later time means that the clock was set back. */
const REST_MAX_MS = 5 * 60_000;

/** What was refused in the passes before, and when it may be tried again (Date.now()). One per account. */
export class Resting {
  private ops = new Map<PendingOp, number>();
  /** All changes of one kind for the same folders (see ENOUGH). */
  private kinds = new Map<string, number>();

  constructor(
    /** The pause after the tries that this change had. */
    readonly pauseOf: (op: PendingOp) => number,
  ) {}

  /** Forget what may be tried again. `all`: everything. */
  start(all: boolean): void {
    const now = Date.now();
    for (const m of [this.ops, this.kinds] as Map<unknown, number>[]) for (const [k, until] of m) if (all || until <= now || until - now > REST_MAX_MS) m.delete(k);
  }
  get any(): boolean {
    return this.ops.size + this.kinds.size > 0;
  }
  has(op: PendingOp, kind: string): boolean {
    return this.ops.has(op) || this.kinds.has(kind);
  }
  /** `kind`: set when all of that kind must rest too. */
  add(ops: readonly PendingOp[], kind: string | null): void {
    const until = Date.now() + Math.min(...ops.map(this.pauseOf));
    for (const op of ops) this.ops.set(op, until);
    if (kind !== null) this.kinds.set(kind, until);
  }
  /** How long until the first of them may be tried again. */
  next(): number {
    return Math.min(REST_MAX_MS, Math.max(0, Math.min(...this.ops.values(), ...this.kinds.values()) - Date.now()));
  }
}

export class HeldOps {
  private msgs = new Set<number>();
  private mails = new Set<string>();
  /** Folders of the mail that waits. */
  private mailIn = new Set<string>();
  /** Folders with a change that waits, and their delimiter. */
  private folders = new Map<string, string | null>();
  private tries = new Map<string, number>();
  private commands = 0;

  constructor(
    private readonly placesOf: (op: PendingOp) => OpPlaces,
    private readonly resting: Resting,
  ) {}

  /** Is there anything that waits? */
  get any(): boolean {
    return this.commands > 0 || this.resting.any;
  }
  /** The server refused so much that this pass should end. */
  get full(): boolean {
    return this.commands >= MAX_REFUSED;
  }

  /** The server refused these (one command). */
  refuse(ops: readonly PendingOp[]): void {
    this.commands++;
    for (const op of ops) this.hold(op);
    const k = this.kindOf(ops[0]!);
    const n = (this.tries.get(k) ?? 0) + 1;
    this.tries.set(k, n);
    this.resting.add(ops, n >= ENOUGH && !isFolderOp(ops[0]!) ? k : null);
  }

  /** Must this one wait? Then what comes behind it waits for it as well. */
  waits(op: PendingOp): boolean {
    if (!this.blocked(op)) return false;
    this.hold(op);
    return true;
  }

  private blocked(op: PendingOp): boolean {
    if (this.resting.any && this.resting.has(op, this.kindOf(op))) return true;
    const at = this.placesOf(op);
    if (isFolderOp(op)) return this.folders.size > 0 || [...this.mailIn].some((p) => at.folder.some((f) => within(p, f, at.delimiter)));
    return (
      idsOf(op).some((id) => this.msgs.has(id)) ||
      this.mails.has(mailOf(op)) ||
      [...this.folders].some(([f, d]) => at.mail.some((p) => within(p, f, d)))
    );
  }

  private hold(op: PendingOp): void {
    const at = this.placesOf(op);
    if (isFolderOp(op)) {
      for (const f of at.folder) this.folders.set(f, at.delimiter);
      return;
    }
    for (const id of idsOf(op)) this.msgs.add(id);
    this.mails.add(mailOf(op));
    for (const p of at.mail) this.mailIn.add(p);
  }

  private kindOf(op: PendingOp): string {
    return [op.kind, ...this.placesOf(op).mail].join('\n');
  }
}

type MailOp = Exclude<PendingOp, { kind: `folder${string}` }>;

/** The rows a change is about: Gmail hides other copies of a mail that goes to Trash. */
const idsOf = (op: MailOp): number[] => [op.p.msgId, ...(op.kind === 'move' ? (op.p.copies ?? []).map((c) => c.id) : [])];
const mailOf = (op: MailOp): string => op.p.key ?? op.p.mid ?? `#${op.p.msgId}`;
const within = (path: string, folder: string, delimiter: string | null): boolean =>
  path === folder || (delimiter !== null && path.startsWith(folder + delimiter));
