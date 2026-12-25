import type { AppError, AppEvent, AppSettings, SendReq } from '../shared/ipc';
import type { Credential, OAuthSessionInfo } from '../shared/internal';
import type { SignInGate } from './accounts/signInGate';
import type { ContactService } from './contacts/contactService';
import type { Db } from './db/connection';
import type { AccountRepo } from './db/repos/accountRepo';
import type { FolderRepo, FolderRow, ListedFolder } from './db/repos/folderRepo';
import type { HeaderInput, MessageRepo, MessageRow } from './db/repos/messageRepo';
import type { ConnTimings } from './imap/connTimings';
import type { Logger } from './logger';
import type { PrefetchResult } from './messages/prefetch';

/** Coalesces change notifications (<= 4/sec) and forwards events to main. */
export class EventHub {
  private pending: {
    folderIds: Set<number>;
    added: Set<number>;
    updated: Set<number>;
    removed: Set<number>;
  } | null = null;
  private countsDirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Where `conversations:changed` comes from (set by the engine): the conversations of changed message
   * ids, and the ones the message repo collected itself (merges, deleted rows).
   */
  threadSource?: {
    keysOf(ids: number[]): { accountId: string; threadId: string }[];
    drain(): Map<string, Set<string>>;
    enabled(): boolean;
  };

  constructor(
    private readonly send: (e: AppEvent) => void,
    private readonly getCounts: () => ReturnType<FolderRepo['counts']>,
    private readonly intervalMs = 250,
  ) {}

  private observers: ((e: AppEvent) => void)[] = [];

  /** Look at every event that is emitted (the rules watch for folder changes). */
  observe(cb: (e: AppEvent) => void): void {
    this.observers.push(cb);
  }

  emit(e: AppEvent): void {
    this.send(e);
    for (const o of this.observers) o(e);
  }

  changed(c: {
    folderIds?: number[];
    added?: number[];
    updated?: number[];
    removed?: number[];
  }): void {
    if (!this.pending) {
      this.pending = {
        folderIds: new Set(),
        added: new Set(),
        updated: new Set(),
        removed: new Set(),
      };
    }
    for (const f of c.folderIds ?? []) this.pending.folderIds.add(f);
    for (const id of c.added ?? []) this.pending.added.add(id);
    for (const id of c.updated ?? []) this.pending.updated.add(id);
    for (const id of c.removed ?? []) {
      this.pending.removed.add(id);
      this.pending.added.delete(id);
      this.pending.updated.delete(id);
    }
    this.countsDirty = true;
    this.schedule();
  }

  /** Conversations changed without message ids (a background pass): send `conversations:changed` soon. */
  touchThreads(): void {
    this.schedule();
  }

  /** Counts changed without message ids (e.g. after folder changes). */
  touchCounts(): void {
    this.countsDirty = true;
    this.schedule();
  }

  private flushThreads(p: EventHub['pending']): void {
    const src = this.threadSource!;
    const byAccount = src.drain();
    if (!src.enabled()) return;
    if (p) {
      for (const k of src.keysOf([...p.added, ...p.updated])) {
        let set = byAccount.get(k.accountId);
        if (!set) byAccount.set(k.accountId, (set = new Set()));
        set.add(k.threadId);
      }
    }
    for (const [accountId, set] of byAccount) {
      if (set.size === 0) continue;
      this.send({ type: 'conversations:changed', accountId, threadIds: [...set] });
    }
  }

  private closed = false;

  /** Send what is waiting and stop: later changes are dropped and no timer is started again. */
  close(): void {
    this.flush();
    this.closed = true;
    this.observers = [];
  }

  private schedule(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => this.flush(), this.intervalMs);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const p0 = this.pending;
    if (this.threadSource) this.flushThreads(p0);
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      this.send({
        type: 'messages:changed',
        folderIds: [...p.folderIds],
        added: [...p.added],
        updated: [...p.updated],
        removed: [...p.removed],
      });
    }
    if (this.countsDirty) {
      this.countsDirty = false;
      this.send({ type: 'counts:changed', ...this.getCounts() });
    }
  }
}

export interface SecretsClient {
  /** `forceRefresh`: for OAuth accounts, get a brand-new access token (the old one was rejected). */
  getCredential(accountId: string, forceRefresh?: boolean): Promise<Credential>;
  set(accountId: string, secret: { password?: string }): Promise<void>;
  delete(accountId: string): Promise<void>;
  peekOAuthSession(sessionId: string): Promise<OAuthSessionInfo>;
  adoptOAuthSession(sessionId: string, accountId: string): Promise<OAuthSessionInfo>;
}

/** The queue of unsynced changes, as the IMAP session code sees it (implemented by ActionService). */
export interface PendingOpsApi {
  /** Number of changes of this account that are not on the server yet. */
  count(accountId: string): number;
  /** What was said at the last try of a change that waits (AccountStatus.pendingReason). */
  waitingReason?(accountId: string): string | null;
  /** Send the waiting changes now. Resolves when the queue is empty or cannot go on. */
  flush(accountId: string): Promise<void>;
  /** Waits for a send that is running right now (does not start one). */
  barrier(accountId: string): Promise<void>;
  /** Messages with a waiting flag change: a sync must not overwrite their flags. */
  messageIdsWithFlagOps(accountId: string): Set<number>;
  /** The account was removed. */
  forgetAccount(accountId: string): void;
  /** The path the server has for a local folder now (a rename that is still waiting is not applied). */
  serverPath?(folder: FolderRow): string;
  /** Apply waiting folder changes to a folder list read from the server. */
  projectFolders?(accountId: string, listed: ListedFolder[]): ListedFolder[];
  /** The namespace prefix the server uses for top-level folders (needed to create folders offline). */
  rememberNamespace?(accountId: string, prefix: string): void;
  /** Counts finished folder changes; a folder list read while it changed must be read again. */
  folderGen?(accountId: string): number;
  /** The folder is created or renamed here but not on the server yet: do not sync it. */
  isFolderPending?(accountId: string, folderId: number): boolean;
  /** While moves of this message wait: where the server has it (`uid` null or `sure` false: look for it). */
  findMove?(
    accountId: string,
    msgId: number,
  ): { path: string | null; uid: number | null; uv: number | null; sure: boolean; destPath: string | null; inFlight: boolean } | undefined;
  /** Which of these headers of a folder are mail whose move out of it waits (their uids). A move learns the new number. */
  leaving?(accountId: string, folderId: number, uv: number, rows: readonly HeaderInput[]): Set<number>;
  /**
   * A transaction in which waiting changes are added or taken out (`mailStored`, "answered"). The list in memory follows
   * the database: when nothing is written, also because the disk is full, it is as it was before.
   */
  atomic?<T>(work: () => T): T;
  /** Mail of this folder was stored: is there some that had to be read again, and what the user put on it still waits? */
  mailStored?(folder: FolderRow): void;
  /** These folders are gone from the server; their rows are about to be removed. */
  foldersGone?(accountId: string, folders: FolderRow[]): void;
}

/** Drafts as the sync and action code sees them (implemented by ComposeService). */
export interface DraftsApi {
  /** Draft uploads that wait for the connection (counted in AccountStatus.pendingCount). */
  queuedCount(accountId: string): number;
  /** The account is online: upload the drafts that wait. */
  flush(accountId: string): Promise<void>;
  /**
   * A sync added these rows to a Drafts folder. Removes the ones that are only a second copy of a
   * draft we show already. Returns the ids it removed.
   */
  reconcile(folderId: number, addedIds: number[], words?: ReadonlyMap<number, string>): number[];
  /** Is this row a draft whose saved text (and list of files) is on this PC? The copy on the server may be older. */
  hasSavedText(messageId: number): boolean;
  /** Is this row a draft that only exists on this PC so far? */
  isLocalDraft(messageId: number): boolean;
  /** The user deleted a local-only draft: forget it. */
  discardRow(messageId: number): Promise<void>;
}

/** Drafts as the sync and action code sees them (implemented by ComposeService). */
export interface DraftsApi {
  /** Draft uploads that wait for the connection (counted in AccountStatus.pendingCount). */
  queuedCount(accountId: string): number;
  /** The account is online: upload the drafts that wait. */
  flush(accountId: string): Promise<void>;
  /**
   * A sync added these rows to a Drafts folder. Removes the ones that are only a second copy of a
   * draft we show already. Returns the ids it removed.
   */
  reconcile(folderId: number, addedIds: number[], words?: ReadonlyMap<number, string>): number[];
  /** Is this row a draft that only exists on this PC so far? */
  isLocalDraft(messageId: number): boolean;
  /** The user deleted a local-only draft: forget it. */
  discardRow(messageId: number): Promise<void>;
}

/**
 * The steps of a send, in order: before the connection; the whole message is with the server except for its
 * end mark; the server said yes; that is written down; the work on this PC is done (draft gone, replied mark);
 * the copy is in Sent.
 */
export type SendPoint = 'beforeConnect' | 'handedOver' | 'accepted' | 'marked' | 'settled' | 'copied';

/** The send-later scheduler, as the compose code sees it (implemented by ScheduledService). */
export interface SchedulerApi {
  /**
   * A message that came from a scheduled send is finished for the schedule: 'sent', 'failed' for good, or
   * 'unclear' (it may have been sent). The last two wait in the Outbox for the user.
   * Runs in the transaction of the Outbox. Returns what to do when that is committed.
   */
  onOutboxFinished(
    outboxId: number,
    scheduledId: number | undefined,
    result: 'sent' | 'failed' | 'unclear',
    error?: AppError,
  ): () => void;
  /**
   * The user cancelled a scheduled message's Outbox row ("Undo send" / remove): the schedule is over,
   * the message becomes a normal draft again. Returns that draft's id.
   */
  onOutboxCancelled(scheduledId: number): { draftId: string | null; after: () => void };
  /**
   * Before the Outbox works on this row: the start may not have been able to write down what became of its
   * schedule. Does it now, or throws (the disk is still full).
   */
  recover(outboxId: number): void;
  /** The text that is scheduled for this draft (null: it is damaged), or undefined when nothing is. */
  planOf(draftId: string): SendReq | null | undefined;
  /** Look for messages that are due now (an account came online, the network came back, the PC woke up). */
  recheck(): Promise<void>;
  /** The account is about to be removed. Returns what deletes its scheduled messages' files: call it when it is gone. */
  forgetAccount(accountId: string): () => Promise<void>;
}

/** The rules, as the sync code sees them (implemented by RulesService). */
export interface RulesApi {
  /** A sync stored new mail in this folder. Runs the rules on it BEFORE the notification is decided. */
  onNewMail(folder: FolderRow, res: { kind: string; added: number[] }): Promise<void>;
  hasRulesFor(accountId: string): boolean;
  /** An account was removed: its rules went with it. */
  afterAccountRemoved(): void;
}

/** The light features (snooze, mute), as the sync code sees them (DESIGN-SPEC 3.13). */
export interface LightApi {
  /** A sync stored new mail in this folder. Runs after the rules and BEFORE the notification is decided. */
  onNewMail(folder: FolderRow, res: { kind: string; added: number[] }): Promise<void>;
}

/** The senders part, as the sync and message code sees it (DESIGN-SPEC 0.8). */
export interface SendersApi {
  /** A folder was synced, or has new mail: the choices for senders, after the rules and BEFORE the notification is decided. */
  afterSync(folder: FolderRow, res: { added: number[] }): Promise<void>;
  /** The user opened this message. */
  opened(row: MessageRow): void;
  /**
   * Mail that was missing here was just stored. Call it in the same step. `isNew`: the server refused it as new mail
   * less than a day ago (imap/newMail.ts), so for the choices it is new mail.
   */
  foundLate(folder: FolderRow, ids: readonly number[], isNew: boolean): void;
}

export interface EngineContext {
  dataDir: string;
  db: Db;
  accounts: AccountRepo;
  folders: FolderRepo;
  messages: MessageRepo;
  contacts: ContactService;
  hub: EventHub;
  secrets: SecretsClient;
  /** Every sign-in reads the account and its password together from here. */
  signInGate: SignInGate;
  log: Logger;
  settings: () => AppSettings;
  now: () => number;
  /**
   * Message-IDs we moved ourselves in the last minutes (key `accountId|<id>`), so the sync that sees
   * the moved message arrive does not raise a "new mail" notification for it.
   */
  recentMoves: Map<string, number>;
  /** Set by the engine once the action service exists. */
  pendingOps?: PendingOpsApi;
  /** Set by the compose service. */
  drafts?: DraftsApi;
  /** Set by the rules service. */
  rules?: RulesApi;
  /** Set by the senders service. */
  senders?: SendersApi;
  /** Set by the engine (snooze wake on reply, mute). */
  light?: LightApi;
  /** Messages per batch when rules run on a folder. Default 500. */
  rulesBatchSize?: number;
  /** Set by the scheduled-send service. */
  scheduler?: SchedulerApi;
  /** Pause between two scheduled messages that are sent one after the other. Default 2000. */
  scheduledSpacingMs?: number;
  /** Wait before a saved draft is uploaded (saves in quick succession become one upload). Default 1500. */
  draftPushDelayMs?: number;
  /** Wait before a failed draft upload is tried again. Default 30000. */
  draftRetryMs?: number;
  /** Pauses between retries of a failed server action. Default [1000, 4000]; tests use []. */
  actionRetryDelaysMs?: number[];
  /** All pauses between tries of queued changes, times this (tests: the real proportions, only shorter). Default 1. */
  actionPauseScale?: number;
  /** Pauses before the automatic re-sends of a message that failed temporarily. */
  sendRetryDelaysMs?: number[];
  /** Waits between two looks into the Sent folder for a message that may have been sent. */
  sentCheckDelaysMs?: number[];
  /** Waits before such a look is repeated when it could not be done (no connection, the search was refused). */
  sentLookRetryMs?: number[];
  /** After a send: the first sync of the Sent folder, and the pauses before the next ones (smtp/sentWatch.ts). */
  sentSyncDelaysMs?: number[];
  /** Opening a message that takes longer than this is logged with the time per step. Default 2000. */
  slowOpenMs?: number;
  /** Test hook: how long an open waits for the files of a mail whose text is here, and how long Edit and Forward do. */
  filesWaitMs?: { open: number; compose: number };
  /** Wait before an Outbox step that broke off (a full disk) is looked at again. Default 60000. */
  outboxRetryMs?: number;
  /** Wait before snoozed mail that could not come back (a full disk) is tried again. Default 60000. */
  snoozeRetryMs?: number;
  /** Test-only: called at the named points of a send, so a test can stop the process exactly there. */
  sendCheckpoint?: (point: SendPoint) => Promise<void> | void;
  /** Test-only: extra CA certificate trusted for SMTP TLS. Never set in production. */
  smtpTrustedCa?: string | Buffer;
  /** Test-only: extra nodemailer transport options (e.g. a fixed port). */
  smtpOverrides?: Record<string, unknown>;
  /** Test-only: extra CA certificate trusted for IMAP TLS. Never set in production. */
  imapTrustedCa?: string | Buffer;
  /** Set by the engine: download one message body in the background (see messages/prefetch.ts). */
  prefetchMessage?: (id: number) => Promise<PrefetchResult>;
  /** Test-only: other waits, or another clock, for the connection logic (see imap/connTimings.ts). */
  connTimings?: Partial<ConnTimings>;
  /** Wait after the first sync before the background download starts. Default 20000. */
  prefetchStartDelayMs?: number;
  /** Pause between two background downloads of one account. Default 250. */
  prefetchGapMs?: number;
  /** Wait before the check for missing mail starts (see imap/gapRunner.ts). Default 15000. */
  gapCheckDelayMs?: number;
  /** Pause between two steps of that check. Default 300. */
  gapPauseMs?: number;
  /** True: `disk:full` was told, and no new mail was saved since then. Undefined: not known (the engine is new). */
  diskFull?: boolean;
  /** An account is about to be removed (written down first: older backups still hold its data). */
  onAccountRemoving?: (accountId: string) => void;
  /** ... and that did not happen (a full disk). */
  onAccountStays?: (accountId: string) => void;
  /** An account was removed: older backups that still hold its data are replaced. */
  onAccountRemoved?: () => void;
  /** Pause of an account after a server rate-limit answer. Default 10 minutes. */
  prefetchPauseMs?: number;
}

/** The part of the account status about changes that are not on the server yet. */
export function pendingStatus(ctx: EngineContext, accountId: string): { pendingCount: number; pendingReason?: string } {
  const why = ctx.pendingOps?.waitingReason?.(accountId);
  return { pendingCount: pendingTotal(ctx, accountId), ...(why ? { pendingReason: why } : {}) };
}

/** Everything of one account that waits for the server: queued changes plus draft uploads. */
export function pendingTotal(ctx: EngineContext, accountId: string): number {
  return (ctx.pendingOps?.count(accountId) ?? 0) + (ctx.drafts?.queuedCount(accountId) ?? 0);
}
