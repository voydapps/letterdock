// The server said "not now" to a change (a locked mailbox, for example). That change waits for its next try, and what
// has nothing to do with it goes on. This is the list of what has to wait too, for one pass over the queue:
//   - every later change of the same mail (also of a second mail that looks the same: a search could mix them up);
//   - behind a folder change: every other folder change, and mail in that folder;
//   - a folder change behind mail that is still to go into, out of or away in that folder. Deleting or emptying a
//     folder too early would delete that mail for good.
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

export class HeldOps {
  /** The changes that the server refused in this pass. */
  readonly refused: PendingOp[] = [];
  private msgs = new Set<number>();
  private mails = new Set<string>();
  /** Folders of the mail that waits. */
  private mailIn = new Set<string>();
  /** Folders with a change that waits, and their delimiter. */
  private folders = new Map<string, string | null>();
  private tries = new Map<string, number>();

  constructor(private readonly placesOf: (op: PendingOp) => OpPlaces) {}

  get size(): number {
    return this.refused.length;
  }

  /** The server refused these (one command). */
  refuse(ops: readonly PendingOp[]): void {
    this.refused.push(...ops);
    for (const op of ops) this.hold(op);
    const k = this.kindOf(ops[0]!);
    this.tries.set(k, (this.tries.get(k) ?? 0) + 1);
  }

  /** Must this one wait? Then what comes behind it waits for it as well. */
  waits(op: PendingOp): boolean {
    if (!this.blocked(op)) return false;
    this.hold(op);
    return true;
  }

  private blocked(op: PendingOp): boolean {
    const at = this.placesOf(op);
    if (isFolderOp(op)) return this.folders.size > 0 || [...this.mailIn].some((p) => at.folder.some((f) => within(p, f, at.delimiter)));
    return (
      idsOf(op).some((id) => this.msgs.has(id)) ||
      this.mails.has(mailOf(op)) ||
      [...this.folders].some(([f, d]) => at.mail.some((p) => within(p, f, d))) ||
      (this.tries.get(this.kindOf(op)) ?? 0) >= ENOUGH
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
