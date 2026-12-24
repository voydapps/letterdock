// The senders part of the engine (DESIGN-SPEC 0.8 "Fast clean-up"): who sends mail, cleaning up a sender, choices
// for the next mail, the History, and the quiet offer. This file wires the parts together and is the one that the
// sync (`afterSync`) and the action code (`ChangeWatcher`) talk to.
import type { Statement } from 'better-sqlite3';
import type {
  ApplyActionRes,
  CleanupPreview,
  CleanupRunReq,
  CleanupServerReq,
  CleanupServerRes,
  CleanupTargets,
  SenderRow,
  SendersListReq,
  SendersListRes,
  SenderUnsubscribe,
  UndoRes,
} from '../../shared/ipc';
import { AppException, toAppError } from '../../shared/errors';
import { fold } from '../contacts/text';
import type { EngineContext, SendersApi } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import type { HeaderInput, MessageRow } from '../db/repos/messageRepo';
import { waitedSince } from '../imap/newMail';
import type { SessionManager } from '../imap/sessionManager';
import { breathe, inParts, notBackNow, pacer, PartSize, type ActionService, type ChangeBy, type ChangeWatcher, type LocalMove, type MovedMail } from '../messages/actionService';
import type { JobControl, JobEnd, Jobs } from '../messages/jobs';
import type { UnsubscribeService } from '../messages/unsubscribeService';
import { SenderChoices } from './choices';
import { CleanupLog, logIdOf, logToken } from './cleanupLog';
import { arrivedBefore, CleanupMail, cleanSince, NewestStays, periodStart, type CleanFilter, type CleanItem } from './cleanupMail';
import { SenderOffers } from './offers';
import { DAY_MS, RECEIVED, senderAddress, SenderMail, type SenderTotals } from './senderMail';
import { ServerSearch } from './serverSearch';

const HOUR_MS = 3_600_000;
const PAGE = 200;
/** Mail that was here this long before it turned up in the Inbox did not just arrive. */
const HAND_MOVE_MS = 10 * 60_000;
/** One `senders:changed` per this time at most. */
const TELL_MS = 1000;
/** Wait after the start before older mail is counted. */
const FILL_DELAY_MS = 20_000;

type ListItem = SenderTotals & { sortName: string };

export class SendersService implements SendersApi, ChangeWatcher {
  readonly mail: SenderMail;
  readonly clean: CleanupMail;
  readonly log: CleanupLog;
  readonly choices: SenderChoices;
  readonly offers: SenderOffers;
  private readonly server: ServerSearch;
  private hourly: ReturnType<typeof setInterval> | null = null;
  private tellTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTick = 0;
  private lastPrune = 0;
  private stopped = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly actions: ActionService,
    sessions: SessionManager,
    private readonly unsubscribe: UnsubscribeService,
    private readonly jobs: Jobs,
  ) {
    this.mail = new SenderMail(ctx);
    this.clean = new CleanupMail(ctx);
    this.log = new CleanupLog(ctx, actions, this.mail);
    this.choices = new SenderChoices(ctx, actions, this.mail, this.clean, this.log, () => this.tell());
    this.offers = new SenderOffers(ctx, this.mail, this.choices);
    this.server = new ServerSearch(ctx, sessions, () => this.clean.gmailAccounts());
    ctx.senders = this;
    actions.watcher = this;
    ctx.messages.onStored = (rows) => {
      this.movedInElsewhere(rows);
      this.mail.stored(rows);
      this.tell();
    };
    ctx.messages.onSeenOnServer = (rows) => {
      this.mail.seenOnServer(rows);
      this.tell();
    };
    // Writing to someone may pause a choice.
    ctx.hub.observe((e) => {
      if (e.type === 'send:result' && e.ok) this.tell();
    });
  }

  start(fillDelayMs = FILL_DELAY_MS): void {
    this.lastTick = this.ctx.now();
    this.mail.startFill(fillDelayMs);
    this.hourly = setInterval(() => void this.tick(), HOUR_MS);
    this.hourly.unref?.();
    // Not while the first list is loading.
    this.pruneTimer = setTimeout(() => this.prune(), fillDelayMs);
    this.pruneTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.mail.stop();
    this.choices.stop();
    if (this.hourly) clearInterval(this.hourly);
    if (this.tellTimer) clearTimeout(this.tellTimer);
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.hourly = this.tellTimer = this.pruneTimer = null;
  }

  /** Every hour, and when the PC wakes up (then only when an hour has passed): mail got older. */
  async tick(onlyWhenDue = false): Promise<void> {
    if (this.stopped || (onlyWhenDue && this.ctx.now() - this.lastTick < HOUR_MS)) return;
    this.lastTick = this.ctx.now();
    this.prune();
    await this.choices.passAll().catch((e) => this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'the choices for senders failed'));
  }

  private prune(): void {
    if (this.ctx.now() - this.lastPrune < DAY_MS) return;
    this.lastPrune = this.ctx.now();
    try {
      this.mail.prune();
      this.offers.prune();
      this.log.prune();
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'removing old sender data failed');
    }
  }

  private tell(): void {
    if (this.tellTimer || this.stopped) return;
    this.tellTimer = setTimeout(() => {
      this.tellTimer = null;
      this.ctx.hub.emit({ type: 'senders:changed' });
    }, TELL_MS);
    this.tellTimer.unref?.();
  }

  // ---------- told by the sync and the action code ----------

  async afterSync(folder: FolderRow, res: { added: number[] }): Promise<void> {
    await this.choices.afterSync(folder, res.added);
  }

  opened(row: MessageRow): void {
    this.mail.opened(row);
    this.tell();
  }

  moved(moves: LocalMove[], by: ChangeBy, few: boolean): void {
    const outOfTrash = moves.filter((m) => m.from.role === 'trash' && m.to.role !== 'trash').map((m) => m.row);
    if (outOfTrash.length > 0) this.offers.restored(outOfTrash);
    // What the user puts into the Inbox, from any folder, stays there; the same for what comes out of Trash.
    const kept = moves.filter((m) => (m.from.role === 'trash' && m.to.role !== 'trash') || (m.to.role === 'inbox' && by !== 'app'));
    if (kept.length > 0) this.choices.exempt(kept.map((m) => m.row), true);
    // "Not spam": now it counts as received.
    for (const m of moves) if (!RECEIVED.has(m.from.role) && RECEIVED.has(m.to.role) && m.row.flag_draft === 0) this.mail.ensure(m.row, this.mail.nextStamp());
    // Emptying a list ("Select all", many ticked rows) says nothing about a sender.
    if (by === 'user' && few) {
      this.offers.deleted(moves.filter((m) => m.to.role === 'trash' && m.from.role !== 'trash' && RECEIVED.has(m.from.role)).map((m) => m.row));
    }
    this.tell();
  }

  /**
   * Mail that is new in the Inbox but was known here before came from another folder: the user moved it on another
   * device. Seen by its number (after everything the last sync saw) and because it was stored here a while ago, or
   * still is in Trash or Spam. (Mail that a server filter copies into two folders arrives in both at about the
   * same time.)
   */
  private movedInElsewhere(rows: { id: number; h: HeaderInput }[]): void {
    const inbox = new Map<number, number | null>();
    const waited = new Map<number, Map<number, number>>();
    const hits: MessageRow[] = [];
    for (const { id, h } of rows) {
      if (!inbox.has(h.folderId)) {
        const isInbox = this.ctx.folders.row(h.folderId)?.role === 'inbox';
        inbox.set(h.folderId, isInbox ? (this.ctx.folders.syncState(h.folderId)?.uidnext ?? null) : null);
        waited.set(h.folderId, isInbox ? waitedSince(this.ctx, h.folderId) : new Map());
      }
      const next = inbox.get(h.folderId)!;
      const since = waited.get(h.folderId)!.get(h.uid); // (the server refused it at first)
      if (next === null || (h.uid < next && since === undefined) || h.flags.draft) continue;
      const row = this.ctx.messages.row(id);
      if (!row) continue;
      const known = this.mail.knownSince(row);
      if ((known !== null && known < (since ?? this.ctx.now()) - HAND_MOVE_MS) || this.inTrashOrSpam(row)) hits.push(row);
    }
    if (hits.length > 0) this.choices.exempt(hits, true);
  }

  /**
   * Mail that was missing here and was found later: a clean-up that was counted before does not take it. The choices
   * leave it alone, now and on another day, unless it is still new mail.
   */
  foundLate(folder: FolderRow, ids: readonly number[], isNew: boolean): void {
    const rows = ids.map((id) => this.ctx.messages.row(id)).filter((r): r is MessageRow => r !== null);
    if (rows.length === 0) return;
    this.ctx.db.transaction(() => {
      this.mail.foundLate(rows);
      if (!isNew && folder.role === 'inbox') this.choices.exempt(rows, true);
    })();
    this.tell();
  }

  private inTrashOrSpam(r: MessageRow): boolean {
    if (!r.message_id) return false;
    this.binStmt ??= this.ctx.db
      .prepare(
        `SELECT 1 FROM message m JOIN folder f ON f.id = m.folder_id
          WHERE m.message_id = ? AND m.account_id = ? AND m.date_ms = ? AND f.role IN ('trash','junk') LIMIT 1`,
      )
      .pluck();
    return this.binStmt.get(r.message_id, r.account_id, r.date_ms) !== undefined;
  }
  private binStmt?: Statement;

  read(rows: MessageRow[], one: boolean): void {
    if (one) this.mail.opened(rows[0]!);
    else this.mail.readQuietly(rows);
    this.tell();
  }

  refused(entries: MovedMail[]): void {
    for (const r of this.log.refused(entries)) if (r.kind === 'auto') this.choices.notMoved(r.address, r.n);
    this.tell();
  }

  notRestored(entries: (MovedMail & { gone: boolean })[]): void {
    this.log.notRestored(entries);
  }

  userActionDone(): void {
    this.offers.actionDone();
  }

  // ---------- the Senders page ----------

  list(req: SendersListReq): SendersListRes {
    const since = periodStart(this.ctx.now(), req.period);
    const own = this.mail.ownAddresses();
    const words = fold(req.query ?? '').split(/\s+/).filter(Boolean);
    let all: SenderTotals[] = this.mail.totals(since);
    if (req.chip === 'withChoice') {
      const byAddress = new Map(all.map((t) => [t.address, t]));
      all = this.choices
        .list()
        .map((c) => byAddress.get(c.address) ?? { address: c.address, name: c.name, mail: 0, opened: 0, lists: 0, lastMs: 0 });
    }
    const items = all
      .filter(
        (t) =>
          !own.has(t.address) &&
          (req.chip !== 'neverOpened' || t.opened === 0) &&
          (req.chip !== 'newsletters' || t.lists > 0) &&
          (req.chip !== 'threePlus' || t.mail >= 3) &&
          SenderMail.matches(words, t.address, t.name),
      )
      .map((t): ListItem => ({ ...t, sortName: req.sort === 'name' ? fold(t.name || t.address) : '' }));
    // The same order for every page: the address decides between equal ones.
    const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const cmp = (a: ListItem, b: ListItem): number => {
      switch (req.sort) {
        case 'neverOpened':
          return b.mail - b.opened - (a.mail - a.opened) || b.mail - a.mail || text(a.address, b.address);
        case 'newest':
          return b.lastMs - a.lastMs || text(a.address, b.address);
        case 'name':
          return text(a.sortName, b.sortName) || text(a.address, b.address);
        default:
          return b.mail - a.mail || b.lastMs - a.lastMs || text(a.address, b.address);
      }
    };
    items.sort(cmp);
    let from = 0;
    if (req.cursor) {
      const last = parseCursor(req.cursor);
      from = items.findIndex((i) => cmp(i, last) > 0);
      if (from < 0) from = items.length;
    }
    const limit = Math.min(req.limit ?? PAGE, PAGE);
    const page = items.slice(from, from + limit);
    const toClean = this.clean.counts(page.map((p) => p.address), cleanSince(this.ctx.now(), req.period));
    const end = page[page.length - 1];
    return {
      items: page.map(
        (t): SenderRow => ({
          address: t.address,
          name: t.name ?? this.mail.nameOf(t.address),
          mail: t.mail,
          neverOpened: t.mail - t.opened,
          toClean: toClean.get(t.address)?.all ?? 0,
          toCleanInPeriod: toClean.get(t.address)?.inPeriod ?? 0,
          lastMs: t.lastMs,
          accountIds: this.mail.accountsOf(t.address, since),
          protected: this.mail.isPerson(t.address),
          newsletter: t.lists > 0,
          choice: this.choices.get(t.address),
        }),
      ),
      nextCursor: from + limit < items.length && end ? JSON.stringify([end.address, end.mail, end.opened, end.lastMs, end.sortName]) : null,
      total: items.length,
      counting: this.mail.counting(),
    };
  }

  async unsubscribeInfo(addresses: readonly string[], accountIds?: readonly string[]): Promise<SenderUnsubscribe[]> {
    const newest = this.ctx.db.prepare(
      `SELECT m.account_id AS accountId, m.id, MAX(m.date_ms) FROM message m JOIN folder f ON f.id = m.folder_id
        WHERE m.from_addr = ? COLLATE NOCASE AND m.has_list = 1 AND m.flag_deleted = 0 AND (f.role IS NULL OR f.role NOT IN ('junk','sent','drafts'))
        GROUP BY m.account_id`,
    );
    const out: SenderUnsubscribe[] = [];
    for (const address of new Set(addresses.map(senderAddress))) {
      for (const r of newest.all(address) as { accountId: string; id: number }[]) {
        if (accountIds && !accountIds.includes(r.accountId)) continue;
        try {
          const info = await this.unsubscribe.info(r.id);
          if (info.methods.length > 0) out.push({ address, accountId: r.accountId, messageId: r.id, info });
        } catch (e) {
          this.ctx.log.debug({ code: toAppError(e).code }, 'reading unsubscribe headers failed');
        }
      }
    }
    return out;
  }

  // ---------- clean up ----------

  /** The time on the clock when a preview was made, by its `asOf` (which can be ahead of a clock that was set back). */
  private previewedAt = new Map<number, number>();

  /** Everything is counted from the moment of the preview, so the job moves what the preview showed. */
  private filterOf(t: CleanupTargets, asOf: number): CleanFilter {
    const now = this.previewedAt.get(asOf) ?? Math.min(asOf, this.ctx.now());
    const sinceMs = cleanSince(now, t.period);
    return {
      asOf,
      ...(t.accountIds ? { accountIds: t.accountIds } : {}),
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(t.olderThanDays ? { arrivedUntilMs: arrivedBefore(now, t.olderThanDays) } : {}),
      ...(t.keepNewest ? { keepNewest: true } : {}),
    };
  }

  private addressesOf(t: Pick<CleanupTargets, 'addresses'>): string[] {
    const own = this.mail.ownAddresses();
    return [...new Set(t.addresses.map(senderAddress))].filter((a) => a !== '' && !own.has(a));
  }

  async preview(req: CleanupTargets): Promise<CleanupPreview> {
    const asOf = this.mail.stampNow();
    this.previewedAt.delete(asOf);
    this.previewedAt.set(asOf, this.ctx.now());
    for (const k of this.previewedAt.keys()) if (this.previewedAt.size > 50) this.previewedAt.delete(k);
    const pause = pacer();
    const filter = this.filterOf(req, asOf);
    const gmail = this.clean.gmailAccounts();
    const accounts = this.ctx.accounts.list().filter((a) => !req.accountIds || req.accountIds.includes(a.id));
    const per = new Map(
      accounts.map((a) => [
        a.id,
        {
          accountId: a.id,
          total: 0,
          inbox: 0,
          archive: 0,
          folders: new Map<number, { folderId: number; name: string; count: number }>(),
          noTrash: this.ctx.folders.rowByRole(a.id, 'trash') === null,
        },
      ]),
    );
    const received = new Set<string>();
    const out: CleanupPreview = { asOf, total: 0, perAccount: [], perSender: [], kept: { flaggedPinned: 0, snoozed: 0 }, oldestMs: null };
    for (const address of this.addressesOf(req)) {
      const { movable, kept } = this.clean.of(address, filter, gmail);
      for (const k of kept) out.kept[k.kept!]++;
      for (const m of movable) {
        const a = per.get(m.accountId)!;
        a.total++;
        if (m.role === 'inbox') a.inbox++;
        else if (m.role !== null) a.archive++;
        else {
          const f = a.folders.get(m.folderId);
          if (f) f.count++;
          else a.folders.set(m.folderId, { folderId: m.folderId, name: m.folderName, count: 1 });
        }
        out.oldestMs = out.oldestMs === null ? m.dateMs : Math.min(out.oldestMs, m.dateMs);
      }
      out.total += movable.length;
      out.perSender.push({ address, name: this.mail.nameOf(address), count: movable.length, protected: this.mail.isPerson(address) });
      for (const a of this.mail.accountsOf(address, 0)) received.add(a);
      await pause();
    }
    // An account without a Trash folder is only worth a word when it has mail of these senders.
    out.perAccount = [...per.values()]
      .filter((a) => a.total > 0 || (a.noTrash && received.has(a.accountId)))
      .map(({ folders, noTrash, ...a }) => ({
        ...a,
        folders: [...folders.values()].sort((x, y) => y.count - x.count),
        ...(noTrash ? { noTrash: true as const } : {}),
      }));
    return out;
  }

  run(req: CleanupRunReq): { started: true } {
    const turn = this.actions.turns.take(req.accountIds ?? null);
    try {
      void this.jobs.start(req.jobId, (ctl) => this.runJob(req, ctl)).finally(() => turn.end());
    } catch (e) {
      turn.end();
      throw e;
    }
    return { started: true };
  }

  /** `out` gets the ids of the messages that moved and of those that could not. */
  private async runJob(req: Omit<CleanupRunReq, 'jobId'>, ctl: JobControl, out?: Pick<ApplyActionRes, 'succeeded' | 'failed'>): Promise<JobEnd> {
    const all = this.addressesOf(req);
    const addresses = req.includeProtected ? all : all.filter((a) => !this.mail.isPerson(a));
    const filter = this.filterOf(req, req.asOf ?? this.mail.stampNow());
    const gmail = this.clean.gmailAccounts();
    const items: CleanItem[] = [];
    let top = { address: addresses[0] ?? '', n: -1 };
    let senders = 0;
    const newest = new NewestStays((i) => this.clean.isThere(i));
    const pause = pacer();
    for (const address of addresses) {
      const { movable, all: every } = this.clean.of(address, filter, gmail);
      for (const m of movable) items.push(m);
      if (req.keepNewest) newest.add(every);
      if (movable.length > 0) senders++;
      if (movable.length > top.n) top = { address, n: movable.length };
      await pause();
      if (ctl.cancelled) break;
    }
    let total = items.length;
    let done = 0;
    let failed = 0;
    let error: JobEnd['error'];
    let logId: number | null = null;
    ctl.progress({ done, total, failed });
    if (addresses.length > 0 && (total > 0 || req.choice)) {
      logId = this.log.open({ kind: 'clean', address: top.address, name: this.mail.nameOf(top.address), senders: Math.max(1, senders) });
    }
    const entry = logId;
    const endOfLog = entry !== null ? this.log.keep(entry) : null;
    let choicesSaved: number | undefined;
    let stopped: boolean;
    try {
      const byAccount = new Map<string, CleanItem[]>();
      for (const i of items) {
        const l = byAccount.get(i.accountId);
        if (l) l.push(i);
        else byAccount.set(i.accountId, [i]);
      }
      const size = new PartSize();
      accounts: for (const [accountId, list] of byAccount) {
        const trash = this.ctx.folders.rowByRole(accountId, 'trash');
        if (!trash) {
          total -= list.length;
          continue;
        }
        for (const part of inParts(list, size)) {
          if (ctl.cancelled) break accounts;
          const byId = new Map(part.map((i) => [i.id, i]));
          try {
            // Always a move to the Trash folder, never "delete": that could be for good.
            const r = await this.actions.applyPart(part.map((i) => i.id), { type: 'move', destFolderId: trash.id }, {
              by: 'app',
              logId: entry!,
              accept: (row) => {
                const i = byId.get(row.id)!;
                return (
                  this.clean.stillMovable(row, i, gmail) &&
                  (req.includeProtected || !this.mail.isPerson(i.address)) &&
                  (!req.keepNewest || newest.mayGo(i))
                );
              },
              inTx: (moved) => this.log.add(entry!, moved),
            });
            size.took(r.ms, part.length);
            done += r.moved.length;
            failed += r.res.failed.length;
            total -= r.skipped;
            out?.succeeded.push(...r.res.succeeded);
            out?.failed.push(...r.res.failed);
            error ??= r.res.failed[0]?.error;
          } catch (e) {
            error = toAppError(e);
            this.ctx.log.warn({ err: error.details ?? error.message }, 'a part of a clean-up failed');
            failed = total - done;
            break accounts;
          }
          ctl.progress({ done, total, failed });
          await breathe();
        }
      }
      stopped = ctl.cancelled && !error;
      if (req.choice) {
        choicesSaved = 0;
        if (!stopped && !error && entry !== null) {
          this.ctx.db.transaction(() => {
            const before = this.choices.snapshot(addresses);
            choicesSaved = this.choices.set(addresses, req.choice!, req.includeProtected).set.length;
            this.log.setChoices(entry, this.choices.completeSnapshot(before));
          })();
        }
      }
    } finally {
      endOfLog?.();
    }
    if (done > 0) this.log.changed();
    this.tell();
    return {
      done,
      total,
      failed,
      ...(stopped ? { stopped: true } : {}),
      ...(error ? { error } : {}),
      ...(entry !== null && (done > 0 || choicesSaved) ? { undoToken: logToken(entry), undoCount: done } : {}),
      ...(done > 0 ? { unsure: this.actions.unanswered(new Set([entry!])) } : {}),
      ...(entry !== null && done > 0 ? { logId: entry } : {}),
      ...(choicesSaved !== undefined ? { choicesSaved } : {}),
    };
  }

  /** Is this undo token one of ours? */
  hasToken(token: string): boolean {
    return logIdOf(token) !== null;
  }

  /** Undo from the toast: the mail comes back, and the choices this clean-up made are taken back. */
  async undoToken(token: string): Promise<UndoRes> {
    const id = logIdOf(token)!;
    if (this.log.empty.has(id)) return { restored: [], asked: 0, gone: 0, later: 0, unsure: 0 };
    const res = await this.log.undo(id);
    const choices = this.log.takeChoices(id);
    if (choices) this.choices.takeBack(choices);
    this.log.dropIfEmpty(id);
    if (res.restored === 0 && !choices) {
      if (res.later + res.unsure > 0) throw notBackNow(res, 'Trash');
      if (res.gone === 0) throw new AppException('NOT_FOUND', 'This can no longer be undone.');
    }
    const { ids, ...n } = res;
    return { ...n, restored: ids };
  }

  async searchServer(req: CleanupServerReq): Promise<CleanupServerRes> {
    const ids = this.ctx.accounts
      .list()
      .filter((a) => a.enabled && (!req.accountIds || req.accountIds.includes(a.id)))
      .map((a) => a.id);
    let res: CleanupServerRes | null = null;
    const end = await this.jobs.start(
      req.jobId,
      async (ctl) => {
        const r = await this.server.run(this.addressesOf(req), ids, ctl);
        res = r.res;
        return r.end;
      },
      { apart: true },
    );
    if (!res) throw new AppException(end.error?.code ?? 'INTERNAL', end.error?.message ?? 'Something went wrong.', end.error ?? {});
    return res;
  }

  // ---------- older calls ("Move all from this sender to Trash", one account) ----------

  countFromSender(accountId: string, address: string): { count: number } {
    const n = this.addressesOf({ addresses: [address] }).map((a) => this.clean.of(a, { accountIds: [accountId] }).movable.length);
    return { count: n[0] ?? 0 };
  }

  /** The same way as every clean-up: the same checks, one entry in the History. The user named this sender. */
  async trashFromSender(accountId: string, address: string): Promise<ApplyActionRes> {
    const out: ApplyActionRes = { succeeded: [], failed: [] };
    const stopped = () => this.stopped;
    const ctl: JobControl = {
      get cancelled() {
        return stopped();
      },
      progress: () => undefined,
    };
    const end = await this.actions.turns.during([accountId], () =>
      this.runJob({ addresses: [address], accountIds: [accountId], includeProtected: true }, ctl, out),
    );
    if (end.error && out.succeeded.length + out.failed.length === 0) {
      throw new AppException(end.error.code, end.error.message, end.error);
    }
    return { ...out, ...(end.undoToken ? { undoToken: end.undoToken, undoCount: end.undoCount } : {}) };
  }
}

function parseCursor(cursor: string): ListItem {
  try {
    const [address, mail, opened, lastMs, sortName] = JSON.parse(cursor) as [string, number, number, number, string];
    if (typeof address === 'string' && typeof mail === 'number') return { address, mail, opened, lastMs, sortName, name: null, lists: 0 };
  } catch {
    /* below */
  }
  throw new AppException('INVALID_INPUT', 'The page position is not valid.');
}
