// Wires repos and services together. Used by engine/index.ts (utility process) and by tests.
import { join } from 'node:path';
import type { AppEvent, AppSettings, ComposeMode, IpcReq, IpcRes } from '../shared/ipc';
import type { EngineChannel } from '../shared/channels';
import type { DbRecovery, DbRepairSummary, MainToEngineMethods } from '../shared/internal';
import { makeNetworkDeps, type DiscoverDeps } from './accounts/autodiscover';
import { SignInGate } from './accounts/signInGate';
import { AccountService } from './accounts/accountService';
import { EventHub, type EngineContext, type SecretsClient } from './context';
import type { Db } from './db/connection';
import { DISK_FULL_TEXT, isDiskFull, noteDbError } from './db/dbErrors';
import { DB_FILE, openMailDatabase, repairToldTo } from './db/open';
import { Housekeeping } from './housekeeping';
import { AppException } from '../shared/errors';
import { AccountRepo } from './db/repos/accountRepo';
import { FolderRepo } from './db/repos/folderRepo';
import { MessageRepo } from './db/repos/messageRepo';
import { FolderService } from './folders/folderService';
import type { ConnTimings } from './imap/connTimings';
import { SessionManager } from './imap/sessionManager';
import type { Logger } from './logger';
import { ComposeService } from './smtp/composeService';
import { within } from './within';
import { ScheduledService } from './smtp/scheduledService';
import { SearchService } from './search/searchService';
import { ActionService } from './messages/actionService';
import { rowKey } from './messages/identity';
import { Jobs } from './messages/jobs';
import { SelectionService } from './messages/selectionService';
import { SendersService } from './senders/sendersService';
import { MessageService } from './messages/messageService';
import { MailReader } from './messages/mailReader';
import { EmlService } from './messages/emlService';
import { ConversationService } from './messages/conversationService';
import { RulesService } from './messages/rulesService';
import { ThreadBackfill } from './messages/threadBackfill';
import { SnippetRepair } from './messages/snippetRepair';
import { WordsRepair } from './messages/wordsRepair';
import { ContactService } from './contacts/contactService';
import { pruneBodyCache } from './messages/bodyCache';
import { LightUndo } from './messages/lightShared';
import { SnoozeService } from './messages/snoozeService';
import { PinMuteService } from './messages/pinMuteService';
import { UnsubscribeService } from './messages/unsubscribeService';

/**
 * The stored folder counts are recomputed from the messages at start only when this marker (database
 * version + counting rule) differs from the one stored: after an update or a migration, not on every
 * start. Between those, every sync and every action recomputes the folders it touches.
 */
const COUNTS_RULE = 2; // 2: snoozed mail is not counted
const COUNTS_KEY = 'folder_counts_marker';

export interface EngineOptions {
  dataDir: string;
  send: (e: AppEvent) => void;
  secrets: SecretsClient;
  settings: () => AppSettings;
  log: Logger;
  db?: Db; // tests pass an in-memory DB
  nativeBinding?: string;
  discoverDeps?: DiscoverDeps;
  now?: () => number;
  /** Test-only: extra CA certificate trusted for IMAP TLS (fixture server). */
  imapTrustedCa?: string | Buffer;
  /** Test-only: extra CA certificate trusted for SMTP TLS. */
  smtpTrustedCa?: string | Buffer;
  smtpOverrides?: Record<string, unknown>;
  actionRetryDelaysMs?: number[];
  actionPauseScale?: number;
  sendRetryDelaysMs?: number[];
  /** Pause between two scheduled messages that go out one after the other (default 2000). */
  scheduledSpacingMs?: number;
  /** Test-only: wait after the first sync before the background download starts (default 20000). */
  prefetchStartDelayMs?: number;
  /** Test-only: pause between two background downloads of one account (default 250). */
  prefetchGapMs?: number;
  /** Test-only: wait before the check for missing mail starts (default 15000). */
  gapCheckDelayMs?: number;
  /** Test-only: pause of an account after a server rate-limit answer (default 10 minutes). */
  prefetchPauseMs?: number;
  /** Test-only: wait after the start before older mail is counted for the Senders page (default 20000). */
  senderFillDelayMs?: number;
  /** Test-only: wait after the start before the one-time repair of list snippets (default 5000). */
  snippetRepairDelayMs?: number;
  /** Test-only: wait after that before the one-time repair of the search words (default 30000). */
  wordsRepairDelayMs?: number;
  /** Messages per batch when rules run on a folder (default 500). */
  rulesBatchSize?: number;
  /** What Windows says about the network when the engine starts (default: online). */
  online?: boolean;
  /** Test-only: other waits, or another clock, for the connection logic. */
  connTimings?: Partial<ConnTimings>;
  /** The app version (a new version may try mail that could not be read once more). */
  appVersion?: string;
  /** The built messages/parseSource file, started as a worker thread for big mail. Default: no worker. */
  parseWorkerFile?: string;
  /** Test-only: how long one message may take to read (default 12000). */
  parseLimitMs?: number;
  /** What to do with the mail database before it is opened (after a problem, chosen by the user). */
  recovery?: DbRecovery;
}

type Handlers = { [C in EngineChannel]: (req: IpcReq<C>) => Promise<IpcRes<C>> | IpcRes<C> };

export interface Engine {
  /** Set when the mail database was repaired at this start. */
  repaired?: DbRepairSummary;
  /** Backups, health check and clean-up while nothing happens. */
  housekeeping: Housekeeping;
  ctx: EngineContext;
  sessions: SessionManager;
  actions: ActionService;
  compose: ComposeService;
  scheduled: ScheduledService;
  rules: RulesService;
  /** Senders, clean-up and choices for new mail (DESIGN-SPEC 0.8). */
  senders: SendersService;
  /** Snooze, pin / mute and unsubscribe (DESIGN-SPEC 3.13). */
  light: { snooze: SnoozeService; pinMute: PinMuteService; unsubscribe: UnsubscribeService };
  handle(channel: string, payload: unknown): Promise<unknown>;
  /** The settings changed (the settings() callback now returns the new values). */
  applySettings(): Promise<void>;
  start(): void;
  /**
   * Stop everything and close the database. Without a limit it waits for a send that is running, however
   * long that takes; with one it gives up in time (the next start goes on from what the database says).
   */
  shutdown(limitMs?: number): Promise<void>;
  /** Test hook: resolves when messages stored before conversations existed are threaded. */
  threadsReady(): Promise<void>;
  /** Test hook: resolves when list snippets that showed code are rebuilt from stored bodies. */
  snippetRepairReady(): Promise<void>;
  /** Test hook: start the one-time repair again (it does nothing when its markers say it is done). */
  restartSnippetRepair(): void;
}

export function createEngine(opts: EngineOptions): Engine {
  const opened = opts.db
    ? { db: opts.db }
    : openMailDatabase({
        dataDir: opts.dataDir,
        nativeBinding: opts.nativeBinding,
        recovery: opts.recovery,
        log: opts.log,
        now: opts.now,
      });
  const db = opened.db;
  const folders = new FolderRepo(db);
  const ctx: EngineContext = {
    dataDir: opts.dataDir,
    db,
    accounts: new AccountRepo(db),
    folders,
    messages: new MessageRepo(db),
    hub: new EventHub(opts.send, () => folders.counts()),
    secrets: opts.secrets,
    log: opts.log,
    settings: opts.settings,
    now: opts.now ?? (() => Date.now()),
    imapTrustedCa: opts.imapTrustedCa,
    smtpTrustedCa: opts.smtpTrustedCa,
    smtpOverrides: opts.smtpOverrides,
    actionRetryDelaysMs: opts.actionRetryDelaysMs,
    actionPauseScale: opts.actionPauseScale,
    sendRetryDelaysMs: opts.sendRetryDelaysMs,
    scheduledSpacingMs: opts.scheduledSpacingMs,
    prefetchStartDelayMs: opts.prefetchStartDelayMs,
    prefetchGapMs: opts.prefetchGapMs,
    prefetchPauseMs: opts.prefetchPauseMs,
    gapCheckDelayMs: opts.gapCheckDelayMs,
    rulesBatchSize: opts.rulesBatchSize,
    connTimings: opts.connTimings,
    recentMoves: new Map(),
  } as unknown as EngineContext;
  ctx.signInGate = new SignInGate(
    (id) => ctx.accounts.get(id),
    (id, force) => ctx.secrets.getCredential(id, force),
  );
  ctx.contacts = new ContactService(ctx);
  const sessions = new SessionManager(ctx, opts.online ?? true);
  const accounts = new AccountService(ctx, sessions, opts.discoverDeps ?? makeNetworkDeps());
  ctx.messages.appVersion = opts.appVersion ?? '';
  const reader = new MailReader(opts.parseWorkerFile ?? null, ctx.log, opts.parseLimitMs);
  const messages = new MessageService(ctx, sessions, reader);
  ctx.prefetchMessage = (id) => messages.prefetch(id);
  const actions = new ActionService(ctx, sessions);
  const folderSvc = new FolderService(ctx, sessions, actions);
  const search = new SearchService(ctx, sessions);
  const compose = new ComposeService(ctx, sessions, messages, actions);
  const scheduled = new ScheduledService(ctx, sessions, compose);
  const eml = new EmlService(ctx, (src, mode, files) => compose.prepareFromParsed(src, mode as Exclude<ComposeMode, 'new'>, files), reader);
  const rules = new RulesService(ctx, actions);
  const conversations = new ConversationService(ctx, messages, actions);
  const lightUndo = new LightUndo(() => ctx.now());
  const snooze = new SnoozeService(ctx, actions, lightUndo);
  const pinMute = new PinMuteService(ctx, actions, lightUndo);
  const unsubscribe = new UnsubscribeService(ctx, messages, compose);
  ctx.light = {
    async onNewMail(folder, res) {
      if (res.kind === 'initial') pinMute.markAgain(res.added);
      if (res.kind !== 'incremental' || res.added.length === 0) return;
      // A reply in a conversation with snoozed messages brings them back at once.
      if (snooze.hasSnoozed()) {
        const byAccount = new Map<string, string[]>();
        for (const id of res.added) {
          const r = ctx.messages.row(id);
          if (!r?.thread_id) continue;
          const l = byAccount.get(r.account_id) ?? [];
          l.push(r.thread_id);
          byAccount.set(r.account_id, l);
        }
        for (const [a, t] of byAccount) await snooze.wakeThreads(a, t);
      }
      await pinMute.onNewMail(folder, res);
    },
  };
  const housekeeping = new Housekeeping(ctx, {
    dbFile: opts.db ? null : join(opts.dataDir, DB_FILE),
    nativeBinding: opts.nativeBinding,
    onOlderVersion: () => wordsRepair.startOver(),
  });
  ctx.onAccountRemoving = (id) => housekeeping.accountRemoving(id);
  ctx.onAccountStays = (id) => housekeeping.accountStays(id);
  ctx.onAccountRemoved = () => housekeeping.accountRemoved();
  const jobs = new Jobs(ctx);
  const selection = new SelectionService(ctx, actions, search, jobs);
  actions.onSnoozeRestored = () => void snooze.recheck();
  const senders = new SendersService(ctx, actions, sessions, unsubscribe, jobs);
  const threadBackfill = new ThreadBackfill(ctx);
  const snippetRepair = new SnippetRepair(ctx, () => sessions.readSnippetsAgain());
  const wordsRepair = new WordsRepair(ctx, () => sessions.onBattery || sessions.workQueued() || housekeeping.busy());
  ctx.hub.threadSource = {
    keysOf: (ids) => ctx.messages.threadKeysOf(ids),
    drain: () => ctx.messages.drainTouchedThreads(),
    enabled: () => ctx.settings().groupConversations === true,
  };

  const handlers: Handlers = {
    'accounts.list': () => accounts.list(),
    'accounts.discover': (r) => accounts.discover(r.email),
    'accounts.test': (r) => accounts.test(r),
    'accounts.add': (r) => accounts.add(r),
    'accounts.update': (r) => accounts.update(r),
    'accounts.updateCredentials': (r) => accounts.updateCredentials(r.accountId, r.password),
    'accounts.remove': (r) => accounts.remove(r.accountId),
    'accounts.reorder': (r) => accounts.reorder(r.orderedIds),
    'accounts.statuses': () => sessions.statuses(),

    'folders.list': (r) => folderSvc.list(r?.accountId),
    'folders.counts': () => folders.counts(),
    'folders.create': (r) => folderSvc.create(r),
    'folders.rename': (r) => folderSvc.rename(r),
    'folders.delete': (r) => folderSvc.delete(r),
    'folders.count': (r) => folderSvc.count(r),

    'messages.list': (r) => messages.list(r),
    'messages.get': (r) => messages.get(r.messageId, r.auto),
    'messages.getHeaders': (r) => messages.getHeaders(r.messageIds),
    'messages.rawSource': (r) => messages.rawSource(r.messageId),
    'messages.apply': (r) => actions.apply(r),
    'conversations.list': (r) => conversations.list(r),
    'conversations.get': (r) => conversations.get(r),
    'conversations.act': (r) => conversations.act(r),
    'attachments.cidData': (r) => messages.cidData(r.messageId, r.contentId),
    'eml.get': (r) => eml.get(r.token),
    'eml.cidData': (r) => eml.cidData(r.token, r.contentId),
    'eml.rawSource': (r) => eml.rawSource(r.token),
    'eml.compose': (r) => eml.composeFrom(r.token, r.mode),

    'folders.empty': (r) => actions.emptyFolder(r.folderId),
    'selection.create': (r) => selection.create(r),
    'selection.apply': (r) => selection.apply(r),
    'selection.cutOff': () => selection.cutOff(),
    'job.cancel': (r) => jobs.cancel(r.jobId),
    'messages.undo': (r) =>
      lightUndo.has(r.undoToken)
        ? lightUndo.undo(r.undoToken)
        : senders.hasToken(r.undoToken)
          ? senders.undoToken(r.undoToken)
          : actions.undo(r.undoToken),
    'messages.countFromSender': (r) => senders.countFromSender(r.accountId, r.address),
    'messages.trashFromSender': (r) => senders.trashFromSender(r.accountId, r.address),
    'senders.list': (r) => senders.list(r),
    'senders.unsubscribeInfo': (r) => senders.unsubscribeInfo(r.addresses, r.accountIds),
    'cleanup.preview': (r) => senders.preview(r),
    'cleanup.run': (r) => senders.run(r),
    'cleanup.searchServer': (r) => senders.searchServer(r),
    'senderChoice.list': () => senders.choices.list(),
    'senderChoice.set': (r) => senders.choices.set(r.addresses, r.choice, r.personOk === true),
    'senderChoice.remove': (r) => senders.choices.remove(r.addresses),
    'senderChoice.restore': (r) => senders.choices.restore(r.choices),
    'cleanupLog.list': (r) => senders.log.list(r),
    'cleanupLog.items': (r) => senders.log.items(r.id),
    'cleanupLog.undo': async (r) => {
      const { ids: _ids, ...res } = await senders.log.undo(r.id);
      return res;
    },
    'unsubscribe.info': (r) => unsubscribe.info(r.messageId),
    'unsubscribe.forgetHistory': () => unsubscribe.forgetHistory(),
    'snooze.set': (r) => snooze.set(r),
    'snooze.clear': (r) => snooze.clear(r),
    'snooze.list': (r) => snooze.list(r?.accountId),
    'snooze.count': () => snooze.countAll(),
    'pin.set': (r) => pinMute.set(r),
    'mute.set': (r) => pinMute.setMuted(r),
    'messages.markAllRead': (r) => actions.markAllRead(r),
    'senders.allowImages': (r) => messages.allowSenderImages(r.address, r.allow),
    'senders.listAllowed': () => ctx.messages.listAllowedSenders(),
    'compose.attachData': (r) => compose.attachData(r),
    'compose.prepare': (r) => compose.prepare(r),
    'compose.discard': (r) => compose.discard(r.draftId),
    'compose.clearPaused': (r) => compose.clearPaused(r.draftId),
    'compose.saveDraft': (r) => compose.saveDraft(r),
    'compose.send': (r) => compose.send(r),
    'drafts.retrySave': (r) => compose.retrySave(r.messageId),
    'outbox.list': () => compose.list(),
    'outbox.retry': (r) => compose.retry(r.outboxId),
    'outbox.markSent': (r) => compose.markSent(r.outboxId),
    'outbox.cancel': (r) => compose.cancel(r.outboxId),

    'contacts.suggest': (r) => ctx.contacts.suggest(r.query, r.accountId, r.limit ?? 8),
    'contacts.forget': (r) => ctx.contacts.forget(r.address),
    'contacts.get': (r) => ctx.contacts.get(r.address),

    'scheduled.create': (r) => scheduled.create(r),
    'scheduled.reschedule': (r) => scheduled.reschedule(r.id, r.sendAt),
    'scheduled.sendNow': (r) => scheduled.sendNow(r.id),
    'scheduled.cancel': (r) => scheduled.cancel(r.id),
    'scheduled.delete': (r) => scheduled.delete(r.id),
    'scheduled.list': (r) => scheduled.list(r?.accountId),
    'scheduled.get': (r) => scheduled.get(r.id),
    'scheduled.count': () => scheduled.count(),
    'scheduled.nextDue': () => scheduled.nextDue(),

    'rules.list': () => rules.list(),
    'rules.create': (r) => rules.create(r),
    'rules.update': (r) => rules.update(r.id, r.patch),
    'rules.delete': (r) => rules.delete(r.id),
    'rules.reorder': (r) => rules.reorder(r.ids),
    'rules.countMatches': (r) => rules.countMatches(r),
    'rules.runNow': (r) => rules.runNow(r),
    'rules.cancelRun': (r) => rules.cancelRun(r.runId),
    'rulesActivity.list': () => rules.activityList(),
    'rulesActivity.undo': (r) => rules.undoActivity(r.id),
    'rulesActivity.clear': () => rules.clearActivity(),

    'search.local': (r) => search.local(r),
    'search.server': (r) => search.server(r),

    'sync.account': (r) => {
      sessions.retryNow('user', r.accountId); // not connected: connect now (this also syncs)
      void actions.flush(r.accountId); // "Sync now" also sends waiting changes at once
      void sessions
        .get(r.accountId)
        .syncAll()
        .catch((e) => ctx.log.warn({ accountId: r.accountId, err: String(e?.message ?? e) }, 'checking for mail failed'));
    },
    'sync.folder': (r) => {
      const row = ctx.folders.row(r.folderId);
      if (!row) throw new Error('Folder not found');
      void sessions
        .get(row.account_id)
        .syncFolderById(r.folderId)
        .catch(() => undefined); // the session has logged it
    },
    'sync.all': () => {
      sessions.retryNow('user');
      for (const id of actions.queue.accountsWithOps()) void actions.flush(id);
      void sessions.syncAll();
    },
    'sync.loadOlder': (r) => messages.loadOlder(r),

    'system.networkChanged': async (r) => {
      await sessions.setOnline(r.online);
      if (r.online) {
        compose.onOnline();
        void scheduled.recheck();
      }
    },
  };

  /** The message a notification was about, or null when it is gone (its id may be another mail's by now). */
  const notified = (r: { accountId: string; messageId: number; key: string }) => {
    const row = ctx.messages.row(r.messageId);
    if (row && row.account_id === r.accountId && rowKey(row) === r.key) return row;
    ctx.log.info({ messageId: r.messageId, exists: row !== null }, 'a notification is about a message that is gone; ignored');
    return null;
  };

  const internal: {
    [K in
      | 'engine.settings'
      | 'attachments.prepare'
      | 'attachments.release'
      | 'preview.list'
      | 'preview.prepare'
      | 'preview.progress'
      | 'preview.cancel'
      | 'messages.sourceBytes'
      | 'eml.open'
      | 'eml.close'
      | 'eml.attachment'
      | 'eml.attachments'
      | 'attachments.register'
      | 'accounts.reconnect'
      | 'unsubscribe.record'
      | 'unsubscribe.targets'
      | 'unsubscribe.sendMailto'
      | 'notifications.action'
      | 'notifications.check'
      | 'quit.info'
      | 'quit.sendNow'
      | 'drafts.idOfRow'
      | 'scheduled.recheck'
      | 'system.powerChanged']: (
      req: MainToEngineMethods[K]['req'],
    ) => Promise<MainToEngineMethods[K]['res']> | MainToEngineMethods[K]['res'];
  } = {
    // Settings are read lazily through opts.settings(); a smaller cache cap trims at once.
    'engine.settings': () => {
      sessions.prefetchSettingsChanged();
      return cleanBodyCache();
    },
    'system.powerChanged': (r) => sessions.setOnBattery(r.onBattery),
    'attachments.prepare': (r) => messages.prepareAttachment(r.attachmentId, r.hold),
    'attachments.release': (r) => messages.releaseAttachment(r.hold),
    'preview.list': (r) => (r.token === undefined ? messages.previewList(r.attachmentId, r.messageId) : eml.previewList(r.token, r.attachmentId)),
    'preview.prepare': (r) => messages.preparePreview(r.attachmentId, r.hold),
    'preview.progress': (r) => messages.previewProgress(r.hold),
    'preview.cancel': (r) => messages.cancelPreview(r.hold),
    'messages.sourceBytes': (r) => messages.sourceBytes(r.messageId),
    'eml.open': (r) => eml.open(r),
    'eml.close': (r) => eml.close(r.token),
    'eml.attachment': (r) => eml.attachment(r.token, r.attachmentId),
    'eml.attachments': (r) => eml.attachments(r.token),
    'attachments.register': async (r) => {
      const out = [];
      for (const f of r.files) out.push(await compose.registerFile(f.path, f.filename, f.contentType));
      return out;
    },
    'accounts.reconnect': async (r) => {
      ctx.log.info({ accountId: r.accountId }, 'credentials updated; reconnecting');
      await sessions.restart(r.accountId);
      void scheduled.recheck();
    },
    'unsubscribe.record': (r) => unsubscribe.record(r.messageId, r.method),
    'unsubscribe.targets': (r) => unsubscribe.targets(r.messageId),
    'unsubscribe.sendMailto': (r) => unsubscribe.sendMailto(r),
    // A button on a notification (DESIGN-SPEC 3.13.3): silent when the message is gone, read, archived or deleted.
    'notifications.action': async (r) => {
      const row = notified(r);
      if (!row || row.flag_deleted === 1) return { done: false };
      if (r.action === 'read') {
        if (row.flag_seen === 1) return { done: false };
        const res = await actions.apply({ messageIds: [row.id], action: { type: 'markRead', read: true } });
        return { done: res.succeeded.length > 0 };
      }
      if (ctx.folders.row(row.folder_id)?.role !== 'inbox') return { done: false };
      if (r.action === 'delete') {
        // SAFETY: the normal `delete` is PERMANENT when the account has no Trash folder or the message is
        // already in Trash. A button must only ever move to Trash, so refuse silently when Trash is unknown.
        if (!ctx.folders.rowByRole(row.account_id, 'trash')) return { done: false };
        const del = await actions.apply({ messageIds: [row.id], action: { type: 'delete' } });
        return { done: del.succeeded.length > 0, undoToken: del.undoToken };
      }
      const res = await actions.apply({ messageIds: [row.id], action: { type: 'archive' } });
      return { done: res.succeeded.length > 0, undoToken: res.undoToken };
    },
    'quit.info': () => ({ scheduled: scheduled.dueSoon(), ...compose.unsent() }),
    'quit.sendNow': (r) => compose.sendNow(r.limitMs),
    'drafts.idOfRow': (r) => compose.draftIdOfRow(r.messageId),
    'notifications.check': (r) => ({ same: notified(r) !== null }),
    // The PC woke up or was unlocked: clocks may have jumped, so look at the schedule and the snoozed mail again.
    // The network connections are most likely dead after sleep: connect again now, not after the backoff.
    'scheduled.recheck': (r) => {
      sessions.retryNow(r.reason);
      void scheduled.recheck();
      void snooze.recheck();
      void senders.tick(true);
    },
  };

  let cacheTimer: ReturnType<typeof setInterval> | null = null;
  let firstCleanTimer: ReturnType<typeof setTimeout> | null = null;
  let cacheCleaning: Promise<void> | null = null;
  const cleanBodyCache = (): Promise<void> => {
    cacheCleaning ??= pruneBodyCache(ctx)
      .then(() => undefined)
      .catch((e) => ctx.log.warn({ err: String(e?.message ?? e) }, 'body cache cleanup failed'))
      .finally(() => {
        cacheCleaning = null;
      });
    return cacheCleaning;
  };

  return {
    ...('repaired' in opened && opened.repaired ? { repaired: opened.repaired } : {}),
    housekeeping,
    ctx,
    sessions,
    actions,
    compose,
    scheduled,
    rules,
    senders,
    light: { snooze, pinMute, unsubscribe },
    applySettings: () => {
      sessions.prefetchSettingsChanged();
      return cleanBodyCache();
    },
    threadsReady: () => threadBackfill.whenDone(),
    snippetRepairReady: () => snippetRepair.whenDone(),
    restartSnippetRepair: () => snippetRepair.start(),
    async handle(channel, payload) {
      const h = (handlers as Record<string, (r: unknown) => unknown>)[channel];
      const i = (internal as Record<string, (r: unknown) => unknown>)[channel];
      if (!h && !i) throw new Error(`Unknown channel: ${channel}`);
      housekeeping.touch();
      try {
        return await (h ?? i)!(payload);
      } catch (e) {
        noteDbError(e); // damage in the database: the user is asked to repair it
        if (isDiskFull(e)) throw new AppException('DB_ERROR', DISK_FULL_TEXT, { details: String((e as Error).message) });
        throw e;
      }
    },
    start() {
      const phases: Record<string, number> = {};
      const t0 = performance.now();
      const phase = <T>(name: string, fn: () => T): T => {
        const t = performance.now();
        try {
          return fn();
        } finally {
          phases[name] = Math.round((performance.now() - t) * 100) / 100;
        }
      };
      phase('folderCounts', () => {
        try {
          const version = db.pragma('user_version', { simple: true });
          const marker = `${version}:${COUNTS_RULE}`;
          const stored = db.prepare('SELECT v FROM kv WHERE k = ?').get(COUNTS_KEY) as { v: string } | undefined;
          if (stored?.v !== marker) {
            folders.recomputeAll();
            db.prepare(
              'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
            ).run(COUNTS_KEY, marker);
          }
          ctx.hub.touchCounts(); // the renderer gets the stored numbers either way
        } catch (e) {
          noteDbError(e);
          ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'recomputing folder counts failed');
        }
      });
      phase('sessions', () => sessions.startAll());
      // Keep downloaded mail under the size cap: once a bit after start, then every hour.
      phase('cacheTimers', () => {
        if (firstCleanTimer) clearTimeout(firstCleanTimer);
        if (cacheTimer) clearInterval(cacheTimer);
        firstCleanTimer = setTimeout(() => void cleanBodyCache(), 30_000);
        firstCleanTimer.unref();
        cacheTimer = setInterval(() => void cleanBodyCache(), 60 * 60_000);
        cacheTimer.unref();
      });
      // Messages that were on their way when the app stopped must not be re-sent by the Outbox.
      phase('scheduledRecover', () => scheduled.recoverOnStart());
      phase('compose', () => compose.start());
      phase('scheduled', () => scheduled.start());
      phase('pinMute', () => pinMute.start());
      phase('snooze', () => snooze.start());
      phase('threadBackfill', () => threadBackfill.start());
      phase('snippetRepair', () => snippetRepair.start(opts.snippetRepairDelayMs ?? 5000));
      phase('senders', () => senders.start(opts.senderFillDelayMs));
      // One-time learning from the headers that are already stored (runs in small chunks).
      phase('contactsBackfill', () => {
        ctx.contacts.warmSoon();
        void ctx.contacts.backfill().catch((e) =>
          ctx.log.warn({ err: String(e?.message ?? e) }, 'contacts backfill failed'),
        );
      });
      phase('leftSecrets', () => {
        void accounts.forgetLeftSecrets().catch((e) =>
          ctx.log.warn({ err: String(e?.message ?? e) }, 'could not look for passwords that are still to be deleted'),
        );
      });
      phase('housekeeping', () => housekeeping.start());
      // (After it: it knows whether an older version was here.)
      phase('wordsRepair', () => wordsRepair.start(opts.wordsRepairDelayMs ?? 30_000, snippetRepair.whenDone()));
      if ('repaired' in opened && opened.repaired) repairToldTo(db);
      phases['total'] = Math.round((performance.now() - t0) * 100) / 100;
      ctx.log.debug({ phasesMs: phases }, 'engine start phases');
    },
    async shutdown(limitMs) {
      if (firstCleanTimer) clearTimeout(firstCleanTimer);
      firstCleanTimer = null;
      if (cacheTimer) clearInterval(cacheTimer);
      cacheTimer = null;
      threadBackfill.stop();
      snippetRepair.stop();
      wordsRepair.stop();
      scheduled.stop();
      snooze.stop();
      messages.close();
      jobs.stop();
      selection.stop();
      senders.stop();
      ctx.contacts.stop();
      if (limitMs !== undefined) {
        const end = Date.now() + limitMs;
        const left = (max = limitMs) => Math.max(0, Math.min(max, end - Date.now()));
        const ms: Record<string, number> = {};
        const timed = async <T>(step: string, p: Promise<T>): Promise<T> => {
          const t = Date.now();
          try {
            return await p;
          } finally {
            ms[step] = Date.now() - t;
          }
        };
        // Little patience for work that goes on at the next start anyway, then cut the connections.
        await timed('housekeeping', within(housekeeping.stop(), left(1000)));
        await timed('jobs', within(jobs.drain(), left(1000)));
        await timed('sending', compose.shutdown(left(3000)));
        actions.stop();
        await timed('changes', within(actions.drain(), left(1000)));
        await timed('connections', within(sessions.shutdown(), left()));
        const rest = Promise.allSettled([compose.drain(), jobs.drain(), senders.choices.idle(), actions.drain(), cacheCleaning]);
        const finished = (await timed('rest', within(rest, left()))) !== undefined;
        ctx.hub.close();
        // Something still runs: leave the database open for it. The process ends now, and what was
        // written is safe without a clean close.
        const t = Date.now();
        if (finished) db.close();
        ms['database'] = Date.now() - t;
        if (finished) ctx.log.info({ ms }, 'closed; time of each step');
        else ctx.log.warn({ ms }, 'closing with work in progress');
        return;
      }
      await housekeeping.stop();
      await jobs.drain();
      await compose.shutdown().catch(() => undefined);
      actions.stop();
      await actions.drain().catch(() => undefined);
      await sessions.shutdown();
      await senders.choices.idle();
      // A body-cache cleanup may still be deleting files and reading the database.
      await cacheCleaning?.catch(() => undefined);
      ctx.hub.close();
      db.close();
    },
  };
}
