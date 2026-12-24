// Which mail of a sender a clean-up may move (DESIGN-SPEC 0.8 C0). The one place that decides it: the numbers in
// the dialog, the Senders page and the job itself all come from here.
//   - From this exact address, in the Inbox, Archive / All Mail or a folder of your own. Never Sent, Drafts, Spam,
//     Trash.
//   - Never flagged, pinned or snoozed.
//   - Gmail shows one message in several folders: that is one message (same Message-ID, date and size). It moves from
//     the best place (Inbox, own folder, All Mail), and a mark on any of its rows keeps it. In other accounts every
//     row is its own message.
//   - Only in accounts that have a Trash folder: nothing here deletes for good.
import type { Statement } from 'better-sqlite3';
import type { AccountId, EpochMs, FolderId, FolderRole, MessageId, SenderChoiceDays, SenderPeriod } from '../../shared/ipc';
import type { EngineContext } from '../context';
import { GMAIL_SQL, type MessageRow } from '../db/repos/messageRepo';
import { copyKey } from '../messages/identity';
import { DAY_MS, KEEP_DAYS, oneMail, senderAddress } from './senderMail';

export interface CleanItem {
  id: MessageId;
  accountId: AccountId;
  folderId: FolderId;
  folderName: string;
  role: FolderRole | null;
  address: string;
  mid: string | null;
  size: number | null;
  dateMs: EpochMs;
  internalMs: EpochMs;
  kept: 'flaggedPinned' | 'snoozed' | null;
}

export interface CleanFilter {
  accountIds?: readonly AccountId[];
  sinceMs?: EpochMs;
  /** Only mail that arrived up to this time. */
  arrivedUntilMs?: EpochMs;
  keepNewest?: boolean;
  /** Leave out mail that was stored here after this time. */
  asOf?: EpochMs;
}

interface Raw {
  id: number;
  accountId: string;
  folderId: number;
  folderName: string;
  role: FolderRole | null;
  mid: string | null;
  size: number | null;
  flagged: number;
  pinned: number | null;
  snoozed: number | null;
  dateMs: number;
  internalMs: number;
}

const MARKED = '(m.flag_flagged = 1 OR m.pinned_at IS NOT NULL OR m.snoozed_until IS NOT NULL)';
const PLACES = "(f.role IS NULL OR f.role IN ('inbox','archive','all','flagged'))";
const RANK = "CASE WHEN f.role = 'inbox' THEN 0 WHEN f.role IS NULL THEN 1 WHEN f.role IN ('archive','all') THEN 2 ELSE 3 END";
/** On Gmail a mark counts in every folder that shows the mail, also in one that a clean-up never touches (Sent). */
const PLACES_OR_MARKED = `(${PLACES} OR ${MARKED})`;
const HAS_TRASH = "EXISTS (SELECT 1 FROM folder t WHERE t.account_id = m.account_id AND t.role = 'trash')";
/** (All Mail last: a label called "Archive" is a place where the user put the mail, and it must leave that.) */
const rank = (r: FolderRole | null): number => (r === 'inbox' ? 0 : r === null ? 1 : r === 'archive' ? 2 : r === 'all' ? 2.5 : 3);

const HOUR_MS = 3_600_000;

/** From a full hour on, so the Senders page, the dialog and the job agree although some time passes between them. */
export function periodStart(now: EpochMs, period: SenderPeriod | undefined): EpochMs {
  return Math.floor(now / HOUR_MS) * HOUR_MS - (period === '30' ? 30 : period === '90' ? 90 : KEEP_DAYS) * DAY_MS;
}

/** The first moment a clean-up of this period takes; undefined: mail of any date. */
export function cleanSince(now: EpochMs, period: SenderPeriod | undefined): EpochMs | undefined {
  return period && period !== 'all' ? periodStart(now, period) : undefined;
}

export function arrivedBefore(now: EpochMs, days: SenderChoiceDays): EpochMs {
  return now - days * DAY_MS;
}

const newestFirst = (a: CleanItem, b: CleanItem): number => b.internalMs - a.internalMs || b.id - a.id;
const senderOf = (i: Pick<CleanItem, 'accountId' | 'address'>): string => `${i.accountId}\n${i.address}`;

/**
 * "Keep only the newest", checked again for every mail at the moment it moves. When the mail that was to stay is gone
 * by then (deleted on a phone, moved), the newest one that is still there stays instead: one always stays.
 */
export class NewestStays {
  private stays = new Map<string, { item: CleanItem; all: CleanItem[] }>();

  /** `isThere`: is this mail still where it counts? */
  constructor(private readonly isThere: (i: CleanItem) => boolean) {}

  /** All mail of one sender, also what has a mark. */
  add(items: readonly CleanItem[]): void {
    const by = new Map<string, CleanItem[]>();
    for (const i of items) {
      const l = by.get(senderOf(i));
      if (l) l.push(i);
      else by.set(senderOf(i), [i]);
    }
    for (const [k, l] of by) this.stays.set(k, { item: l.sort(newestFirst)[0]!, all: l });
  }

  mayGo(i: Pick<CleanItem, 'id' | 'accountId' | 'address'>): boolean {
    const s = this.stays.get(senderOf(i));
    if (!s) return false;
    if (!this.isThere(s.item)) {
      const next = s.all.find((x) => this.isThere(x));
      if (!next) return false;
      s.item = next;
    }
    return s.item.id !== i.id;
  }
}

export class CleanupMail {
  constructor(private readonly ctx: EngineContext) {}

  private rowsStmt?: Statement;

  gmailAccounts(): Set<AccountId> {
    return new Set(this.ctx.db.prepare(`SELECT a.id FROM account a WHERE ${GMAIL_SQL}`).pluck().all() as string[]);
  }

  /** The mail of one sender: `movable`, and `kept` because of a mark. `all`: before the limits of the filter. */
  of(
    address: string,
    f: CleanFilter = {},
    gmail: ReadonlySet<AccountId> = this.gmailAccounts(),
  ): { movable: CleanItem[]; kept: CleanItem[]; all: CleanItem[] } {
    this.rowsStmt ??= this.ctx.db.prepare(
      `SELECT m.id, m.account_id AS accountId, m.folder_id AS folderId, f.name AS folderName, f.role, m.message_id AS mid, m.size,
              m.flag_flagged AS flagged, m.pinned_at AS pinned, m.snoozed_until AS snoozed, m.date_ms AS dateMs, m.internal_ms AS internalMs
         FROM message m INDEXED BY idx_msg_from JOIN folder f ON f.id = m.folder_id
        WHERE m.from_addr = ? COLLATE NOCASE AND m.flag_deleted = 0 AND m.flag_draft = 0 AND ${PLACES_OR_MARKED} AND ${HAS_TRASH}`,
    );
    const only = f.accountIds ? new Set(f.accountIds) : null;
    const single: CleanItem[] = [];
    const shared = new Map<string, CleanItem>();
    for (const r of this.rowsStmt.all(address) as Raw[]) {
      if (only && !only.has(r.accountId)) continue;
      const item: CleanItem = {
        id: r.id,
        accountId: r.accountId,
        folderId: r.folderId,
        folderName: r.folderName,
        role: r.role,
        address,
        mid: r.mid,
        size: r.size,
        dateMs: r.dateMs,
        internalMs: r.internalMs,
        kept: r.flagged === 1 || r.pinned !== null ? 'flaggedPinned' : r.snoozed !== null ? 'snoozed' : null,
      };
      if (r.mid === null || !gmail.has(r.accountId)) {
        single.push(item);
        continue;
      }
      const key = copyKey({ account_id: r.accountId, message_id: r.mid, date_ms: r.dateMs, size: r.size });
      const cur = shared.get(key);
      if (!cur) {
        shared.set(key, item);
        continue;
      }
      const better = rank(item.role) - rank(cur.role) || item.folderId - cur.folderId;
      const best = better < 0 ? item : cur;
      best.kept = cur.kept === 'flaggedPinned' || item.kept === 'flaggedPinned' ? 'flaggedPinned' : (cur.kept ?? item.kept);
      shared.set(key, best);
    }
    let items = [...single, ...shared.values()].filter((i) => rank(i.role) < 3);
    // First, so that the newest mail is the one the user was shown, not one that came in since.
    if (f.asOf !== undefined) {
      const late = this.addedAfter(address, f.asOf);
      if (late.size > 0) items = items.filter((i) => !late.has(`${i.accountId}\n${oneMail(this.ctx.messages.row(i.id)!)}`));
    }
    const all = items;
    if (f.keepNewest) {
      const stays = new NewestStays(() => true);
      stays.add(all);
      items = items.filter((i) => stays.mayGo(i));
    }
    if (f.sinceMs !== undefined) items = items.filter((i) => i.dateMs >= f.sinceMs!);
    if (f.arrivedUntilMs !== undefined) items = items.filter((i) => i.internalMs <= f.arrivedUntilMs!);
    return { movable: items.filter((i) => i.kept === null), kept: items.filter((i) => i.kept !== null), all };
  }

  private addedAfter(address: string, ms: EpochMs): Set<string> {
    const rows = this.ctx.db
      .prepare('SELECT account_id AS a, mid FROM sender_mail WHERE address = ? AND added_ms > ?')
      .all(address, ms) as { a: string; mid: string }[];
    return new Set(rows.map((r) => `${r.a}\n${r.mid}`));
  }

  /**
   * How many messages `of(address).movable` and `of(address, { sinceMs }).movable` have, for many senders at once and
   * without reading the mail table (everything is in idx_msg_from).
   */
  counts(addresses: readonly string[], sinceMs?: EpochMs): Map<string, { all: number; inPeriod: number }> {
    const rows = this.ctx.db
      .prepare(
        `WITH hit AS (
           SELECT s.value AS address, m.account_id AS acc, ${RANK} AS place,
                  CASE WHEN m.message_id IS NOT NULL AND m.account_id IN (SELECT a.id FROM account a WHERE ${GMAIL_SQL})
                       THEN m.message_id ELSE m.id END AS one, m.date_ms AS at, m.size AS size,
                  ${MARKED} AS marked
             FROM json_each(?) s CROSS JOIN message m INDEXED BY idx_msg_from ON m.from_addr = s.value COLLATE NOCASE
             JOIN folder f ON f.id = m.folder_id
            WHERE m.flag_deleted = 0 AND m.flag_draft = 0 AND ${PLACES_OR_MARKED} AND ${HAS_TRASH}),
         mails AS (SELECT address, at FROM hit GROUP BY address, acc, one, at, size HAVING MAX(marked) = 0 AND MIN(place) < 3)
         SELECT address, COUNT(*) AS n, SUM(at >= ?) AS late FROM mails GROUP BY address`,
      )
      .all(JSON.stringify(addresses), sinceMs ?? Number.MIN_SAFE_INTEGER) as { address: string; n: number; late: number }[];
    return new Map(rows.map((r) => [r.address, { all: r.n, inPeriod: r.late }]));
  }

  /**
   * The same rules for one message at the moment of the change. `item` is what was planned: the message must
   * still be that mail, in that folder.
   */
  stillMovable(row: MessageRow, item: Pick<CleanItem, 'folderId' | 'mid' | 'address'>, gmail: ReadonlySet<AccountId>): boolean {
    if (row.folder_id !== item.folderId || row.message_id !== item.mid || senderAddress(row.from_addr) !== item.address) return false;
    if (row.flag_draft === 1) return false;
    if (gmail.has(row.account_id)) return !this.ctx.messages.copyMarked(row);
    return row.flag_flagged === 0 && row.pinned_at === null && row.snoozed_until === null;
  }

  /** Is this mail still in a folder that a clean-up looks at (or in this one)? */
  isThere(i: CleanItem, folderId?: FolderId): boolean {
    const r = this.ctx.messages.row(i.id);
    if (!r || r.flag_deleted === 1 || r.message_id !== i.mid || r.date_ms !== i.dateMs || senderAddress(r.from_addr) !== i.address) return false;
    if (folderId !== undefined) return r.folder_id === folderId;
    const f = this.ctx.folders.row(r.folder_id);
    return f !== null && (f.role === null || f.role === 'inbox' || f.role === 'archive' || f.role === 'all');
  }
}
