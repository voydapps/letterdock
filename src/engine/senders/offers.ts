// The quiet offer (DESIGN-SPEC 0.8 C4): the user deleted three messages of one sender within 30 days without
// opening them (one by one, or a few ticked ones; a big action does not count). At most one a day, once per sender,
// never for people the user writes to, never for a sender with a choice.
import type { AccountId } from '../../shared/ipc';
import type { EngineContext } from '../context';
import type { MessageRow } from '../db/repos/messageRepo';
import type { SenderChoices } from './choices';
import { DAY_MS, mailKey, senderAddress, type SenderMail } from './senderMail';

const NEEDED = 3;
const WINDOW_MS = 30 * DAY_MS;
/** Deletes remembered per sender. */
const MAX_REMEMBERED = 500;
/** The card is on screen for about this long: an undo in this time takes the offer back. */
const CARD_MS = 60_000;

interface Deleted {
  m: string;
  t: number;
}

export class SenderOffers {
  /** Senders of the action that runs now, with the account of the last message. */
  private touched = new Map<string, { accountId: AccountId; name: string | null }>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly mail: SenderMail,
    private readonly choices: SenderChoices,
  ) {}

  private read(address: string): { deletes: Deleted[]; offeredAt: number | null } {
    const r = this.ctx.db.prepare('SELECT deletes_json AS j, offered_at AS o FROM sender_offer WHERE address = ?').get(address) as
      | { j: string; o: number | null }
      | undefined;
    let deletes: Deleted[] = [];
    try {
      deletes = r ? (JSON.parse(r.j) as Deleted[]) : [];
    } catch {
      /* damaged: start again */
    }
    const from = this.ctx.now() - WINDOW_MS;
    return { deletes: deletes.filter((d) => d.t >= from), offeredAt: r?.o ?? null };
  }

  private write(address: string, deletes: Deleted[], offeredAt: number | null): void {
    this.ctx.db
      .prepare(
        `INSERT INTO sender_offer (address, deletes_json, offered_at) VALUES (?, ?, ?)
         ON CONFLICT(address) DO UPDATE SET deletes_json = excluded.deletes_json, offered_at = excluded.offered_at`,
      )
      .run(address, JSON.stringify(deletes), offeredAt);
  }

  /** The user moved these to Trash (inside the transaction). */
  deleted(rows: readonly MessageRow[]): void {
    const by = new Map<string, MessageRow[]>();
    for (const r of rows) {
      const address = senderAddress(r.from_addr);
      if (!address || this.mail.wasOpened(r)) continue;
      const list = by.get(address);
      if (list) list.push(r);
      else by.set(address, [r]);
    }
    const t = this.ctx.now();
    for (const [address, list] of by) {
      const cur = this.read(address);
      if (cur.offeredAt !== null) continue; // asked before: never again
      const have = new Set(cur.deletes.map((d) => d.m));
      for (const r of list) {
        const m = mailKey(r);
        if (!have.has(m)) cur.deletes.push({ m, t });
        have.add(m);
      }
      this.write(address, cur.deletes.slice(-MAX_REMEMBERED), null);
      const last = list[list.length - 1]!;
      this.touched.set(address, { accountId: last.account_id, name: last.from_name });
    }
  }

  /** These came out of Trash again (inside the transaction). */
  restored(rows: readonly MessageRow[]): void {
    const by = new Map<string, Set<string>>();
    for (const r of rows) {
      const address = senderAddress(r.from_addr);
      const set = by.get(address);
      if (set) set.add(mailKey(r));
      else by.set(address, new Set([mailKey(r)]));
    }
    for (const [address, back] of by) {
      const cur = this.read(address);
      const deletes = cur.deletes.filter((d) => !back.has(d.m));
      if (deletes.length === cur.deletes.length) continue;
      const withdraw = cur.offeredAt !== null && deletes.length < NEEDED && this.ctx.now() - cur.offeredAt < CARD_MS;
      this.write(address, deletes, withdraw ? null : cur.offeredAt);
      if (withdraw) this.ctx.hub.emit({ type: 'cleanup:offerWithdrawn', address });
    }
  }

  /** The action of the user is complete: at most one offer, for the sender with the most unopened deletes. */
  actionDone(): void {
    const touched = [...this.touched];
    this.touched.clear();
    if (touched.length === 0 || !this.ctx.settings().offerCleanup) return;
    const now = this.ctx.now();
    const last = this.ctx.db.prepare('SELECT MAX(offered_at) FROM sender_offer WHERE offered_at <= ?').pluck().get(now) as number | null;
    if (last !== null && now - last < DAY_MS) return; // (the deletes stay counted: the next one after that can bring the offer)
    const own = this.mail.ownAddresses();
    let best: { address: string; count: number; deletes: Deleted[]; accountId: AccountId; name: string | null } | null = null;
    for (const [address, info] of touched) {
      const cur = this.read(address);
      const count = cur.deletes.length;
      if (count < NEEDED || cur.offeredAt !== null || count <= (best?.count ?? 0)) continue;
      if (own.has(address) || this.mail.isPerson(address) || this.choices.row(address)) continue;
      best = { address, count, deletes: cur.deletes, ...info };
    }
    if (!best) return;
    this.write(best.address, best.deletes, now);
    this.ctx.hub.emit({
      type: 'cleanup:offer',
      address: best.address,
      name: this.mail.nameOf(best.address) ?? best.name,
      count: best.count,
      accountId: best.accountId,
    });
  }

  prune(): void {
    // A sender that was offered stays remembered for ever ("never asked again"); old deletes do not matter.
    const rows = this.ctx.db.prepare('SELECT address FROM sender_offer WHERE offered_at IS NULL').pluck().all() as string[];
    const del = this.ctx.db.prepare('DELETE FROM sender_offer WHERE address = ?');
    this.ctx.db.transaction(() => {
      for (const a of rows) if (this.read(a).deletes.length === 0) del.run(a);
    })();
  }
}
