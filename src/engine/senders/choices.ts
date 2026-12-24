// Choices for the next mail of a sender (DESIGN-SPEC 0.8 C3): always to Trash, keep only the newest, to Trash
// after some days. Exact address, all accounts, Inbox only, and only while Letterdock runs.
//
// The rules, all checked in the same step as the move:
//   - never flagged, pinned or snoozed mail, never a conversation the user took part in;
//   - every mail at most once: `cleanup_exempt` gets it in the transaction of the move. What the user moves into
//     the Inbox or takes out of Trash is exempt too, also on another device when that can be seen, so mail that was
//     brought back stays;
//   - mail that was missing here and was found later (imap/gapCheck.ts) is left alone;
//   - a new account waits until its Sent folder was read: before that nobody knows who the user writes to;
//   - "too old" believes the clock only as far as the mail servers confirm it (SenderMail.safeNow);
//   - "always to Trash" only takes mail that arrived after the choice was made;
//   - a person the user writes to: nothing moves until they confirm it (`paused`).
import { createHash } from 'node:crypto';
import type { AccountId, MessageId, SenderChoice, SenderChoiceDays, SenderChoiceMode, SenderChoiceSetRes, SenderChoiceValue } from '../../shared/ipc';
import type { Statement } from 'better-sqlite3';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import type { MessageRow } from '../db/repos/messageRepo';
import { isNeverSynced } from '../imap/findByMessageId';
import { breathe, inParts, pacer, PartSize, type ActionService } from '../messages/actionService';
import type { CleanupLog } from './cleanupLog';
import { arrivedBefore, NewestStays, type CleanItem, type CleanupMail } from './cleanupMail';
import { senderAddress, type SenderMail } from './senderMail';

/** Mail that the server got shortly before the choice (by its own clock) and that we had not seen yet. */
const CLOCK_SLACK_MS = 5 * 60_000;

interface ChoiceRow {
  address: string;
  mode: SenderChoiceMode;
  days: SenderChoiceDays | null;
  created_at: number;
  from_ms: number;
  person_ok: number;
  moved: number;
}

export class SenderChoices {
  private lane: Promise<unknown> = Promise.resolve();
  /** Accounts whose Inbox was looked at completely since the start. */
  private caughtUp = new Set<AccountId>();
  private stopped = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly actions: ActionService,
    private readonly mail: SenderMail,
    private readonly clean: CleanupMail,
    private readonly log: CleanupLog,
    private readonly changed: () => void,
  ) {}

  // ---------- list and edit ----------

  private rows(): ChoiceRow[] {
    return this.ctx.db.prepare('SELECT * FROM sender_choice ORDER BY address').all() as ChoiceRow[];
  }

  row(address: string): ChoiceRow | null {
    return (this.ctx.db.prepare('SELECT * FROM sender_choice WHERE address = ?').get(address) as ChoiceRow | undefined) ?? null;
  }

  private paused(r: ChoiceRow): boolean {
    return r.person_ok === 0 && this.mail.isPerson(r.address);
  }

  private toChoice(r: ChoiceRow): SenderChoice {
    return {
      address: r.address,
      name: this.mail.nameOf(r.address),
      mode: r.mode,
      days: r.days,
      createdAt: r.created_at,
      moved: r.moved,
      personOk: r.person_ok === 1,
      paused: this.paused(r),
    };
  }

  list(): SenderChoice[] {
    return this.rows()
      .map((r) => this.toChoice(r))
      .sort((a, b) => (a.name ?? a.address).localeCompare(b.name ?? b.address));
  }

  get(address: string): SenderChoice | null {
    const r = this.row(address);
    return r ? this.toChoice(r) : null;
  }

  set(addresses: readonly string[], value: SenderChoiceValue, personOk: boolean): SenderChoiceSetRes {
    const own = this.mail.ownAddresses();
    const done: string[] = [];
    const skipped: string[] = [];
    const put = this.ctx.db.prepare(
      `INSERT INTO sender_choice (address, mode, days, created_at, from_ms, person_ok) VALUES (@address, @mode, @days, @now, @from, @ok)
       ON CONFLICT(address) DO UPDATE SET
         from_ms = CASE WHEN mode = excluded.mode THEN from_ms ELSE excluded.from_ms END,
         created_at = CASE WHEN mode = excluded.mode THEN created_at ELSE excluded.created_at END,
         mode = excluded.mode, days = excluded.days, person_ok = MAX(person_ok, excluded.person_ok)`,
    );
    const now = this.mail.stampNow();
    const from = this.mail.safeNow();
    this.ctx.db.transaction(() => {
      for (const address of new Set(addresses.map(senderAddress))) {
        const person = this.mail.isPerson(address);
        if (!address || own.has(address) || (person && !personOk)) {
          skipped.push(address);
          continue;
        }
        put.run({ address, mode: value.mode, days: value.mode === 'age' ? value.days! : null, now, from, ok: personOk && person ? 1 : 0 });
        done.push(address);
      }
    })();
    if (done.length > 0) this.changed();
    return { set: done.map((a) => this.get(a)!), skipped };
  }

  remove(addresses: readonly string[]): SenderChoice[] {
    const gone = [...new Set(addresses.map(senderAddress))].map((a) => this.get(a)).filter((c): c is SenderChoice => c !== null);
    const del = this.ctx.db.prepare('DELETE FROM sender_choice WHERE address = ?');
    this.ctx.db.transaction(() => gone.forEach((c) => del.run(c.address)))();
    if (gone.length > 0) this.changed();
    return gone;
  }

  restore(choices: readonly SenderChoice[]): void {
    const own = this.mail.ownAddresses();
    const ins = this.ctx.db.prepare(
      'INSERT OR IGNORE INTO sender_choice (address, mode, days, created_at, from_ms, person_ok, moved) VALUES (?,?,?,?,?,?,?)',
    );
    const now = this.mail.stampNow();
    const from = this.mail.safeNow();
    this.ctx.db.transaction(() => {
      for (const c of choices) {
        const address = senderAddress(c.address);
        if (!address || own.has(address)) continue;
        ins.run(address, c.mode, c.mode === 'age' ? c.days : null, Math.min(c.createdAt, now), Math.min(c.createdAt, from), c.personOk ? 1 : 0, c.moved);
      }
    })();
    this.changed();
  }

  /** The choices before a clean-up sets new ones, and how to take the new ones back (kept in the History). */
  snapshot(addresses: readonly string[]): string {
    return JSON.stringify(addresses.map((a) => ({ a, before: this.row(a) })));
  }

  /** Undo of a clean-up that set choices. A choice that the user changed since then stays. */
  takeBack(json: string): void {
    let list: { a: string; before: ChoiceRow | null; set?: { mode: string; days: number | null; created_at: number } }[];
    try {
      list = JSON.parse(json) as typeof list;
    } catch {
      return;
    }
    this.ctx.db.transaction(() => {
      for (const { a, before, set } of list) {
        const cur = this.row(a);
        if (!cur || !set || cur.mode !== set.mode || cur.days !== set.days || cur.created_at !== set.created_at) continue;
        if (!before) this.ctx.db.prepare('DELETE FROM sender_choice WHERE address = ?').run(a);
        else {
          this.ctx.db
            .prepare('UPDATE sender_choice SET mode = ?, days = ?, created_at = ?, from_ms = ?, person_ok = ? WHERE address = ?')
            .run(before.mode, before.days, before.created_at, before.from_ms, before.person_ok, a);
        }
      }
    })();
    this.changed();
  }

  /** `snapshot` plus what is there now. */
  completeSnapshot(json: string): string {
    const list = JSON.parse(json) as { a: string; before: ChoiceRow | null }[];
    return JSON.stringify(
      list
        .map((x) => {
          const r = this.row(x.a);
          return r ? { ...x, set: { mode: r.mode, days: r.days, created_at: r.created_at } } : null;
        })
        .filter((x) => x !== null),
    );
  }

  /** The server refused moves that a choice made. */
  notMoved(address: string, n: number): void {
    this.ctx.db.prepare('UPDATE sender_choice SET moved = MAX(0, moved - ?) WHERE address = ?').run(n, address);
  }

  // ---------- the pass ----------

  /**
   * After every sync of an Inbox, after the rules and before the notification. The first time after the start the
   * whole Inbox is looked at (mail that came while the PC was off, mail that got old), then only the senders of
   * new mail. In a new account that first look comes after the first sync of Sent.
   */
  async afterSync(folder: FolderRow, added: readonly MessageId[]): Promise<void> {
    const account = folder.account_id;
    if (folder.role !== 'inbox' && (folder.role !== 'sent' || this.caughtUp.has(account))) return;
    if (!this.sentWasRead(account)) return;
    if (!this.caughtUp.has(account)) {
      this.caughtUp.add(account);
      await this.pass([account]);
      return;
    }
    if (added.length === 0) return;
    const senders = new Set<string>();
    for (const id of added) {
      const r = this.ctx.messages.row(id);
      if (r?.from_addr) senders.add(senderAddress(r.from_addr));
    }
    await this.pass([account], senders);
  }

  /** Is it known who the user writes to in this account? */
  private sentWasRead(account: AccountId): boolean {
    const sent = this.ctx.folders.rowByRole(account, 'sent');
    if (!sent || isNeverSynced(this.ctx, sent)) return true;
    return (this.ctx.folders.syncState(sent.id)?.uidnext ?? null) !== null;
  }

  /** Every enabled account (hourly, and when the PC wakes up). */
  async passAll(): Promise<void> {
    await this.pass(this.ctx.accounts.list().filter((a) => a.enabled).map((a) => a.id));
  }

  /** One pass at a time. */
  private pass(accountIds: AccountId[], only?: ReadonlySet<string>): Promise<void> {
    const run = this.lane.then(async () => {
      accountIds = accountIds.filter((a) => this.sentWasRead(a));
      const choices = this.rows().filter((c) => (!only || only.has(c.address)) && !this.paused(c));
      if (choices.length === 0 || accountIds.length === 0) return;
      const gmail = this.clean.gmailAccounts();
      const pause = pacer();
      for (const c of choices) {
        const all = this.clean.of(c.address, { accountIds }, gmail);
        const inbox = new Map<AccountId, CleanItem[]>();
        for (const i of [...all.movable, ...all.kept]) {
          if (i.role !== 'inbox') continue;
          const list = inbox.get(i.accountId);
          if (list) list.push(i);
          else inbox.set(i.accountId, [i]);
        }
        for (const [accountId, items] of inbox) {
          if (this.stopped) return;
          await this.applyChoice(c, accountId, items, gmail);
        }
        await pause();
      }
    });
    this.lane = run.catch(() => undefined);
    return run;
  }

  /** Is this mail one that the choice takes? (Without the marks, which `stillMovable` checks.) */
  private wanted(c: ChoiceRow, r: MessageRow, newest: NewestStays, own: ReadonlySet<string>): boolean {
    if (r.uid <= 0) return false; // on its way into the Inbox (an undo that waits)
    if (c.mode === 'newest' && !newest.mayGo({ id: r.id, accountId: r.account_id, address: c.address })) return false;
    if (c.mode === 'age' && r.internal_ms > arrivedBefore(this.mail.safeNow(), c.days!)) return false;
    if (c.mode === 'trash' && (r.internal_ms < c.from_ms - CLOCK_SLACK_MS || this.mail.addedMs(r) <= c.created_at)) return false;
    return !this.isExempt(r) && !this.tookPart(r, own);
  }

  private isExempt(r: MessageRow): boolean {
    this.exemptStmt ??= this.ctx.db.prepare('SELECT 1 FROM cleanup_exempt WHERE key = ?').pluck();
    return this.exemptStmt.get(this.exemptKey(r)) !== undefined;
  }
  private exemptStmt?: Statement;

  /** By the address of the account, because an account that is removed and added again gets another id. */
  private exemptKey(r: MessageRow): string {
    const email = senderAddress(this.ctx.accounts.get(r.account_id)?.email);
    const mail = r.message_id ?? `${r.date_ms}\n${senderAddress(r.from_addr)}\n${r.subject}`;
    return createHash('sha256').update(`${email}\n${mail}`).digest('base64url').slice(0, 32);
  }

  /** The user wrote in this conversation. */
  private tookPart(r: MessageRow, own: ReadonlySet<string>): boolean {
    if (!r.thread_id) return r.flag_answered === 1;
    return (
      this.ctx.db
        .prepare(
          `SELECT 1 FROM message x JOIN folder xf ON xf.id = x.folder_id
            WHERE x.account_id = ? AND x.thread_id = ? AND x.flag_draft = 0
              AND (xf.role = 'sent' OR x.flag_answered = 1 OR lower(x.from_addr) IN (SELECT value FROM json_each(?))) LIMIT 1`,
        )
        .get(r.account_id, r.thread_id, JSON.stringify([...own])) !== undefined
    );
  }

  /** `inbox`: every mail of this sender in the Inbox of this account, also what has a mark. */
  private async applyChoice(c: ChoiceRow, accountId: AccountId, inbox: CleanItem[], gmail: ReadonlySet<AccountId>): Promise<void> {
    const account = this.ctx.accounts.get(accountId);
    const trash = this.ctx.folders.rowByRole(accountId, 'trash');
    if (!account?.enabled || !trash) return;
    // The newest mail stays, whether it has a mark or not.
    const inboxId = this.ctx.folders.rowByRole(accountId, 'inbox')?.id;
    const newest = new NewestStays((i) => this.clean.isThere(i, inboxId));
    newest.add(inbox);
    const own = this.mail.ownAddresses();
    const items = inbox.filter((i) => {
      if (i.kept !== null) return false;
      const r = this.ctx.messages.row(i.id);
      return r !== null && this.wanted(c, r, newest, own);
    });
    if (items.length === 0) return;
    const byId = new Map(items.map((i) => [i.id, i]));
    const logId = this.log.openAuto(c.address, this.mail.nameOf(c.address), c.mode, c.days);
    const endOfLog = this.log.keep(logId);
    let n = 0;
    try {
      const size = new PartSize();
      for (const part of inParts(items, size)) {
        if (this.stopped) break;
        const r = await this.actions.turns.during([accountId], () => this.actions.applyPart(part.map((i) => i.id), { type: 'move', destFolderId: trash.id }, {
          by: 'app',
          logId,
          accept: (row) => {
            // The choice may have been changed, removed or paused by now.
            const cur = this.row(c.address);
            return (
              cur !== null && cur.mode === c.mode && cur.days === c.days && !this.paused(cur) &&
              this.clean.stillMovable(row, byId.get(row.id)!, gmail) &&
              this.wanted(cur, row, newest, own)
            );
          },
          inTx: (moved) => {
            if (moved.length === 0) return;
            this.log.add(logId, moved);
            this.exempt(moved.map((m) => this.ctx.messages.row(m.id)!), false);
            this.ctx.db.prepare('UPDATE sender_choice SET moved = moved + ? WHERE address = ?').run(moved.length, c.address);
          },
        }));
        size.took(r.ms, part.length);
        n += r.moved.length;
        await breathe();
      }
    } finally {
      endOfLog();
    }
    if (n > 0) {
      this.log.changed();
      this.changed();
    }
  }

  /** The choices never touch these again. `byUser`: the user put them there. */
  exempt(rows: readonly MessageRow[], byUser: boolean): void {
    const ins = this.ctx.db.prepare(
      'INSERT INTO cleanup_exempt (key, added_ms, by_user) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET by_user = MAX(by_user, excluded.by_user)',
    );
    for (const r of rows) ins.run(this.exemptKey(r), this.ctx.now(), byUser ? 1 : 0);
  }

  async idle(): Promise<void> {
    await this.lane;
  }

  stop(): void {
    this.stopped = true;
  }
}
