// Send later (DESIGN-SPEC 3.11). The finished message is kept on this PC (a file plus a row in
// scheduled_send). One timer is set for the next due time, a watchdog looks every 30 seconds, and the
// check also runs when the PC wakes up, the network or an account comes back, and at start. A due
// message is handed to the normal Outbox (no undo delay), so retries and the "failed" state work
// like for any other message.
//
// Not sending twice: the row becomes 'sending' in the same transaction that makes the Outbox row. From
// there on the Outbox decides, with the same rules as for any other message (see composeService.ts, "send &
// outbox"), also after a crash.
import { readFile, rm } from 'node:fs/promises';
import type {
  Address,
  AppError,
  ScheduledCancelRes,
  ScheduledCount,
  ScheduledDetail,
  ScheduledItem,
  ScheduledNextDue,
  ScheduleSendReq,
  SendReq,
} from '../../shared/ipc';
import { MAX_SCHEDULED } from '../../shared/ipc';
import { AppException, isDiskFull, toAppError } from '../../shared/errors';
import type { EngineContext, SchedulerApi } from '../context';
import { addressList, outboxMeta, parseColumn } from '../db/json';
import { ScheduledRepo, type ScheduledRow } from '../db/repos/scheduledRepo';
import type { SessionManager } from '../imap/sessionManager';
import { makeSnippet } from '../messages/bodyUtils';
import type { ComposeService, OutboxMeta } from './composeService';
import { SentFolder } from './sentFolder';

const DAY_MS = 86_400_000;
/** A message more than this late is not sent by itself (a "see you at 9" that is days old). */
export const HOLD_AFTER_MS = DAY_MS;
/** Late by more than this = Letterdock was not running at the time: tell the user. */
const LATE_NOTICE_MS = 60_000;
const WATCHDOG_MS = 30_000;
/** A message that a version before 0.7 was sending when it stopped is checked after this long. */
export const RECOVER_AFTER_MS = 5 * 60_000;
const MAX_AHEAD_MS = 366 * DAY_MS;
const TIMER_MAX_MS = 6 * 3_600_000;

const DAMAGED = 'The saved message is damaged. Delete it and write it again.';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const parseAddrs = (json: string): Address[] => parseColumn(addressList, json) ?? [];
const metaOf = (r: ScheduledRow): OutboxMeta | null => parseColumn(outboxMeta, r.meta_json);

export class ScheduledService implements SchedulerApi {
  private readonly repo: ScheduledRepo;
  private readonly sent: SentFolder;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /** Scheduled messages whose Outbox row was made by this process. */
  private active = new Set<number>();
  /** Outbox row -> its scheduled message, from the last run: what became of it is not written down yet. */
  private open = new Map<number, number>();
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = true;
  /** When the last message was handed to the Outbox (the gap between sends). */
  private lastDispatchAt = 0;

  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
    private readonly compose: ComposeService,
  ) {
    this.repo = new ScheduledRepo(ctx.db);
    this.sent = new SentFolder(ctx, sessions);
    ctx.scheduler = this;
  }

  // ---------- lifecycle ----------

  /**
   * Before the Outbox goes on with its rows: match the messages that were on their way when the app stopped
   * with their Outbox rows. The Outbox knows how far each one came. What cannot be written down now (a full
   * disk) is done by `recover`, before the Outbox touches that row.
   */
  recoverOnStart(): void {
    const sending = this.repo.byStatus('sending');
    if (sending.length === 0) return;
    const rows = this.compose.scheduledRows();
    for (const r of sending) {
      const out = rows.get(r.id);
      if (!out) continue; // left by an older version: see verifyLegacy()
      this.active.add(r.id);
      this.open.set(out.id, r.id);
      try {
        this.recover(out.id);
      } catch (e) {
        this.ctx.log.error({ id: r.id, err: String((e as Error)?.message ?? e) }, 'could not go on with a scheduled message; trying again');
      }
    }
  }

  recover(outboxId: number): void {
    const id = this.open.get(outboxId);
    if (id === undefined) return;
    const r = this.repo.get(id);
    const out = this.compose.scheduledRows().get(id);
    if (r && out) {
      const never = out.state === 'queued' || (out.state === 'sending' && out.data_at === null);
      if (out.state === 'sent' || out.state === 'failed') {
        // Sent, or a failed item in the Outbox: that is where the user deals with it.
        this.finish(id);
      } else if (never && this.ctx.now() - r.send_at > HOLD_AFTER_MS) {
        // It never left and is a day late by now: back to the schedule, where it is held for the user.
        this.ctx.db.transaction(() => {
          this.repo.update(id, { status: 'scheduled', outbox_id: null, sending_since: null });
          return this.compose.dropRow(out);
        })()();
        this.active.delete(id);
        this.changed();
      } else {
        this.repo.update(id, { outbox_id: out.id });
      }
    }
    this.open.delete(outboxId);
  }

  start(): void {
    this.stopped = false;
    // A damaged message is shown as failed at once, not only when it is due.
    for (const r of this.repo.byStatus('scheduled')) {
      if (metaOf(r)) continue;
      try {
        this.setAside(r);
      } catch (e) {
        this.ctx.log.warn({ id: r.id, err: String((e as Error)?.message ?? e) }, 'could not set a damaged scheduled message aside');
      }
    }
    this.watchdog = setInterval(() => void this.recheck(), WATCHDOG_MS);
    this.watchdog.unref?.();
    void this.recheck();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.timer = null;
    this.watchdog = null;
  }

  /** Wait for the check that is running (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  // ---------- SchedulerApi (used by the compose code and the sessions) ----------

  onOutboxFinished(
    outboxId: number,
    scheduledId: number | undefined,
    result: 'sent' | 'failed' | 'unclear',
    error?: AppError,
  ): () => void {
    const row = scheduledId !== undefined ? this.repo.get(scheduledId) : this.repo.byOutbox(outboxId);
    if (!row) return () => undefined;
    const after = this.finishInDb(row);
    return () => {
      after();
      if (result !== 'failed') return;
      this.ctx.hub.emit({
        type: 'scheduled:failed',
        accountId: row.account_id,
        subject: row.subject,
        outboxId,
        error: error ?? toAppError(new AppException('INTERNAL', 'Could not send the message.')),
      });
    };
  }

  /** Runs in the transaction of the Outbox. `after`: to do when that is committed. */
  onOutboxCancelled(scheduledId: number): { draftId: string | null; after: () => void } {
    const r = this.repo.get(scheduledId);
    if (!r) return { draftId: null, after: () => undefined };
    let draftId: string | null = null;
    try {
      const meta = metaOf(r);
      if (meta) draftId = this.compose.reattachDraft(meta, r.send_at);
    } catch (e) {
      if (isDiskFull(e)) throw e; // nothing is cancelled then
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'could not restore a cancelled scheduled message');
    }
    return { draftId, after: this.finishInDb(r) };
  }

  planOf(draftId: string): SendReq | null | undefined {
    const r = this.repo.byDraft(draftId);
    return r ? (metaOf(r)?.req ?? null) : undefined;
  }

  /** An account is going away: its scheduled messages and their files go with it. */
  forgetAccount(accountId: string): () => Promise<void> {
    const rows = this.repo.list(accountId);
    return async () => {
      for (const r of rows) {
        this.active.delete(r.id);
        await rm(r.raw_path, { force: true }).catch(() => undefined);
        await this.compose.dropPickedFiles(this.tokensOf(r));
      }
    };
  }

  recheck(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const p: Promise<void> = this.doCheck()
      .catch((e) => this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'scheduled check failed'))
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          void this.recheck();
        } else {
          this.arm();
        }
      });
    this.running = p;
    return p;
  }

  // ---------- reads ----------

  private tokensOf(r: ScheduledRow): string[] {
    return metaOf(r)?.req.attachmentTokens ?? [];
  }

  private waitingOf(r: ScheduledRow, now: number): ScheduledItem['waiting'] {
    const due = r.status === 'scheduled' && r.send_at <= now;
    if (!due && r.status !== 'sending') return null;
    if (!this.sessions.has(r.account_id)) return 'offline';
    const state = this.sessions.get(r.account_id).getStatus().state;
    if (state === 'auth_failed' || state === 'needs_reauth') return 'signIn';
    return state === 'online' || state === 'syncing' ? null : 'offline';
  }

  private toItem(r: ScheduledRow, now = this.ctx.now()): ScheduledItem {
    return {
      id: r.id,
      accountId: r.account_id,
      draftId: r.draft_id,
      subject: r.subject,
      to: parseAddrs(r.to_json),
      cc: parseAddrs(r.cc_json),
      snippet: r.snippet,
      hasAttachments: r.has_attachments === 1,
      sendAt: r.send_at,
      createdAt: r.created_at,
      status: r.status,
      waiting: this.waitingOf(r, now),
      lastError: r.last_error,
      attempt: r.attempt,
      overdueMs: Math.max(0, now - r.send_at),
    };
  }

  private require(id: number): ScheduledRow {
    const r = this.repo.get(id);
    if (!r) throw new AppException('NOT_FOUND', 'That scheduled message is no longer there.');
    return r;
  }

  list(accountId?: string): ScheduledItem[] {
    const now = this.ctx.now();
    return this.repo.list(accountId).map((r) => this.toItem(r, now));
  }

  get(id: number): ScheduledDetail {
    const r = this.require(id);
    const meta = metaOf(r);
    if (!meta) throw new AppException('INTERNAL', DAMAGED);
    return {
      item: this.toItem(r),
      html: meta.req.html,
      bcc: meta.req.bcc,
      attachments: this.compose
        .attachmentsFor(meta.req.attachmentTokens)
        .map((a) => ({ filename: a.filename, size: a.size, contentType: a.contentType })),
    };
  }

  count(): ScheduledCount {
    const per = new Map<string, { total: number; scheduled: number; held: number }>();
    let next: number | null = null;
    let scheduled = 0;
    let held = 0;
    for (const r of this.repo.list()) {
      const p = per.get(r.account_id) ?? { total: 0, scheduled: 0, held: 0 };
      p.total++;
      if (r.status === 'held' || r.status === 'failed') {
        p.held++;
        held++;
      } else {
        p.scheduled++;
        scheduled++;
        if (r.status === 'scheduled' && (next === null || r.send_at < next)) next = r.send_at;
      }
      per.set(r.account_id, p);
    }
    return {
      total: scheduled + held,
      scheduled,
      held,
      nextSendAt: next,
      perAccount: [...per].map(([accountId, v]) => ({ accountId, ...v })),
    };
  }

  nextDue(): ScheduledNextDue {
    const horizon = this.ctx.now() + DAY_MS;
    let count = 0;
    let next: number | null = null;
    for (const r of this.repo.list()) {
      if (r.status !== 'scheduled' && r.status !== 'sending') continue;
      if (r.send_at > horizon) continue;
      count++;
      if (next === null || r.send_at < next) next = r.send_at;
    }
    return { count, nextSendAt: next };
  }

  /** Messages due within 24 hours that are not in the Outbox yet (asked when the user quits). */
  dueSoon(): number {
    const horizon = this.ctx.now() + DAY_MS;
    return this.repo.byStatus('scheduled').filter((r) => r.send_at <= horizon).length;
  }

  // ---------- changes ----------

  private changed(): void {
    this.ctx.hub.emit({ type: 'scheduled:changed' });
    if (!this.stopped) this.arm();
  }

  private checkTime(sendAt: number): void {
    const now = this.ctx.now();
    if (sendAt <= now) throw new AppException('INVALID_INPUT', 'Pick a time in the future.');
    if (sendAt > now + MAX_AHEAD_MS) {
      throw new AppException('INVALID_INPUT', "Letterdock can schedule up to one year ahead.");
    }
  }

  async create(req: ScheduleSendReq): Promise<ScheduledItem> {
    if (this.repo.count() >= MAX_SCHEDULED) {
      throw new AppException(
        'INVALID_INPUT',
        `You have ${MAX_SCHEDULED} scheduled messages. Send or cancel some first.`,
      );
    }
    this.checkTime(req.sendAt);
    if (req.draft && req.draft.draftId !== req.draftId) {
      throw new AppException('INVALID_INPUT', 'The message does not belong to this draft.');
    }
    const content = req.draft ?? this.compose.savedContent(req.draftId);
    if (!content) throw new AppException('NOT_FOUND', 'This draft is no longer available.');
    return this.compose.order('plan', content, req.sendAt, () => this.plan(content, req.sendAt));
  }

  private async plan(content: SendReq, sendAt: number): Promise<ScheduledItem> {
    // Same checks as Send; builds the finished mail now (From, signature, quote, attachments).
    const { raw, meta } = await this.compose.buildForSchedule(content);
    const now = this.ctx.now();
    const row = {
      accountId: content.accountId,
      draftId: content.draftId,
      subject: content.subject,
      toJson: JSON.stringify(content.to),
      ccJson: JSON.stringify(content.cc),
      snippet: makeSnippet(null, content.html),
      hasAttachments: content.attachmentTokens.length > 0,
      sendAt,
      createdAt: now,
      metaJson: JSON.stringify(meta),
      messageId: meta.messageId,
    };
    // All or nothing. It is not a draft any more (and is never uploaded to the server Drafts folder).
    const { id, after } = await this.compose.addRow(
      raw,
      (rawPath) => ({ id: this.repo.insert({ ...row, rawPath }), after: this.compose.detachDraft(content.draftId) }),
      'scheduled',
    );
    after();
    this.changed();
    return this.toItem(this.require(id));
  }

  reschedule(id: number, sendAt: number): ScheduledItem {
    const r = this.require(id);
    if (r.status === 'sending' || this.active.has(id)) {
      throw new AppException('CANCELLED', 'The message is already being sent.');
    }
    this.checkTime(sendAt);
    if (!metaOf(r)) throw new AppException('INTERNAL', DAMAGED);
    this.repo.update(id, { send_at: sendAt, status: 'scheduled', last_error: null });
    this.changed();
    return this.toItem(this.require(id));
  }

  async sendNow(id: number): Promise<ScheduledItem> {
    const r = this.require(id);
    if (r.status === 'sending' || this.active.has(id)) return this.toItem(r);
    await this.dispatch(r);
    // A very fast send may have removed the row already.
    return this.toItem(this.repo.get(id) ?? { ...r, status: 'sending' });
  }

  /** Remove the schedule. The message is a normal draft again. */
  cancel(id: number): ScheduledCancelRes {
    const r = this.require(id);
    if (r.status === 'sending' || this.active.has(id)) {
      throw new AppException('CANCELLED', 'The message is already being sent.');
    }
    const meta = metaOf(r);
    if (!meta) throw new AppException('INTERNAL', DAMAGED);
    const draftId = this.compose.toDraft(() => {
      this.repo.delete(id);
      return this.compose.reattachDraft(meta, r.send_at);
    });
    void rm(r.raw_path, { force: true }).catch(() => undefined);
    this.changed();
    return { draftId, sendAt: r.send_at };
  }

  async delete(id: number): Promise<void> {
    const r = this.require(id);
    if (r.status === 'sending' || this.active.has(id)) {
      throw new AppException('CANCELLED', 'The message is already being sent.');
    }
    this.repo.delete(id);
    await rm(r.raw_path, { force: true }).catch(() => undefined);
    await this.compose.dropPickedFiles(this.tokensOf(r));
    this.changed();
  }

  // ---------- sending ----------

  /** The message has left (or failed for good): forget the plan and its file. */
  private finish(id: number): void {
    const r = this.repo.get(id);
    if (r) this.finishInDb(r)();
  }

  /** The database part of `finish`. The caller runs what it returns when that is committed. */
  private finishInDb(r: ScheduledRow): () => void {
    this.repo.delete(r.id);
    return () => {
      this.active.delete(r.id);
      void rm(r.raw_path, { force: true }).catch(() => undefined);
      this.changed();
    };
  }

  /** Unreadable data: the message stays in the list as failed, and the others go on. */
  private setAside(r: ScheduledRow): void {
    this.ctx.log.error({ id: r.id }, 'a scheduled message is damaged; set aside');
    this.repo.update(r.id, { status: 'failed', last_error: DAMAGED });
    this.changed();
  }

  /** Make the Outbox row and mark this one 'sending', together (see the note at the top). */
  private async dispatch(r: ScheduledRow, unclear = false): Promise<void> {
    if (this.active.has(r.id)) return; // the timer and "Send now" at the same moment
    this.active.add(r.id);
    try {
      const meta = metaOf(r);
      if (!meta) {
        this.setAside(r);
        throw new AppException('INTERNAL', DAMAGED);
      }
      const raw = await readFile(r.raw_path).catch(() => null);
      if (!raw || raw.length === 0) {
        this.repo.update(r.id, { status: 'failed', last_error: 'The saved message file is missing.' });
        this.changed();
        throw new AppException('NOT_FOUND', 'The saved message is missing. Delete it and write it again.');
      }
      const now = this.ctx.now();
      this.lastDispatchAt = now;
      await this.compose.enqueueScheduled({
        scheduledId: r.id,
        accountId: r.account_id,
        subject: r.subject,
        meta,
        raw,
        attempts: r.resume_attempts,
        lastError: r.resume_error,
        unclear,
        link: (outboxId) => {
          if (r.resume_attempts > 0 || r.resume_error) this.repo.setResume(r.id, 0, null);
          this.repo.update(r.id, {
            status: 'sending',
            sending_since: now,
            attempt: r.attempt + 1,
            last_error: null,
            outbox_id: outboxId,
          });
        },
      });
      this.ctx.hub.emit({ type: 'scheduled:changed' });
    } catch (e) {
      this.active.delete(r.id);
      const cur = this.repo.get(r.id);
      if (cur && cur.status !== 'failed') {
        this.repo.update(r.id, { status: 'failed', last_error: toAppError(e).message });
        this.changed();
      }
      throw e;
    }
  }

  private ready(accountId: string): boolean {
    return this.sessions.has(accountId) && this.sessions.get(accountId).isReady();
  }

  private async doCheck(): Promise<void> {
    const now = this.ctx.now();
    let changed = false;

    // 1. Messages that were on their way when the app stopped.
    for (const r of this.repo.byStatus('sending')) {
      if (this.active.has(r.id)) continue;
      const since = r.sending_since ?? 0;
      if (now - since < RECOVER_AFTER_MS) continue;
      await this.verifyLegacy(r);
    }

    // 2. Messages that are due.
    const due = this.repo.byStatus('scheduled').filter((r) => r.send_at <= now);
    const toSend: ScheduledRow[] = [];
    for (const r of due) {
      if (now - r.send_at > HOLD_AFTER_MS) {
        this.repo.update(r.id, { status: 'held' });
        changed = true;
      } else if (this.ready(r.account_id)) {
        toSend.push(r);
      }
      // else: waits for the connection / sign-in (the row says so); the next check tries again.
    }
    if (changed) this.ctx.hub.emit({ type: 'scheduled:changed' });

    const late = toSend.filter((r) => now - r.send_at > LATE_NOTICE_MS);
    if (late.length > 0) {
      this.ctx.hub.emit({ type: 'scheduled:due', count: late.length, ids: late.map((r) => r.id) });
    }
    const spacing = this.ctx.scheduledSpacingMs ?? 2000;
    for (let i = 0; i < toSend.length; i++) {
      if (this.stopped) return;
      if (i > 0) await sleep(spacing);
      const fresh = this.repo.get(toSend[i]!.id);
      if (!fresh || fresh.status !== 'scheduled') continue; // changed meanwhile (cancelled, moved)
      await this.dispatch(fresh).catch((e) =>
        this.ctx.log.warn({ id: fresh.id, err: toAppError(e).message }, 'could not hand over a scheduled message'),
      );
    }
  }

  /**
   * A version before 0.7 stopped while it sent this message, and did not write down how far it came. In the
   * Sent folder: it was sent. Else it may have been sent: it goes to the Outbox and the user decides.
   */
  private async verifyLegacy(r: ScheduledRow): Promise<void> {
    if (!this.ready(r.account_id)) return; // not online yet: look again later
    const hasSent = this.ctx.folders.rowByRole(r.account_id, 'sent') !== null;
    const found = hasSent ? await this.sent.has(r.account_id, r.message_id) : false;
    if (found === null) return; // could not look: do not guess, try again at the next check
    if (found) {
      this.ctx.log.info({ id: r.id }, 'scheduled message was sent before the app stopped');
      this.finish(r.id);
      return;
    }
    await this.dispatch(r, true).catch((e) =>
      this.ctx.log.warn({ id: r.id, err: toAppError(e).message }, 'could not hand over a message that may have been sent'),
    );
  }

  /** One timer for the next time something has to happen. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped) return;
    const now = this.ctx.now();
    let next: number | null = null;
    const consider = (at: number) => {
      if (next === null || at < next) next = at;
    };
    const spacing = this.ctx.scheduledSpacingMs ?? 2000;
    // Already due when we look (it became due while a check ran, or it is a few ms away): do not
    // wait for the watchdog. Only when the account can send (else this would spin) and after the
    // usual gap since the last hand-over. A message that is too late is "held" by the check.
    const earliest = Math.max(now, this.lastDispatchAt + spacing);
    for (const r of this.repo.byStatus('scheduled')) {
      if (r.send_at > now) consider(r.send_at);
      else if (now - r.send_at > HOLD_AFTER_MS || this.ready(r.account_id)) consider(earliest);
    }
    for (const r of this.repo.byStatus('sending')) {
      if (this.active.has(r.id)) continue;
      const at = (r.sending_since ?? 0) + RECOVER_AFTER_MS;
      // Overdue and online: look again in a second (not at once: if the Sent folder cannot be
      // read yet, this must not spin). Overdue and offline: the connection coming back rechecks.
      if (at > now) consider(at);
      else if (this.ready(r.account_id)) consider(now + 1000);
    }
    if (next === null) return;
    const delay = Math.min(next <= now ? 0 : next - now + 50, TIMER_MAX_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.recheck();
    }, delay);
    this.timer.unref?.();
  }
}
