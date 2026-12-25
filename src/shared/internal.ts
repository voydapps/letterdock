// Channels between main and the engine that the renderer never sees.
import type { AppSettings, DraftAttachment } from './ipc';

export type Credential =
  | { kind: 'password'; password: string }
  | { kind: 'oauth'; accessToken: string; expiresAt: number };

export interface SecretRecord {
  password?: string;
  /** OAuth (Microsoft). Never leave main except the short-lived access token. */
  refreshToken?: string;
  accessToken?: string;
  accessExpiresAt?: number;
  oauthProvider?: 'microsoft';
}

/** What an unfinished or finished OAuth sign-in gives the engine (no refresh token). */
export interface OAuthSessionInfo {
  email: string;
  accessToken: string;
  expiresAt: number;
}

/** Engine asks main (main owns safeStorage). */
export interface EngineToMainMethods {
  /** Blocking work starts or ends: the watchdog must be patient (handled by EngineHost). */
  'engine.longTask': { req: { running: boolean; label: string }; res: void };
  /** The running engine found damage in the mail database (handled by EngineHost). */
  'engine.dbProblem': { req: DbProblem; res: void };
  'secrets.getCredential': {
    req: { accountId: string; forceRefresh?: boolean };
    res: Credential;
  };
  'secrets.set': { req: { accountId: string; secret: SecretRecord }; res: void };
  'secrets.delete': { req: { accountId: string }; res: void };
  /** Look at a finished OAuth sign-in (used by accounts.test). Does not consume it. */
  'secrets.peekOAuthSession': { req: { sessionId: string }; res: OAuthSessionInfo };
  /** Move a finished OAuth sign-in's tokens under the new account id. Consumes the session. */
  'secrets.adoptOAuthSession': {
    req: { sessionId: string; accountId: string };
    res: OAuthSessionInfo;
  };
}

/** Why the mail database cannot be used (see engine/db/dbErrors.ts). */
export type DbProblemKind = 'corrupt' | 'newer' | 'missing' | 'full' | 'locked' | 'other';

export interface DbProblem {
  kind: DbProblemKind;
  /** Technical text for the log and the small print of the dialog. */
  detail: string;
  /** When the newest backup was made (epoch ms), if there is one. */
  backupAt?: number | null;
}

/**
 * What the engine does with the database before it opens it (the user chose it in a dialog).
 * 'repair': build a new database from what is readable and the newest backup; the old file is moved aside.
 * 'fresh': the database is gone and the user does not want the backup: start with an empty one.
 */
export type DbRecovery = 'repair' | 'fresh';

/** What a repair kept. */
export interface DbRepairSummary {
  /** Where the old database file is now. Null when there was none. */
  movedTo: string | null;
  /** Date of the backup that filled in for damaged parts (epoch ms), or null when it was not needed. */
  backupAt: number | null;
  accounts: number;
  rules: number;
  scheduled: number;
  drafts: number;
  /** Unsent messages. They wait in the Outbox until the user sends them again. */
  outbox: number;
  /** Messages with a pin or a snooze. */
  marked: number;
  /** Files of unsent or scheduled messages whose entry was lost, and the folder they were moved to. */
  looseFiles: number;
  looseDir: string | null;
}

export interface EngineInitResult {
  repaired?: DbRepairSummary;
}

export interface EngineInit {
  /** Set after a database problem, when the user chose what to do. */
  recovery?: DbRecovery;
  dataDir: string;
  settings: AppSettings;
  appVersion: string;
  /** Is the PC online when the engine starts? Later changes come with system.networkChanged. */
  online?: boolean;
  /** Test/dev hook: override better-sqlite3 native binding path. */
  nativeBinding?: string;
}

/** What quitting now would leave behind. */
export interface QuitInfo {
  /** Scheduled messages that are due within 24 hours. */
  scheduled: number;
  /** Outbox messages whose account has no connection. */
  waiting: number;
  /** Outbox messages that can leave right away (undo delay, a retry) or are leaving now. */
  ready: number;
}

export interface SendNowResult {
  /** Still waiting in the Outbox. */
  unsent: number;
  /** Tried, and now failed or unclear: the user has to decide. */
  failed: number;
}

export interface PreparedAttachment {
  path: string;
  filename: string;
  size: number;
  contentType: string;
}

/** The files of one message, for the preview (DESIGN-SPEC 3.17). Pictures inside the text are not in it. */
export interface PreviewList {
  /** Null for a message from a .eml file. */
  messageId: number | null;
  accountId: string | null;
  /** The mail is in it now. */
  folderId: number | null;
  files: { id: number; filename: string | null; size: number }[];
}

export interface PreviewProgress {
  received: number;
  total: number | null;
}

/** Main asks the engine (not in the public contract). */
export interface MainToEngineMethods {
  'engine.init': { req: EngineInit; res: EngineInitResult };
  /** Is the engine alive? Answered as soon as its event loop runs. */
  'engine.ping': { req: void; res: void };
  'engine.settings': { req: AppSettings; res: void };
  'quit.info': { req: void; res: QuitInfo };
  /** Quitting: send what waits for its undo delay or a retry now, and wait `limitMs` at most. */
  'quit.sendNow': { req: { limitMs: number }; res: SendNowResult };
  /** The draft that this row of the Drafts folder is now, as `compose.prepare` would open it. null: not opened before. */
  'drafts.idOfRow': { req: { messageId: number }; res: string | null };
  /** Finish and close the database. The process is stopped after the answer (or after the limit). */
  'engine.shutdown': { req: { limitMs: number }; res: void };
  /** `hold`: a new word. The file is not deleted until `attachments.release` with the same word. */
  'attachments.prepare': { req: { attachmentId: number; hold?: string }; res: PreparedAttachment };
  'attachments.release': { req: { hold: string }; res: void };
  /**
   * All files of the message this one belongs to. `token`: of a .eml window. Rejects NOT_FOUND when it is gone.
   * `messageId`: of this message, whatever the number of the file says (a message that is stored again has new ones).
   */
  'preview.list': { req: { attachmentId: number; messageId?: number; token?: string }; res: PreviewList };
  /** Like `attachments.prepare`; main asks how far it is, and can end it (then it rejects with CANCELLED). */
  'preview.prepare': { req: { attachmentId: number; hold: string }; res: PreparedAttachment };
  'preview.progress': { req: { hold: string }; res: PreviewProgress | null };
  /** Ends the download, or lets go of the file when it is here already. */
  'preview.cancel': { req: { hold: string }; res: void };
  /** The raw message (RFC 822 bytes) and its subject, for "Save as .eml". Needs a connection. */
  'messages.sourceBytes': { req: { messageId: number }; res: { data: Uint8Array; subject: string } };
  /** Files picked in the native dialog: the engine copies them and returns opaque tokens. */
  'attachments.register': {
    req: { files: { path: string; filename: string; contentType: string }[] };
    res: DraftAttachment[];
  };
  /** Reconnect an account after its OAuth tokens were renewed. */
  'accounts.reconnect': { req: { accountId: string }; res: void };
  /** The user unsubscribed (main did the request): remember it. */
  'unsubscribe.record': {
    req: { messageId: number; method: 'one-click' | 'mailto' | 'page' };
    res: void;
  };
  /** The real addresses behind an unsubscribe message. Main only; the renderer never gets the URLs. */
  'unsubscribe.targets': {
    req: { messageId: number };
    res: {
      auth: 'verified' | 'unknown' | 'failed';
      oneClickUrl: string | null;
      pageUrl: string | null;
      mailto: { address: string; subject: string; body: string } | null;
    };
  };
  /** Send the unsubscribe email from the receiving account (normal send path, no undo delay). */
  'unsubscribe.sendMailto': {
    req: { messageId: number; address: string; subject: string; body: string };
    res: void;
  };
  /** A button on a notification was pressed (Mark as read / Archive / Delete). */
  'notifications.action': {
    req: { accountId: string; messageId: number; key: string; action: 'read' | 'archive' | 'delete' };
    res: { done: boolean; undoToken?: string };
  };
  /** A notification was clicked: does this id still belong to the message it was about? */
  'notifications.check': {
    req: { accountId: string; messageId: number; key: string };
    res: { same: boolean };
  };
  /** A .eml file read by main (3.14): the engine parses it and keeps the message under `token`. Rejects INVALID_INPUT with `details` = an EmlErrorCode. */
  'eml.open': {
    req: { token: string; data: Uint8Array; fileName: string; filePath: string; mtimeMs: number };
    res: { subject: string };
  };
  /** The window of this file closed: forget the message. */
  'eml.close': { req: { token: string }; res: void };
  /** One attachment of a file message (bytes), for "Save". */
  'eml.attachment': {
    req: { token: string; attachmentId: number };
    res: { filename: string; contentType: string; data: Uint8Array };
  };
  /** All non-inline attachments of a file message, for "Save all". */
  'eml.attachments': {
    req: { token: string };
    res: { filename: string; contentType: string; data: Uint8Array }[];
  };
  /** The PC woke up from sleep or was unlocked: check the scheduled messages again. */
  'scheduled.recheck': { req: { reason: 'resume' | 'unlock' }; res: void };
  /** The PC switched between battery and mains power. On battery the background download skips the backfill. */
  'system.powerChanged': { req: { onBattery: boolean }; res: void };
}
