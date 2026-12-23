// Who sends mail (DESIGN-SPEC 0.8 C2): the table `sender_mail` has one row per received mail and is kept up to
// date with every stored header, open and "mark as read". Counting reads one index, so the Senders page is
// quick with 50,000 messages. Mail that was here before this version is added by a slow, small-step pass.
import type { Statement } from 'better-sqlite3';
import type { AccountId, EpochMs } from '../../shared/ipc';
import { fold } from '../contacts/text';
import type { EngineContext } from '../context';
import type { HeaderInput, MessageRow } from '../db/repos/messageRepo';
import { rowKey } from '../messages/identity';

export const DAY_MS = 86_400_000;
export const KEEP_DAYS = 400;
/** Mail with a date line older than that is remembered this long: it may come after a preview or a choice. */
const KEEP_OLD_MS = 7 * DAY_MS;
const FILL_KEY = 'sender_fill_id_v1';
const FILL_DONE = 'done';
const FILL_ROWS = 2000;
/** A step of the pass stops after this long, whatever is left of its rows. */
const FILL_STEP_MS = 40;
const FILL_PAUSE_MS = 25;

/** Mail in these folders counts as received: Inbox, Archive, All Mail, own folders and Trash. */
export const RECEIVED = new Set<string | null>([null, 'inbox', 'archive', 'all', 'trash']);

/** The exact address, lower case for a to z only (SQLite compares like that too). */
export function senderAddress(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/[A-Z]+/g, (s) => s.toLowerCase());
}

type Mail = Pick<MessageRow, 'account_id' | 'message_id' | 'date_ms' | 'from_addr' | 'subject'>;

/** The Message-ID, else a fingerprint. Two different mails can have the same one. */
export function mailKey(r: Mail): string {
  return r.message_id ? r.message_id : `k:${rowKey(r)}`;
}

/** What tells one mail of an account from another: `mailKey`, the date and the size. */
export function oneMail(r: Mail & Pick<MessageRow, 'size'>): string {
  return `${mailKey(r)}\n${r.date_ms}\n${r.size ?? ''}`;
}

/** Totals of one sender over a period. */
export interface SenderTotals {
  address: string;
  name: string | null;
  mail: number;
  opened: number;
  lists: number;
  lastMs: EpochMs;
}

interface NewMail {
  accountId: string;
  mid: string;
  address: string;
  name: string | null;
  dateMs: number;
  opened: boolean;
  hasList: boolean;
  addedMs: number;
}

export class SenderMail {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private finished: Promise<void> = Promise.resolve();
  private fillState: { done: number; total: number } | null = null;

  constructor(private readonly ctx: EngineContext) {}

  // ---------- time ----------
  //
  // The clock of a PC can be wrong: a flat battery sets it years back, a wrong setting weeks ahead. Two rules:
  //   - "Was this stored before or after?" is answered by numbers that only go up (`nextStamp`, `stampNow`).
  //   - "Is this old enough?" believes the clock only up to a day after the newest mail that a server received
  //     (plus the time Letterdock has been running). So a clock that is ahead moves or deletes nothing early.

  private high: number | null = null;

  /** The highest number that was given so far. */
  private top(): number {
    this.high ??= this.ctx.db
      .prepare('SELECT MAX((SELECT COALESCE(MAX(added_ms), 0) FROM sender_mail), (SELECT COALESCE(MAX(created_at), 0) FROM sender_choice))')
      .pluck()
      .get() as number;
    return this.high;
  }

  /** For mail that is stored now: higher than every number given before. */
  nextStamp(): number {
    return (this.high = Math.max(this.ctx.now(), this.top() + 1));
  }

  /** Everything stored up to now has at most this number, everything stored later has a higher one. */
  stampNow(): number {
    return (this.high = Math.max(this.ctx.now(), this.top()));
  }

  private received: { startMs: number; newest: number; from: number } | null = null;

  private newestReceived(): { startMs: number; newest: number; from: number } {
    if (!this.received) {
      // Not Sent and Drafts: those copies carry the time of this PC.
      const newest = this.ctx.db
        .prepare(
          `SELECT COALESCE(MAX(m.internal_ms), 0) FROM message m INDEXED BY idx_msg_from
            WHERE m.folder_id IN (SELECT id FROM folder WHERE role IS NULL OR role NOT IN ('sent','drafts'))`,
        )
        .pluck()
        .get() as number;
      this.received = { startMs: performance.now(), newest, from: newest };
    }
    return this.received;
  }

  /** The time, but never later than what the mail servers make believable. */
  safeNow(): number {
    const r = this.newestReceived();
    if (r.newest === 0) return this.ctx.now();
    return Math.min(this.ctx.now(), Math.max(r.newest, r.from + (performance.now() - r.startMs)) + DAY_MS);
  }

  // ---------- upkeep ----------

  private readonly put = (m: NewMail): void => {
    if (!m.address || (m.addedMs === 0 && m.dateMs < this.ctx.now() - KEEP_DAYS * DAY_MS)) return;
    this.putStmt ??= this.ctx.db.prepare(
      `INSERT INTO sender_mail (account_id, mid, address, name, date_ms, opened, has_list, added_ms)
       VALUES (@accountId, @mid, @address, @name, @dateMs, @opened, @hasList, @addedMs)
       ON CONFLICT(account_id, mid) DO UPDATE SET
         opened = CASE WHEN quiet_read = 1 THEN opened ELSE MAX(opened, excluded.opened) END,
         has_list = MAX(has_list, excluded.has_list)`,
    );
    this.putStmt.run({ ...m, opened: m.opened ? 1 : 0, hasList: m.hasList ? 1 : 0 });
  };
  private putStmt?: Statement;

  /** Headers were stored (inside the transaction that stored them). */
  stored(rows: { id: number; h: HeaderInput }[]): void {
    const now = this.nextStamp();
    const received = this.newestReceived();
    const roles = new Map<number, string | null | undefined>();
    for (const { h } of rows) {
      if (!roles.has(h.folderId)) roles.set(h.folderId, this.ctx.folders.row(h.folderId)?.role);
      const role = roles.get(h.folderId);
      if (role !== undefined && role !== 'sent' && role !== 'drafts') received.newest = Math.max(received.newest, h.internalMs);
      if (h.from && this.sentAs) {
        const from = senderAddress(h.from.address);
        if ((role === 'sent' || this.sentFrom.has(from)) && !this.sentAs.has(from)) this.sentAs = null;
      }
      if (role === undefined || !RECEIVED.has(role) || h.flags.draft || !h.from) continue;
      this.put({
        accountId: h.accountId,
        mid: oneMail({ account_id: h.accountId, message_id: h.messageId, date_ms: h.dateMs, from_addr: h.from.address, subject: h.subject, size: h.size }),
        address: senderAddress(h.from.address),
        name: h.from.name?.trim() || null,
        dateMs: h.dateMs,
        opened: h.flags.seen,
        hasList: h.hasList === true,
        addedMs: now,
      });
    }
  }

  private bodyOpened(id: number): boolean {
    this.openedStmt ??= this.ctx.db.prepare('SELECT opened_at FROM body WHERE message_pk = ?').pluck();
    return typeof this.openedStmt.get(id) === 'number';
  }
  private openedStmt?: Statement;

  /** Make sure there is a row for this message (`added` 0: it was here before, or is old news). */
  ensure(r: MessageRow, added = 0): void {
    this.put({
      accountId: r.account_id,
      mid: oneMail(r),
      address: senderAddress(r.from_addr),
      name: r.from_name?.trim() || null,
      dateMs: r.date_ms,
      opened: r.flag_seen === 1 || this.bodyOpened(r.id),
      hasList: r.has_list === 1,
      addedMs: added,
    });
  }

  /** The user opened or read this message. */
  opened(r: MessageRow): void {
    this.ensure(r);
    this.ctx.db.prepare('UPDATE sender_mail SET opened = 1 WHERE account_id = ? AND mid = ? AND opened = 0').run(r.account_id, oneMail(r));
  }

  /** Found late: a clean-up that was counted before does not take it, also when the mail was known from another folder. */
  foundLate(rows: MessageRow[]): void {
    const now = this.nextStamp();
    const upd = this.ctx.db.prepare('UPDATE sender_mail SET added_ms = ? WHERE account_id = ? AND mid = ?');
    for (const r of rows) upd.run(now, r.account_id, oneMail(r));
  }

  /** The server says these were read (on another device). Does not count for mail that we marked in bulk. */
  seenOnServer(rows: MessageRow[]): void {
    const upd = this.ctx.db.prepare('UPDATE sender_mail SET opened = 1 WHERE account_id = ? AND mid = ? AND opened = 0 AND quiet_read = 0');
    for (const r of rows) upd.run(r.account_id, oneMail(r));
  }

  /** Marked as read without being opened. `rows` are as they were before. */
  readQuietly(rows: MessageRow[]): void {
    const upd = this.ctx.db.prepare('UPDATE sender_mail SET quiet_read = 1 WHERE account_id = ? AND mid = ? AND opened = 0');
    for (const r of rows) {
      this.ensure(r);
      upd.run(r.account_id, oneMail(r));
    }
  }

  /** Was this mail ever opened? */
  wasOpened(r: MessageRow): boolean {
    this.wasStmt ??= this.ctx.db.prepare('SELECT opened FROM sender_mail WHERE account_id = ? AND mid = ?').pluck();
    const v = this.wasStmt.get(r.account_id, oneMail(r)) as number | undefined;
    return v === undefined ? r.flag_seen === 1 || this.bodyOpened(r.id) : v === 1;
  }
  private wasStmt?: Statement;

  /** When this mail was first stored here. 0: long ago. */
  addedMs(r: MessageRow): number {
    return this.knownSince(r) ?? 0;
  }

  /** The same; null: this mail is not known. */
  knownSince(r: MessageRow): number | null {
    this.addedStmt ??= this.ctx.db.prepare('SELECT added_ms FROM sender_mail WHERE account_id = ? AND mid = ?').pluck();
    return (this.addedStmt.get(r.account_id, oneMail(r)) as number | undefined) ?? null;
  }
  private addedStmt?: Statement;

  prune(): void {
    const now = this.safeNow();
    const old = now - KEEP_DAYS * DAY_MS;
    this.ctx.db.prepare('DELETE FROM sender_mail WHERE date_ms < ? AND added_ms < ?').run(old, now - KEEP_OLD_MS);
    this.ctx.db.prepare('DELETE FROM cleanup_exempt WHERE by_user = 0 AND added_ms < ?').run(old);
  }

  // ---------- reading ----------

  private cache: { key: string; changes: number; rows: SenderTotals[] } | null = null;

  /** Every sender with mail since then. The newest name wins. */
  totals(sinceMs: EpochMs): SenderTotals[] {
    const db = this.ctx.db;
    const changes = db.prepare('SELECT total_changes()').pluck().get() as number;
    // "Since" moves with the clock: within the same minute the numbers are the same list.
    const key = String(Math.floor(sinceMs / 60_000));
    if (this.cache?.key === key && this.cache.changes === changes) return this.cache.rows;
    // One MAX(): SQLite then takes `name` from the row with the newest date.
    const rows = db
      .prepare(
        `SELECT address, name, COUNT(*) AS mail, SUM(opened) AS opened, SUM(has_list) AS lists, MAX(date_ms) AS lastMs
           FROM sender_mail INDEXED BY idx_sender_mail WHERE date_ms >= ? GROUP BY address`,
      )
      .all(sinceMs) as SenderTotals[];
    this.cache = { key, changes, rows };
    return rows;
  }

  nameOf(address: string): string | null {
    return (
      (this.ctx.db
        .prepare(`SELECT name FROM sender_mail WHERE address = ? AND name IS NOT NULL ORDER BY date_ms DESC LIMIT 1`)
        .pluck()
        .get(address) as string | undefined) ?? null
    );
  }

  accountsOf(address: string, sinceMs: EpochMs): AccountId[] {
    this.accountsStmt ??= this.ctx.db
      .prepare('SELECT DISTINCT account_id FROM sender_mail WHERE address = ? AND date_ms >= ? LIMIT 20')
      .pluck();
    return this.accountsStmt.all(address, sinceMs) as string[];
  }
  private accountsStmt?: Statement;

  /** Does the text of the search box fit this sender? Every word must be in the name or the address. */
  static matches(words: string[], address: string, name: string | null): boolean {
    if (words.length === 0) return true;
    const text = fold(`${name ?? ''}\n${address}`);
    return words.every((w) => text.includes(w));
  }

  // ---------- people and own addresses ----------

  /** The user wrote to this address or answered it, on any account. */
  isPerson(address: string): boolean {
    this.personStmt ??= this.ctx.db.prepare('SELECT 1 FROM sender_person WHERE address = ? OR address = ?').pluck();
    return this.personStmt.get(address, address.toLowerCase()) !== undefined;
  }
  private personStmt?: Statement;

  private sentAs: Set<string> | null = null;
  /** Every address with mail in Sent, also the ones that are not the user's. */
  private sentFrom = new Set<string>();

  /**
   * Every address that is the user's: of the accounts, the sign-in names, and what they send mail from. A newsletter
   * that was filed in Sent is still a sender: so for that last one there must be more mail in Sent than was received from
   * it, or a mail that is in Sent and in another folder too (a copy that the user sent to themselves).
   */
  ownAddresses(): Set<string> {
    if (!this.sentAs) {
      const sent = this.ctx.db
        .prepare(
          `SELECT lower(trim(m.from_addr)) AS address, COUNT(*) AS n,
                  MAX(m.message_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM message c INDEXED BY idx_msg_msgid JOIN folder f ON f.id = c.folder_id
                     WHERE c.message_id = m.message_id AND c.account_id = m.account_id AND f.role IS NOT 'sent' AND f.role IS NOT 'drafts'
                       AND f.role IS NOT 'all')) AS copied
             FROM message m
            WHERE m.folder_id IN (SELECT id FROM folder WHERE role = 'sent') AND m.from_addr IS NOT NULL AND m.flag_draft = 0
            GROUP BY 1`,
        )
        .all() as { address: string; n: number; copied: number }[];
      this.sentFrom = new Set(sent.map((s) => s.address));
      const got = this.ctx.db.prepare('SELECT COUNT(*) FROM sender_mail WHERE address = ?').pluck();
      this.sentAs = new Set(sent.filter((s) => s.copied === 1 || s.n > (got.get(s.address) as number)).map((s) => s.address));
    }
    const out = new Set(this.sentAs);
    for (const a of this.ctx.accounts.list()) {
      out.add(senderAddress(a.email));
      if (a.username.includes('@')) out.add(senderAddress(a.username));
    }
    out.delete('');
    return out;
  }

  // ---------- the first count ----------

  /** The pass over older mail: how far it is, or null when it is done. */
  counting(): { done: number; total: number } | null {
    return this.cursor() === FILL_DONE ? null : (this.fillState ?? { done: 0, total: this.todo(0) });
  }

  private cursor(): string {
    return (this.ctx.db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(FILL_KEY) as string | undefined) ?? '0';
  }

  private saveCursor(v: string): void {
    this.ctx.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(FILL_KEY, v);
  }

  private todo(after: number): number {
    return this.ctx.db.prepare('SELECT COUNT(*) FROM message WHERE id > ?').pluck().get(after) as number;
  }

  /** Runs a while after the start, in steps of at most 2,000 rows or about 40 ms. Goes on where it stopped. */
  startFill(delayMs: number): void {
    if (this.cursor() === FILL_DONE) return;
    this.finished = new Promise<void>((resolve) => {
      const step = () => {
        this.timer = null;
        if (this.stopped) return resolve();
        let more: boolean;
        try {
          more = this.fillStep();
        } catch (e) {
          this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'counting the senders failed; it goes on at the next start');
          return resolve();
        }
        if (!more) return resolve();
        this.timer = setTimeout(step, FILL_PAUSE_MS);
        this.timer.unref?.();
      };
      this.timer = setTimeout(step, delayMs);
      this.timer.unref?.();
    });
  }

  /** One step. False: everything is counted. */
  fillStep(): boolean {
    const cur = this.cursor();
    if (cur === FILL_DONE) return false;
    const after = Number(cur);
    this.fillState ??= { done: 0, total: this.todo(after) };
    this.fillStmt ??= this.ctx.db.prepare(
      `SELECT m.*, f.role AS frole FROM message m JOIN folder f ON f.id = m.folder_id WHERE m.id > ? ORDER BY m.id LIMIT ?`,
    );
    const lists = this.ctx.db.prepare(`SELECT list_headers FROM body WHERE message_pk = ?`).pluck();
    const setList = this.ctx.db.prepare('UPDATE message SET has_list = ? WHERE id = ?');
    let last = after;
    let n = 0;
    this.ctx.db.transaction(() => {
      const t0 = performance.now();
      // Small pages: the statement must be finished before the rows are written.
      while (n < FILL_ROWS && performance.now() - t0 < FILL_STEP_MS) {
        const rows = this.fillStmt!.all(last, 50) as (MessageRow & { frole: string | null })[];
        for (const r of rows) {
          if (r.has_list === null && r.body_state === 'cached') {
            r.has_list = hasListHeader(lists.get(r.id) as string | null | undefined);
            if (r.has_list !== null) setList.run(r.has_list, r.id);
          }
          if (RECEIVED.has(r.frole) && r.flag_draft === 0) this.ensure(r);
          last = r.id;
          n++;
        }
        if (rows.length < 50) {
          last = -1;
          break;
        }
      }
      this.saveCursor(last < 0 ? FILL_DONE : String(last));
    })();
    this.fillState.done += n;
    const { done, total } = this.fillState;
    this.ctx.hub.emit({ type: 'senders:progress', done: last < 0 ? Math.max(done, total) : done, total: Math.max(done, total) });
    if (last < 0) this.fillState = null;
    return last >= 0;
  }
  private fillStmt?: Statement;

  whenFilled(): Promise<void> {
    return this.finished;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** From the headers that were kept when the body was downloaded. Null: not known. */
function hasListHeader(json: string | null | undefined): number | null {
  if (!json) return null;
  try {
    return (JSON.parse(json) as { lu?: string }).lu ? 1 : 0;
  } catch {
    return null;
  }
}
