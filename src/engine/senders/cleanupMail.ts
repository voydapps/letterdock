// Which mail of a sender a clean-up may move (DESIGN-SPEC 0.8 C0). The one place that decides it: the numbers in
// the dialog, the Senders page and the job itself all come from here.
//   - From this exact address, in the Inbox, Archive / All Mail or a folder of your own. Never Sent, Drafts, Spam,
//     Trash.
//   - Never flagged, pinned or snoozed.
//   - Gmail shows one message in several folders: that is one message. It moves from the best place (Inbox, own
//     folder, All Mail), and a mark on any of its rows keeps it. In other accounts every row is its own message.
//   - Only in accounts that have a Trash folder: nothing here deletes for good.
import type { Statement } from 'better-sqlite3';
import type { AccountId, EpochMs, FolderId, FolderRole, MessageId, SenderChoiceDays, SenderPeriod } from '../../shared/ipc';
import type { EngineContext } from '../context';
import { GMAIL_SQL, type MessageRow } from '../db/repos/messageRepo';
import { DAY_MS, KEEP_DAYS, mailKey, senderAddress, type SenderMail } from './senderMail';

export interface CleanItem {
  id: MessageId;
  accountId: AccountId;
  folderId: FolderId;
  folderName: string;
  role: FolderRole | null;
  address: string;
  mid: string | null;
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
  flagged: number;
  pinned: number | null;
  snoozed: number | null;
  dateMs: number;
  internalMs: number;
}

const PLACES = "(f.role IS NULL OR f.role IN ('inbox','archive','all','flagged'))";
const RANK = "CASE WHEN f.role = 'inbox' THEN 0 WHEN f.role IS NULL THEN 1 WHEN f.role = 'flagged' THEN 3 ELSE 2 END";
const HAS_TRASH = "EXISTS (SELECT 1 FROM folder t WHERE t.account_id = m.account_id AND t.role = 'trash')";
const rank = (r: FolderRole | null): number => (r === 'inbox' ? 0 : r === null ? 1 : r === 'flagged' ? 3 : 2);

export function periodStart(now: EpochMs, period: SenderPeriod | undefined): EpochMs {
  return now - (period === '30' ? 30 : period === '90' ? 90 : KEEP_DAYS) * DAY_MS;
}

export function arrivedBefore(now: EpochMs, days: SenderChoiceDays): EpochMs {
  return now - days * DAY_MS;
}

export class CleanupMail {
  constructor(
    private readonly ctx: EngineContext,
    private readonly mail: SenderMail,
  ) {}

  private rowsStmt?: Statement;
  private keptStmt?: Statement;

  gmailAccounts(): Set<AccountId> {
    return new Set(this.ctx.db.prepare(`SELECT a.id FROM account a WHERE ${GMAIL_SQL}`).pluck().all() as string[]);
  }

  /** The mail of one sender: `movable`, and `kept` because of a mark. */
  of(address: string, f: CleanFilter = {}, gmail: ReadonlySet<AccountId> = this.gmailAccounts()): { movable: CleanItem[]; kept: CleanItem[] } {
    this.rowsStmt ??= this.ctx.db.prepare(
      `SELECT m.id, m.account_id AS accountId, m.folder_id AS folderId, f.name AS folderName, f.role, m.message_id AS mid,
              m.flag_flagged AS flagged, m.pinned_at AS pinned, m.snoozed_until AS snoozed, m.date_ms AS dateMs, m.internal_ms AS internalMs
         FROM message m INDEXED BY idx_msg_from JOIN folder f ON f.id = m.folder_id
        WHERE m.from_addr = ? COLLATE NOCASE AND m.flag_deleted = 0 AND m.flag_draft = 0 AND ${PLACES} AND ${HAS_TRASH}`,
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
        dateMs: r.dateMs,
        internalMs: r.internalMs,
        kept: r.flagged === 1 || r.pinned !== null ? 'flaggedPinned' : r.snoozed !== null ? 'snoozed' : null,
      };
      if (r.mid === null || !gmail.has(r.accountId)) {
        single.push(item);
        continue;
      }
      const key = `${r.accountId}\n${r.mid}`;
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
    let items = [...single, ...shared.values()].filter((i) => i.role !== 'flagged');
    // First, so that the newest mail is the one the user was shown, not one that came in since.
    if (f.asOf !== undefined) {
      const late = this.addedAfter(address, f.asOf);
      if (late.size > 0) items = items.filter((i) => !late.has(`${i.accountId}\n${this.keyOf(i)}`));
    }
    if (f.keepNewest) {
      const newest = new Map<AccountId, CleanItem>();
      for (const i of items) {
        const n = newest.get(i.accountId);
        if (!n || i.internalMs > n.internalMs || (i.internalMs === n.internalMs && i.id > n.id)) newest.set(i.accountId, i);
      }
      const stay = new Set(newest.values());
      items = items.filter((i) => !stay.has(i));
    }
    if (f.sinceMs !== undefined) items = items.filter((i) => i.dateMs >= f.sinceMs!);
    if (f.arrivedUntilMs !== undefined) items = items.filter((i) => i.internalMs <= f.arrivedUntilMs!);
    return { movable: items.filter((i) => i.kept === null), kept: items.filter((i) => i.kept !== null) };
  }

  private keyOf(i: CleanItem): string {
    return i.mid ? i.mid : mailKey(this.ctx.messages.row(i.id)!);
  }

  private addedAfter(address: string, ms: EpochMs): Set<string> {
    const rows = this.ctx.db
      .prepare('SELECT account_id AS a, mid FROM sender_mail WHERE address = ? AND added_ms > ?')
      .all(address, ms) as { a: string; mid: string }[];
    return new Set(rows.map((r) => `${r.a}\n${r.mid}`));
  }

  /**
   * How many messages `of(address).movable` has, for many senders at once and without reading the mail table
   * (everything is in idx_msg_from).
   */
  counts(addresses: readonly string[]): Map<string, number> {
    const rows = this.ctx.db
      .prepare(
        `WITH hit AS (
           SELECT s.value AS address, m.account_id AS acc, ${RANK} AS place,
                  CASE WHEN m.message_id IS NOT NULL AND m.account_id IN (SELECT a.id FROM account a WHERE ${GMAIL_SQL})
                       THEN m.message_id ELSE m.id END AS one,
                  (m.flag_flagged = 1 OR m.pinned_at IS NOT NULL OR m.snoozed_until IS NOT NULL) AS marked
             FROM json_each(?) s CROSS JOIN message m INDEXED BY idx_msg_from ON m.from_addr = s.value COLLATE NOCASE
             JOIN folder f ON f.id = m.folder_id
            WHERE m.flag_deleted = 0 AND m.flag_draft = 0 AND ${PLACES} AND ${HAS_TRASH}),
         mails AS (SELECT address FROM hit GROUP BY address, acc, one HAVING MAX(marked) = 0 AND MIN(place) < 3)
         SELECT address, COUNT(*) AS n FROM mails GROUP BY address`,
      )
      .all(JSON.stringify(addresses)) as { address: string; n: number }[];
    return new Map(rows.map((r) => [r.address, r.n]));
  }

  /**
   * The same rules for one message at the moment of the change. `item` is what was planned: the message must
   * still be that mail, in that folder.
   */
  stillMovable(row: MessageRow, item: Pick<CleanItem, 'folderId' | 'mid' | 'address'>, gmail: ReadonlySet<AccountId>): boolean {
    if (row.folder_id !== item.folderId || row.message_id !== item.mid || senderAddress(row.from_addr) !== item.address) return false;
    if (row.flag_draft === 1 || row.flag_flagged === 1 || row.pinned_at !== null || row.snoozed_until !== null) return false;
    if (row.message_id === null || !gmail.has(row.account_id)) return true;
    this.keptStmt ??= this.ctx.db
      .prepare(
        `SELECT 1 FROM message WHERE message_id = ? AND account_id = ? AND flag_deleted = 0
            AND (flag_flagged = 1 OR pinned_at IS NOT NULL OR snoozed_until IS NOT NULL) LIMIT 1`,
      )
      .pluck();
    return this.keptStmt.get(row.message_id, row.account_id) === undefined;
  }
}
