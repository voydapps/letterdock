// The part of the imapflow client that folder sync uses, in memory, with a live mailbox object as imapflow has it.
// No network: a test can change the "server" at the exact moment of any command.
import type { ImapFlow } from 'imapflow';
import { syncFolder } from '../../src/engine/imap/syncFolder';
import { makeAccount, makeCtx } from '../helpers';

export interface FakeMsg {
  uid: number;
  flags: Set<string>;
  internalDate: Date;
  modseq: bigint;
  subject: string;
}

export class FakeImap {
  msgs: FakeMsg[] = [];
  uidValidity = 100n;
  condstore = false;
  usable = true;
  /** What the server says about UIDNEXT, given the right number. */
  tellUidNext: (right: number) => number | undefined = (right) => right;
  /** Mail that cannot be read: the whole FETCH is answered with NO, or this mail is left out of the answer. */
  refuses = new Set<number>();
  silent = new Set<number>();
  /** SEARCH HEADER works, or is refused together with the slow way (reading the list). */
  byMessageId: boolean | 'refused' = false;
  /** More about the refusal. */
  refusal: object = {};
  /** Mails with this subject all have the same Message-ID. */
  sameId = new Set<string>();
  /** Every question that was asked, with the UIDs it named. */
  asked: string[] = [];
  /** The range of every FETCH. */
  fetched: string[] = [];
  modseq = 1n;
  calls: string[] = [];
  failFetchAfter: number | null = null;
  /** Something that happens on the server just before it answers this command ("search", "fetch", ...). */
  before: Record<string, (() => void) | undefined> = {};
  /** The same, just after the answer was made. */
  after: Record<string, (() => void) | undefined> = {};
  private fetches = 0;
  /** The highest UID ever: UIDNEXT never goes back. */
  top = 0;
  /**
   * The open mailbox. As in imapflow this is one live object: its numbers follow what the server
   * reports while other commands run.
   */
  mailbox: { exists: number; uidNext: number; highestModseq: bigint | undefined } | null = null;

  /** The answer to a command also tells how many messages there are now. */
  private answer<T>(call: string, make: () => T): T {
    this.calls.push(call);
    this.before[call]?.();
    const res = make();
    this.after[call]?.();
    if (this.mailbox) this.mailbox.exists = this.msgs.length;
    return res;
  }

  add(uid: number, daysAgo = 1, flags: string[] = []): void {
    this.modseq++;
    this.top = Math.max(this.top, uid);
    this.msgs.push({
      uid,
      flags: new Set(flags),
      internalDate: new Date(1_700_000_000_000 - daysAgo * 86_400_000),
      modseq: this.modseq,
      subject: `msg ${uid}`,
    });
  }
  setFlags(uid: number, flags: string[]): void {
    this.modseq++;
    const m = this.msgs.find((x) => x.uid === uid)!;
    m.flags = new Set(flags);
    m.modseq = this.modseq;
  }
  expunge(uid: number, bumpModseq = true): void {
    if (bumpModseq) this.modseq++;
    this.msgs = this.msgs.filter((m) => m.uid !== uid);
  }
  get maxUid(): number {
    return this.msgs.reduce((a, m) => Math.max(a, m.uid), 0);
  }

  async mailboxOpen() {
    this.calls.push('open');
    this.before.open?.();
    this.mailbox = null;
    const mailbox = {
      path: 'INBOX',
      uidValidity: this.uidValidity,
      uidNext: this.tellUidNext(this.top + 1) as number,
      exists: this.msgs.length,
      highestModseq: this.condstore ? this.modseq : undefined,
    };
    this.mailbox = mailbox;
    this.after.open?.();
    return mailbox;
  }

  private expand(range: string): Set<number> {
    const out = new Set<number>();
    for (const part of range.split(',')) {
      const [a, b] = part.split(':');
      const lo = a === '*' ? this.maxUid : Number(a);
      const hi = b === undefined ? lo : b === '*' ? this.maxUid : Number(b);
      for (let u = Math.min(lo, hi); u <= Math.max(lo, hi); u++) out.add(u);
    }
    return out;
  }

  private idOf(m: FakeMsg): string {
    return this.sameId.has(m.subject) ? `<${m.subject}@x>` : `<${m.subject.replace('msg ', '')}@x>`;
  }

  // eslint-disable-next-line require-yield
  async *fetch(): AsyncGenerator<never> {
    throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', ...this.refusal });
  }

  async search(q: { since?: Date; before?: Date; uid?: string; header?: Record<string, string> }): Promise<number[]> {
    if (q.header && this.byMessageId === 'refused') return false as never;
    this.asked.push(`search ${q.uid ?? ''}${q.since ? ' since' : ''}`.replace('  ', ' '));
    return this.answer('search', () => {
      let list = this.msgs;
      // (A whole day, as on a real server.)
      if (q.since) list = list.filter((m) => m.internalDate.getTime() >= Math.floor(q.since!.getTime() / 86_400_000) * 86_400_000);
      if (q.header) list = list.filter((m) => this.idOf(m) === q.header!['message-id']);
      if (q.uid) {
        const set = this.expand(q.uid);
        list = list.filter((m) => set.has(m.uid));
      }
      return list.map((m) => m.uid);
    });
  }

  async fetchAll(range: string, query: Record<string, unknown>, opts: { changedSince?: bigint }) {
    this.fetches++;
    if (this.failFetchAfter !== null && this.fetches > this.failFetchAfter) {
      throw new Error('connection lost');
    }
    this.fetched.push(range);
    if (query.envelope && this.msgs.some((m) => this.refuses.has(m.uid) && this.expand(range).has(m.uid))) {
      throw Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'Some messages could not be FETCHed (Failure)' });
    }
    const call = opts.changedSince !== undefined ? 'fetch-changedsince' : query.envelope ? 'fetch' : 'fetch-flags';
    return this.answer(call, () => this.rows(range, query, opts));
  }

  private rows(range: string, query: Record<string, unknown>, opts: { changedSince?: bigint }) {
    const set = this.expand(range);
    const found = this.msgs
      .filter((m) => set.has(m.uid))
      .filter((m) => opts.changedSince === undefined || m.modseq > opts.changedSince)
      .filter((m) => !query.envelope || !this.silent.has(m.uid));
    for (const m of found) {
      const mb = this.mailbox;
      if (!mb) continue;
      if (mb.uidNext <= m.uid) mb.uidNext = m.uid + 1;
      if (this.condstore && (mb.highestModseq ?? 0n) < m.modseq) mb.highestModseq = m.modseq;
    }
    return found.map((m) => ({
      seq: m.uid,
      uid: m.uid,
      flags: m.flags,
      size: 500,
      internalDate: m.internalDate,
      modseq: this.condstore ? m.modseq : undefined,
      ...(query.envelope
        ? {
            envelope: {
              subject: m.subject,
              messageId: this.idOf(m),
              date: m.internalDate,
              from: [{ name: 'A', address: 'a@x.com' }],
              to: [{ address: 'me@example.com' }],
            },
            bodyStructure: { type: 'text/plain' },
          }
        : {}),
    }));
  }
}

export function setupSync(role: 'inbox' | 'drafts' | null = 'inbox') {
  const t = makeCtx();
  t.ctx.accounts.insert(makeAccount(), 1);
  t.ctx.folders.syncListed('acc-1', [
    {
      path: role === 'inbox' ? 'INBOX' : 'Other',
      name: role === 'inbox' ? 'INBOX' : 'Other',
      delimiter: '/',
      role,
      subscribed: true,
      selectable: true,
    },
  ]);
  const folder = () => t.ctx.folders.rowsForAccount('acc-1')[0];
  const fake = new FakeImap();
  const run = () => syncFolder(t.ctx, fake as unknown as ImapFlow, folder(), 90);
  const uids = () => t.ctx.messages.flagRows(folder().id).map((r) => r.uid);
  return { ...t, fake, run, folder, uids };
}
