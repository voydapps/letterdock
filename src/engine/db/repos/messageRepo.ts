import type {
  Address,
  AttachmentInfo,
  DraftSyncState,
  FolderId,
  ListMessagesReq,
  ListScope,
  MessageHeader,
  MessageId,
  PageCursor,
} from '../../../shared/ipc';
import { AppException } from '../../../shared/errors';
import type { ContactSource } from '../../contacts/contactService';
import { BROKEN_SNIPPET_LIKE, LEADING_URL_SQL, ftsText } from '../../messages/bodyUtils';
import { normalizeSubject } from '../../messages/threading';
import type { Statement } from 'better-sqlite3';
import type { Db } from '../connection';
import { Ids } from '../ids';
import { longTask } from '../../longTask';
import { excludedFromUnified } from './accountRepo';
import { ThreadRepo, type ThreadKey } from './threadRepo';

export interface FlagSet {
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
  deleted: boolean;
  keywords: string[];
}

export interface HeaderInput {
  accountId: string;
  folderId: FolderId;
  uid: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  subject: string;
  from: Address | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  dateMs: number;
  internalMs: number;
  size: number | null;
  flags: FlagSet;
  modseq: string | null;
  hasAttachments: boolean;
  /** The server's conversation id (Gmail X-GM-THRID), when it gave one. */
  gmThrid?: string | null;
  /** It has a List-Unsubscribe header. Missing: not looked at. */
  hasList?: boolean;
}

export interface LocalFlagRow extends FlagSet {
  id: MessageId;
  uid: number;
}

export interface MessageRow {
  id: number;
  account_id: string;
  folder_id: number;
  uid: number;
  message_id: string | null;
  in_reply_to: string | null;
  references_h: string | null;
  subject: string;
  from_name: string | null;
  from_addr: string | null;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  date_ms: number;
  internal_ms: number;
  size: number | null;
  snippet: string;
  flag_seen: number;
  flag_flagged: number;
  flag_answered: number;
  /** Local mark (DESIGN-SPEC 3.16): we forwarded it, or the server has `$Forwarded`. Sync never clears it. */
  flag_forwarded: number;
  flag_draft: number;
  flag_deleted: number;
  keywords_json: string;
  has_attachments: number;
  body_state: 'none' | 'cached';
  /** Tries to read the body that did not finish, and the app version of the last one (migration 021). */
  body_tries: number;
  body_tries_version: string | null;
  /** Drafts only: 'saving' | 'queued' | 'failed' while the server copy is not up to date; else null. */
  draft_sync: string | null;
  /** Conversation (DESIGN-SPEC 3.10). */
  thread_id: string | null;
  subject_norm: string | null;
  /** 1 once the rules looked at this message (DESIGN-SPEC 3.12). */
  rules_done?: number;
  /** DESIGN-SPEC 3.13: pin time, muted flag, hidden-until time, time it came back from snooze. */
  pinned_at: number | null;
  muted: number;
  snoozed_until: number | null;
  snooze_returned_at: number | null;
  /** 1 = came with a List-Unsubscribe header, null = not known. */
  has_list: number | null;
}

interface ContactRow {
  id: number;
  account_id: string;
  role: string | null;
  from_name: string | null;
  from_addr: string | null;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  date_ms: number;
  message_id: string | null;
}

function toContactSource(r: ContactRow): { id: number; source: ContactSource } {
  return {
    id: r.id,
    source: {
      accountId: r.account_id,
      role: r.role,
      fromName: r.from_name,
      fromAddr: r.from_addr,
      to: parseAddrs(r.to_json),
      cc: parseAddrs(r.cc_json),
      bcc: parseAddrs(r.bcc_json),
      replyTo: parseAddrs(r.reply_to_json),
      dateMs: r.date_ms,
      messageId: r.message_id,
    },
  };
}

function parseAddrs(json: string): Address[] {
  try {
    return JSON.parse(json) as Address[];
  } catch {
    return [];
  }
}

/** The server reports the `$Forwarded` keyword (any case). */
function hasForwardedKeyword(keywords: string[]): boolean {
  return keywords.some((k) => k.toLowerCase() === '$forwarded');
}

export function rowToHeader(r: MessageRow): MessageHeader {
  const draftExtra: Pick<MessageHeader, 'localOnly' | 'draftSync'> =
    r.flag_draft === 1
      ? {
          localOnly: r.draft_sync !== null,
          draftSync: (r.draft_sync as DraftSyncState | null) ?? 'saved',
        }
      : {};
  return {
    ...draftExtra,
    id: r.id,
    accountId: r.account_id,
    folderId: r.folder_id,
    uid: r.uid,
    messageIdHeader: r.message_id,
    subject: r.subject,
    from: r.from_addr ? { name: r.from_name ?? undefined, address: r.from_addr } : null,
    to: parseAddrs(r.to_json),
    cc: parseAddrs(r.cc_json),
    date: r.date_ms,
    snippet: r.snippet,
    seen: r.flag_seen === 1,
    flagged: r.flag_flagged === 1,
    answered: r.flag_answered === 1,
    draft: r.flag_draft === 1,
    hasAttachments: r.has_attachments === 1,
    size: r.size,
    bodyCached: r.body_state === 'cached',
    ...(r.thread_id ? { threadId: r.thread_id } : {}),
    // Tiny flags, only present when set (DESIGN-SPEC 3.13: a few integers per row, nothing else).
    ...(r.pinned_at ? { pinned: true } : {}),
    ...(r.muted === 1 ? { muted: true } : {}),
    ...(r.flag_forwarded === 1 ? { forwarded: true } : {}),
    ...(r.snooze_returned_at ? { snoozeReturnedAt: r.snooze_returned_at } : {}),
    ...(r.snoozed_until ? { snoozedUntil: r.snoozed_until } : {}),
  };
}

/** Normalized root id for later threading: first References id, else In-Reply-To, else own id. */
export function threadKey(h: {
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
}): string | null {
  const first = h.references?.match(/<[^>]+>/)?.[0];
  return (first ?? h.inReplyTo ?? h.messageId)?.toLowerCase() ?? null;
}

export interface BodyInput {
  text: string | null;
  html: string | null;
  snippet: string;
  attachments: {
    partId: string;
    filename: string | null;
    contentType: string;
    size: number;
    contentId: string | null;
    inline: boolean;
    cachedPath?: string | null;
  }[];
  ftsBodyText: string;
  /** The whole source, compressed (see messageService); stored next to the body. */
  rawZ?: Buffer | null;
  /** Only a simple text version is stored: the message could not be read completely. */
  incomplete?: boolean;
}

/** After this many unfinished tries no background job reads the message again. */
export const MAX_BODY_TRIES = 2;

/** Gmail accounts, as SQL on the alias `a` (the same test as ActionService.isGmail). */
export const GMAIL_SQL = "(a.provider = 'gmail' OR LOWER(a.imap_host) = 'imap.gmail.com')";

/** SQL on a message row: the user put a mark on it. */
export const MARKED_SQL = '(flag_flagged = 1 OR pinned_at IS NOT NULL OR snoozed_until IS NOT NULL)';

/** Gmail shows one message in several folders: only the row in the best one (Inbox, own folder, All Mail). */
const ONE_GMAIL_COPY = `(m.message_id IS NULL OR NOT EXISTS (SELECT 1 FROM account a WHERE a.id = m.account_id AND ${GMAIL_SQL})
  OR NOT EXISTS (
    SELECT 1 FROM message d JOIN folder df ON df.id = d.folder_id
     WHERE d.message_id = m.message_id AND d.account_id = m.account_id AND d.folder_id <> m.folder_id
       AND d.date_ms = m.date_ms AND d.size IS m.size
       AND d.flag_deleted = 0 AND d.snoozed_until IS NULL AND (df.role IS NULL OR df.role IN ('inbox','archive','all'))
       AND (CASE WHEN df.role = 'inbox' THEN 0 WHEN df.role IS NULL THEN 1 ELSE 2 END) * 1000000000 + df.id
         < (CASE WHEN f.role = 'inbox' THEN 0 WHEN f.role IS NULL THEN 1 ELSE 2 END) * 1000000000 + f.id))`;

export interface ScopeFilter {
  from: string;
  where: string;
  params: Record<string, unknown>;
}

/**
 * Translate a ListScope to SQL fragments (all queries alias message as m, folder as f).
 * `excluded`: accounts hidden from All inboxes (Account.inUnified false, see `excludedFromUnified`).
 * The three unified scopes leave their mail out; every other scope ignores it. With none excluded
 * the SQL text is the same as before, so the query plans do not change.
 */
export function scopeFilter(
  scope: ListScope,
  unreadOnly: boolean,
  excluded: readonly string[] = [],
): ScopeFilter {
  const base = 'FROM message m JOIN folder f ON f.id = m.folder_id';
  // Snoozed messages are hidden everywhere (DESIGN-SPEC 3.13.2).
  const conds = ['m.flag_deleted = 0', 'm.snoozed_until IS NULL'];
  const params: Record<string, unknown> = {};
  if (excluded.length > 0 && scope.kind.startsWith('unified')) {
    conds.push(`m.account_id NOT IN (${excluded.map((_, i) => `:ux${i}`).join(',')})`);
    excluded.forEach((id, i) => (params[`ux${i}`] = id));
  }
  switch (scope.kind) {
    case 'unifiedInbox':
      conds.push("f.role = 'inbox'");
      break;
    case 'unifiedUnread':
      conds.push("f.role = 'inbox'", 'm.flag_seen = 0');
      break;
    case 'unifiedFlagged':
      conds.push('m.flag_flagged = 1', "(f.role IS NULL OR f.role NOT IN ('trash','junk'))");
      break;
    case 'folder':
      conds.push('m.folder_id = :folderId');
      params.folderId = scope.folderId;
      break;
    case 'accountInbox':
      conds.push("f.role = 'inbox'", 'm.account_id = :accountId');
      params.accountId = scope.accountId;
      break;
    case 'sender':
      conds.push(
        'm.from_addr = :sender COLLATE NOCASE',
        'm.flag_draft = 0',
        `(f.role IS NULL OR f.role NOT IN ('junk','drafts','sent','flagged'${scope.includeTrash ? '' : ",'trash'"}))`,
        ONE_GMAIL_COPY,
      );
      params.sender = scope.address.trim();
      break;
  }
  if (unreadOnly) conds.push('m.flag_seen = 0');
  return { from: base, where: conds.join(' AND '), params };
}

export interface AttachmentRow {
  id: number;
  message_pk: number;
  /** Its place in the list that the parser makes. */
  part_id: string;
  filename: string | null;
  content_type: string | null;
  size: number | null;
  content_id: string | null;
  inline: number;
  cached_path: string | null;
}

/** kv key 'snippet_again:<message id>': the snippet of this message is to be read once more. */
const AGAIN = 'snippet_again';

export class MessageRepo {
  readonly ids: Ids;
  readonly attachmentIds: Ids;
  readonly threads: ThreadRepo;
  /** Set by the senders part. Both run inside the transaction that makes the change. */
  onStored?: (rows: { id: MessageId; h: HeaderInput }[]) => void;
  /** Messages that were unread here and are read on the server. */
  onSeenOnServer?: (rows: MessageRow[]) => void;
  /** Set by the engine. A new version may try once more to read mail that failed before. */
  appVersion = '';
  /**
   * Conversations that changed since the last `drainTouchedThreads` (rows added or deleted, threads
   * merged). The event hub turns these into `conversations:changed`.
   */
  private touched = new Map<string, Set<string>>();

  constructor(private readonly db: Db) {
    this.threads = new ThreadRepo(db);
    this.ids = new Ids(db, 'message', 1000);
    this.attachmentIds = new Ids(db, 'attachment', 1000);
  }

  /** Remember that these conversations changed. */
  touchThreads(keys: ThreadKey[]): void {
    for (const k of keys) {
      let set = this.touched.get(k.accountId);
      if (!set) this.touched.set(k.accountId, (set = new Set()));
      if (set.size < 2000) set.add(k.threadId);
    }
  }

  /** Conversations that changed, then forget them. */
  drainTouchedThreads(): Map<string, Set<string>> {
    const out = this.touched;
    this.touched = new Map();
    return out;
  }

  /** Conversation of each message id (rows that exist), grouped by account. */
  threadKeysOf(ids: MessageId[]): ThreadKey[] {
    const out: ThreadKey[] = [];
    const stmt = this.db.prepare('SELECT account_id, thread_id FROM message WHERE id = ?');
    for (const id of ids) {
      const r = stmt.get(id) as { account_id: string; thread_id: string | null } | undefined;
      if (r?.thread_id) out.push({ accountId: r.account_id, threadId: r.thread_id });
    }
    return out;
  }

  /** Called before rows are deleted: their conversations still change. */
  private captureThreads(ids: MessageId[]): void {
    if (ids.length === 0) return;
    this.touchThreads(this.threadKeysOf(ids));
  }

  // ---------- FTS (regular table; rowid == message.id) ----------
  private ftsReplace(
    id: number,
    f: { subject: string; from: string; to: string; snippet: string; body: string },
  ): void {
    this.db.prepare('DELETE FROM message_fts WHERE rowid = ?').run(id);
    this.db
      .prepare(
        'INSERT INTO message_fts(rowid, subject, from_text, to_text, snippet, body_text) VALUES (?,?,?,?,?,?)',
      )
      .run(id, f.subject, f.from, f.to, f.snippet, f.body);
  }

  private ftsDelete(ids: number[]): void {
    const stmt = this.db.prepare('DELETE FROM message_fts WHERE rowid = ?');
    for (const id of ids) stmt.run(id);
  }

  // ---------- headers ----------
  /** Insert or update headers by (folder, uid). Returns ids split into added/updated. */
  upsertHeaders(rows: HeaderInput[]): { added: MessageId[]; updated: MessageId[] } {
    const added: MessageId[] = [];
    const updated: MessageId[] = [];
    const find = this.db.prepare('SELECT id FROM message WHERE folder_id = ? AND uid = ?');
    const insert = this.db.prepare(
      `INSERT INTO message (id,account_id,folder_id,uid,message_id,in_reply_to,references_h,thread_key,subject,
         from_name,from_addr,to_json,cc_json,bcc_json,reply_to_json,date_ms,internal_ms,size,
         flag_seen,flag_flagged,flag_answered,flag_forwarded,flag_draft,flag_deleted,keywords_json,modseq,has_attachments,
         thread_id,subject_norm,has_list)
       VALUES (@id,@accountId,@folderId,@uid,@messageId,@inReplyTo,@references,@threadKey,@subject,
         @fromName,@fromAddr,@to,@cc,@bcc,@replyTo,@dateMs,@internalMs,@size,
         @seen,@flagged,@answered,@forwarded,@draft,@deleted,@keywords,@modseq,@hasAttachments,
         @threadId,@subjectNorm,@hasList)`,
    );
    const updateFlags = this.db.prepare(
      `UPDATE message SET flag_seen=?, flag_flagged=?, flag_answered=?, flag_forwarded=MAX(flag_forwarded, ?),
         flag_draft=?, flag_deleted=?, keywords_json=?, modseq=? WHERE id=?`,
    );
    const stored: { id: MessageId; h: HeaderInput }[] = [];
    const seen: MessageRow[] = [];
    const tx = this.db.transaction(() => {
      for (const h of rows) {
        const existing = find.get(h.folderId, h.uid) as { id: number } | undefined;
        if (existing) {
          if (h.flags.seen && this.onSeenOnServer) {
            const r = this.row(existing.id)!;
            if (r.flag_seen === 0) seen.push(r);
          }
          updateFlags.run(
            h.flags.seen ? 1 : 0,
            h.flags.flagged ? 1 : 0,
            h.flags.answered ? 1 : 0,
            hasForwardedKeyword(h.flags.keywords) ? 1 : 0,
            h.flags.draft ? 1 : 0,
            h.flags.deleted ? 1 : 0,
            JSON.stringify(h.flags.keywords),
            h.modseq,
            existing.id,
          );
          updated.push(existing.id);
          continue;
        }
        const thread = this.threads.resolve({
          accountId: h.accountId,
          messageId: h.messageId,
          inReplyTo: h.inReplyTo,
          references: h.references,
          subject: h.subject,
          fromAddr: h.from?.address ?? null,
          to: h.to,
          cc: h.cc,
          dateMs: h.dateMs,
          gmThrid: h.gmThrid ?? null,
        });
        this.touchThreads([
          { accountId: h.accountId, threadId: thread.threadId },
          ...thread.merged.map((t) => ({ accountId: h.accountId, threadId: t })),
        ]);
        const res = insert.run({
          id: this.ids.next(),
          threadId: thread.threadId,
          subjectNorm: thread.subjectNorm,
          accountId: h.accountId,
          folderId: h.folderId,
          uid: h.uid,
          messageId: h.messageId,
          inReplyTo: h.inReplyTo,
          references: h.references,
          threadKey: threadKey(h),
          subject: h.subject,
          fromName: h.from?.name ?? null,
          fromAddr: h.from?.address ?? null,
          to: JSON.stringify(h.to),
          cc: JSON.stringify(h.cc),
          bcc: JSON.stringify(h.bcc),
          replyTo: JSON.stringify(h.replyTo),
          dateMs: h.dateMs,
          internalMs: h.internalMs,
          size: h.size,
          seen: h.flags.seen ? 1 : 0,
          flagged: h.flags.flagged ? 1 : 0,
          answered: h.flags.answered ? 1 : 0,
          forwarded: hasForwardedKeyword(h.flags.keywords) ? 1 : 0,
          draft: h.flags.draft ? 1 : 0,
          deleted: h.flags.deleted ? 1 : 0,
          keywords: JSON.stringify(h.flags.keywords),
          modseq: h.modseq,
          hasAttachments: h.hasAttachments ? 1 : 0,
          hasList: h.hasList === undefined ? null : h.hasList ? 1 : 0,
        });
        const id = Number(res.lastInsertRowid);
        added.push(id);
        stored.push({ id, h });
        this.ftsReplace(id, {
          subject: h.subject,
          from: [h.from?.name, h.from?.address].filter(Boolean).join(' '),
          to: h.to.map((a) => `${a.name ?? ''} ${a.address}`).join(' '),
          snippet: '',
          body: '',
        });
      }
      if (stored.length > 0) this.onStored?.(stored);
      if (seen.length > 0) this.onSeenOnServer?.(seen);
    });
    tx();
    return { added, updated };
  }

  /** Store list snippets taken from a partial body fetch (does not mark the body as cached). */
  setSnippets(items: { id: MessageId; snippet: string }[]): void {
    const upd = this.db.prepare("UPDATE message SET snippet=? WHERE id=? AND body_state='none'");
    this.db.transaction(() => {
      for (const it of items) upd.run(it.snippet, it.id);
    })();
  }

  /**
   * Downloaded messages (id > afterId) whose list snippet may be wrong: all with HTML (their snippet may
   * come from text that the parser made), and the ones that look like code (see BROKEN_SNIPPET_LIKE).
   * For the SnippetRepair job, which loads the bodies one by one.
   */
  snippetRepairRows(afterId: number, limit: number): { id: number; folderId: number; snippet: string }[] {
    const cond = BROKEN_SNIPPET_LIKE.map(() => 'm.snippet LIKE ?').join(' OR ');
    return (
      this.db
        .prepare(
          `SELECT m.id AS id, m.folder_id AS folderId, m.snippet AS snippet
             FROM message m JOIN body b ON b.message_pk = m.id
            WHERE m.id > ? AND m.body_state = 'cached'
              AND (b.html IS NOT NULL OR (m.snippet <> '' AND ((${cond}) OR ${LEADING_URL_SQL})))
            ORDER BY m.id LIMIT ?`,
        )
        .all(afterId, ...BROKEN_SNIPPET_LIKE, limit) as {
        id: number;
        folderId: number;
        snippet: string;
      }[]
    );
  }

  /** Replace the stored list snippet (and its search index copy) of downloaded messages. */
  rewriteSnippets(items: { id: MessageId; snippet: string }[]): void {
    const upd = this.db.prepare("UPDATE message SET snippet=? WHERE id=? AND body_state='cached'");
    const fts = this.db.prepare('UPDATE message_fts SET snippet=? WHERE rowid=?');
    this.db.transaction(() => {
      for (const it of items) {
        upd.run(it.snippet, it.id);
        fts.run(it.snippet, it.id);
      }
    })();
  }

  // ---------- for the WordsRepair job ----------

  /** The next messages with a stored body. */
  idsWithBody(afterId: number, limit: number): MessageId[] {
    return this.db
      .prepare('SELECT message_pk FROM body WHERE message_pk > ? ORDER BY message_pk LIMIT ?')
      .pluck()
      .all(afterId, limit) as number[];
  }

  /** What the list and the search have of the text of a downloaded message (null: it is not downloaded). */
  indexedText(id: MessageId): { folderId: FolderId; snippet: string; ftsSnippet: string; words: string } | null {
    const r = this.db
      .prepare(
        `SELECT m.folder_id AS folderId, m.snippet AS snippet, f.snippet AS ftsSnippet, f.body_text AS words
           FROM message m JOIN message_fts f ON f.rowid = m.id WHERE m.id = ? AND m.body_state = 'cached'`,
      )
      .get(id) as { folderId: number; snippet: string; ftsSnippet: string; words: string } | undefined;
    return r ?? null;
  }

  /** Replaces only these two texts of a downloaded message. */
  rewriteIndexedText(id: MessageId, snippet: string, words: string): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE message SET snippet = ? WHERE id = ? AND body_state = 'cached' AND snippet <> ?").run(snippet, id, snippet);
      this.db.prepare('UPDATE message_fts SET snippet = ?, body_text = ? WHERE rowid = ?').run(snippet, words, id);
    })();
  }

  /**
   * The next `span` messages after `afterId`: the last id of them (null: there are no more) and the ones whose
   * list snippet has "&...;" in it. `canAsk`: without a body, and `snippetTodo` can give it to the backfill.
   */
  codedSnippetRows(
    afterId: number,
    span: number,
  ): { last: number | null; rows: { id: number; folderId: number; snippet: string; cached: boolean; canAsk: boolean }[] } {
    const { last } = this.db
      .prepare('SELECT max(id) AS last FROM (SELECT id FROM message WHERE id > ? ORDER BY id LIMIT ?)')
      .get(afterId, span) as { last: number | null };
    if (last === null) return { last, rows: [] };
    const rows = this.db
      .prepare(
        `SELECT id, folder_id AS folderId, snippet, body_state = 'cached' AS cached,
                uid > 0 AND NOT (body_tries >= ? AND body_tries_version IS ?) AS canAsk
           FROM message WHERE id > ? AND id <= ? AND snippet LIKE '%&%;%' ORDER BY id`,
      )
      .all(MAX_BODY_TRIES, this.appVersion, afterId, last) as {
      id: number;
      folderId: number;
      snippet: string;
      cached: number;
      canAsk: number;
    }[];
    return { last, rows: rows.map((r) => ({ ...r, cached: r.cached === 1, canAsk: r.canAsk === 1 })) };
  }

  /**
   * Replace the list snippet of a message without a body. An empty one is read by the backfill. `again`: the
   * backfill reads this one once more, and until then the list shows these words (see `snippetsToReadAgain`).
   */
  rewriteBareSnippet(id: MessageId, snippet: string, again = false): void {
    this.db.transaction(() => {
      const done = this.db
        .prepare("UPDATE message SET snippet = @s, snippet_checked = CASE WHEN @s = '' THEN 0 ELSE snippet_checked END WHERE id = @id AND body_state = 'none'")
        .run({ s: snippet, id });
      if (done.changes === 0) return;
      this.db.prepare("UPDATE message_fts SET snippet = ? WHERE rowid = ? AND snippet <> ''").run(snippet, id);
      if (again && snippet !== '') this.db.prepare(`INSERT OR REPLACE INTO kv (k, v) VALUES ('${AGAIN}:' || ?, '1')`).run(id);
    })();
  }

  /** Rows of a folder that have a few words as snippet and are to be read once more. */
  snippetsToReadAgain(folderId: FolderId, limit: number): { id: MessageId; uid: number }[] {
    return this.db
      .prepare(
        `SELECT m.id, m.uid FROM kv CROSS JOIN message m ON m.id = CAST(substr(kv.k, ${AGAIN.length + 2}) AS INTEGER)
         WHERE kv.k >= '${AGAIN}:' AND kv.k < '${AGAIN};' AND m.folder_id = ? AND m.uid > 0 AND m.body_state = 'none'
         ORDER BY m.date_ms DESC, m.id DESC LIMIT ?`,
      )
      .all(folderId, limit) as { id: number; uid: number }[];
  }

  /**
   * Forget the rows of `snippetsToReadAgain` that are gone, or have their body by now. For the backfill, not for
   * the start of the app: it looks into the message table (when there are such rows at all).
   */
  tidySnippetsToReadAgain(): void {
    if (this.db.prepare(`SELECT 1 FROM kv WHERE k >= '${AGAIN}:' AND k < '${AGAIN};' LIMIT 1`).get() === undefined) return;
    this.db
      .prepare(
        `DELETE FROM kv WHERE k >= '${AGAIN}:' AND k < '${AGAIN};' AND NOT EXISTS
           (SELECT 1 FROM message WHERE id = CAST(substr(kv.k, ${AGAIN.length + 2}) AS INTEGER) AND body_state = 'none')`,
      )
      .run();
  }

  /** Newest rows of a folder that still have no snippet, no cached body and were never tried. */
  snippetTodo(folderId: FolderId, limit: number): { id: MessageId; uid: number }[] {
    return this.db
      .prepare(
        `SELECT id, uid FROM message
         WHERE folder_id = ? AND snippet = '' AND snippet_checked = 0 AND body_state = 'none'
           AND NOT (body_tries >= ? AND body_tries_version IS ?)
         ORDER BY date_ms DESC, id DESC LIMIT ?`,
      )
      .all(folderId, MAX_BODY_TRIES, this.appVersion, limit) as { id: number; uid: number }[];
  }

  /** Remember that these rows were tried, so the backfill never asks for them again. */
  markSnippetChecked(ids: MessageId[]): void {
    const upd = this.db.prepare('UPDATE message SET snippet_checked=1 WHERE id=?');
    const once = this.db.prepare(`DELETE FROM kv WHERE k = '${AGAIN}:' || ?`);
    this.db.transaction(() => {
      for (const id of ids) {
        upd.run(id);
        once.run(id);
      }
    })();
  }

  /** Flags of local rows with uid >= fromUid (for diffing against the server). */
  flagRows(folderId: FolderId, fromUid = 0): LocalFlagRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, uid, flag_seen, flag_flagged, flag_answered, flag_draft, flag_deleted, keywords_json
         FROM message WHERE folder_id = ? AND uid >= ? ORDER BY uid`,
      )
      .all(folderId, fromUid) as {
      id: number;
      uid: number;
      flag_seen: number;
      flag_flagged: number;
      flag_answered: number;
      flag_draft: number;
      flag_deleted: number;
      keywords_json: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      uid: r.uid,
      seen: r.flag_seen === 1,
      flagged: r.flag_flagged === 1,
      answered: r.flag_answered === 1,
      draft: r.flag_draft === 1,
      deleted: r.flag_deleted === 1,
      keywords: JSON.parse(r.keywords_json) as string[],
    }));
  }

  /** Rows of a folder that stand for a mail on the server. */
  serverRows(folderId: FolderId): MessageRow[] {
    return this.db.prepare('SELECT * FROM message WHERE folder_id = ? AND uid > 0 ORDER BY uid').all(folderId) as MessageRow[];
  }

  /** These rows have no place on the server for now (the placeholder of rows that are being moved). */
  clearUids(ids: MessageId[]): void {
    const upd = this.db.prepare('UPDATE message SET uid = -id WHERE id = ?');
    for (const id of ids) upd.run(id);
  }

  /** Two rows turned out to be the same mail: pin and snooze of `from` go to `to`. */
  passMarks(from: MessageId, to: MessageId): void {
    const col = (c: string) => `${c} = COALESCE(${c}, (SELECT f.${c} FROM message f WHERE f.id = @from))`;
    this.db
      .prepare(`UPDATE message SET ${['pinned_at', 'snoozed_until', 'snooze_returned_at'].map(col).join(', ')} WHERE id = @to`)
      .run({ from, to });
  }

  /**
   * The mail of this row was found on the server under another UID. The row keeps its id, its marks and its
   * conversation; the rest comes from the server (a draft has a new text under the same Message-ID). Flags
   * are not touched: see applyFlags.
   */
  replaceHeader(id: MessageId, h: HeaderInput): void {
    const cur = this.row(id);
    if (!cur) return;
    const sameContent = cur.size === h.size && cur.date_ms === h.dateMs && cur.subject === h.subject;
    this.db
      .prepare(
        `UPDATE message SET uid=@uid, message_id=@messageId, in_reply_to=@inReplyTo, references_h=@references, thread_key=@threadKey,
           subject=@subject, subject_norm=@subjectNorm, from_name=@fromName, from_addr=@fromAddr, to_json=@to, cc_json=@cc,
           bcc_json=@bcc, reply_to_json=@replyTo, date_ms=@dateMs, internal_ms=@internalMs, size=@size, modseq=@modseq,
           has_attachments=@hasAttachments, draft_sync=NULL WHERE id=@id`,
      )
      .run({
        id,
        uid: h.uid,
        messageId: h.messageId,
        inReplyTo: h.inReplyTo,
        references: h.references,
        threadKey: threadKey(h),
        subject: h.subject,
        subjectNorm: normalizeSubject(h.subject),
        fromName: h.from?.name ?? null,
        fromAddr: h.from?.address ?? null,
        to: JSON.stringify(h.to),
        cc: JSON.stringify(h.cc),
        bcc: JSON.stringify(h.bcc),
        replyTo: JSON.stringify(h.replyTo),
        dateMs: h.dateMs,
        internalMs: h.internalMs,
        size: h.size,
        modseq: h.modseq,
        hasAttachments: h.hasAttachments ? 1 : 0,
      });
    if (!sameContent) {
      this.db.prepare("UPDATE message SET snippet = '', snippet_checked = 0, body_tries = 0 WHERE id = ?").run(id);
      this.evictBodies([id]); // also writes the search entry again
      this.db.prepare('DELETE FROM attachment WHERE message_pk = ?').run(id); // another text: its files can be others too
    }
    this.captureThreads([id]);
  }

  applyFlags(
    folderId: FolderId,
    changes: { uid: number; flags: FlagSet; modseq?: string | null }[],
  ): MessageId[] {
    const ids: MessageId[] = [];
    const stmt = this.db.prepare(
      `UPDATE message SET flag_seen=?, flag_flagged=?, flag_answered=?, flag_forwarded=MAX(flag_forwarded, ?),
         flag_draft=?, flag_deleted=?, keywords_json=?, modseq=COALESCE(?, modseq)
         WHERE folder_id=? AND uid=? RETURNING id`,
    );
    const unread = this.db.prepare('SELECT * FROM message WHERE folder_id = ? AND uid = ? AND flag_seen = 0');
    this.db.transaction(() => {
      if (this.onSeenOnServer) {
        const seen = changes
          .filter((c) => c.flags.seen)
          .map((c) => unread.get(folderId, c.uid) as MessageRow | undefined)
          .filter((r): r is MessageRow => r !== undefined);
        if (seen.length > 0) this.onSeenOnServer(seen);
      }
      for (const c of changes) {
        const r = stmt.get(
          c.flags.seen ? 1 : 0,
          c.flags.flagged ? 1 : 0,
          c.flags.answered ? 1 : 0,
          hasForwardedKeyword(c.flags.keywords) ? 1 : 0,
          c.flags.draft ? 1 : 0,
          c.flags.deleted ? 1 : 0,
          JSON.stringify(c.flags.keywords),
          c.modseq ?? null,
          folderId,
          c.uid,
        ) as { id: number } | undefined;
        if (r) ids.push(r.id);
      }
    })();
    return ids;
  }

  deleteByUids(folderId: FolderId, uids: number[]): MessageId[] {
    const ids: MessageId[] = [];
    const find = this.db.prepare('SELECT id FROM message WHERE folder_id = ? AND uid = ?');
    const del = this.db.prepare('DELETE FROM message WHERE id = ?');
    this.db.transaction(() => {
      for (const uid of uids) {
        const r = find.get(folderId, uid) as { id: number } | undefined;
        if (!r) continue;
        ids.push(r.id);
        this.captureThreads([r.id]);
        del.run(r.id);
      }
      this.ftsDelete(ids);
    })();
    return ids;
  }

  /** Gmail: has this message a mark (flag, pin, snooze) in any folder that shows it? */
  copyMarked(r: MessageRow): boolean {
    if (r.flag_flagged === 1 || r.pinned_at !== null || r.snoozed_until !== null) return true;
    if (r.message_id === null) return false;
    this.markedStmt ??= this.db
      .prepare(
        `SELECT 1 FROM message WHERE message_id = ? AND account_id = ? AND date_ms = ? AND size IS ? AND flag_deleted = 0
            AND ${MARKED_SQL} LIMIT 1`,
      )
      .pluck();
    return this.markedStmt.get(r.message_id, r.account_id, r.date_ms, r.size) !== undefined;
  }
  private markedStmt?: Statement;

  deleteById(id: MessageId): void {
    this.db.transaction(() => {
      this.captureThreads([id]);
      this.db.prepare('DELETE FROM message WHERE id = ?').run(id);
      this.ftsDelete([id]);
    })();
  }

  /**
   * Remove the mail of a folder from this PC. `keepOwn`: not what only this PC knows (pinned and snoozed mail,
   * unsaved drafts, mail that is on its way into the folder); see imap/rowCheck.ts for what becomes of it.
   */
  purgeFolder(folderId: FolderId, keepOwn = false): MessageId[] {
    const own = `uid <= 0 OR pinned_at IS NOT NULL OR snoozed_until IS NOT NULL OR snooze_returned_at IS NOT NULL
      OR id IN (SELECT local_message_pk FROM draft_state WHERE server_dirty = 1 AND local_message_pk IS NOT NULL)`;
    const which = `folder_id = ?${keepOwn ? ` AND NOT (${own})` : ''}`;
    const ids = this.db.prepare(`SELECT id FROM message WHERE ${which}`).pluck().all(folderId) as number[];
    longTask('empty folder', this.db.transaction(() => {
      this.captureThreads(ids);
      this.db.prepare(`DELETE FROM message WHERE ${which}`).run(folderId);
      this.ftsDelete(ids);
    }));
    return ids;
  }

  /** Delete these rows (and their search entries). Ids that do not exist are ignored. */
  deleteMany(ids: MessageId[]): void {
    if (ids.length === 0) return;
    const run = this.db.transaction(() => {
      const del = this.db.prepare('DELETE FROM message WHERE id = ?');
      this.captureThreads(ids);
      for (const id of ids) del.run(id);
      this.ftsDelete(ids);
    });
    if (ids.length > 1000) longTask('delete messages', run);
    else run();
  }

  /** FTS cleanup for messages cascaded away with an account/folder delete. */
  ftsDeleteMany(ids: number[]): void {
    this.db.transaction(() => this.ftsDelete(ids))();
  }

  idsForAccount(accountId: string): number[] {
    return (
      this.db.prepare('SELECT id FROM message WHERE account_id = ?').all(accountId) as {
        id: number;
      }[]
    ).map((r) => r.id);
  }

  idsForFolder(folderId: FolderId): number[] {
    return (
      this.db.prepare('SELECT id FROM message WHERE folder_id = ?').all(folderId) as {
        id: number;
      }[]
    ).map((r) => r.id);
  }

  // ---------- reads ----------
  private stmtRow?: Statement;
  private stmtRelocate?: Statement;
  private stmtIdAt?: Statement;

  row(id: MessageId): MessageRow | null {
    this.stmtRow ??= this.db.prepare('SELECT * FROM message WHERE id = ?');
    return (this.stmtRow.get(id) as MessageRow) ?? null;
  }

  headers(ids: MessageId[]): MessageHeader[] {
    if (ids.length === 0) return [];
    const out: MessageHeader[] = [];
    const stmt = this.db.prepare('SELECT * FROM message WHERE id = ?');
    for (const id of ids) {
      const r = stmt.get(id) as MessageRow | undefined;
      if (r) out.push(rowToHeader(r));
    }
    return out;
  }

  list(req: ListMessagesReq): {
    items: MessageHeader[];
    nextCursor: PageCursor | null;
    total: number | null;
    pinned?: MessageHeader[];
  } {
    const limit = Math.min(Math.max(req.limit || 50, 1), 200);
    const sort = req.sort ?? 'date';
    const asc = (req.direction ?? (sort === 'date' ? 'desc' : 'asc')) === 'asc';
    const f = scopeFilter(req.scope, !!req.unreadOnly, excludedFromUnified(this.db));
    const params: Record<string, unknown> = { ...f.params, limit: limit + 1 };
    let where = f.where;
    let order: string;
    // The key is the same SQL text for the WHERE of the next page and for the cursor, so the
    // comparison is like with like. Equal keys: newest first, whatever the direction.
    const keyExpr =
      sort === 'sender'
        ? "SUBSTR(LOWER(COALESCE(NULLIF(m.from_name, ''), m.from_addr, '')), 1, 200)"
        : "SUBSTR(COALESCE(m.subject_norm, LOWER(m.subject), ''), 1, 200)";
    if (sort === 'date') {
      order = asc ? 'm.date_ms ASC, m.id ASC' : 'm.date_ms DESC, m.id DESC';
      if (req.cursor) {
        where += asc
          ? ' AND (m.date_ms > :cDate OR (m.date_ms = :cDate AND m.id > :cId))'
          : ' AND (m.date_ms < :cDate OR (m.date_ms = :cDate AND m.id < :cId))';
      }
    } else {
      order = `${keyExpr} ${asc ? 'ASC' : 'DESC'}, m.date_ms DESC, m.id DESC`;
      if (req.cursor) {
        if (typeof req.cursor.key !== 'string') {
          throw new AppException(
            'INVALID_INPUT',
            'The page position does not match the sort order.',
          );
        }
        where += ` AND (${keyExpr} ${asc ? '>' : '<'} :cKey OR (${keyExpr} = :cKey AND (m.date_ms < :cDate OR (m.date_ms = :cDate AND m.id < :cId))))`;
        params.cKey = req.cursor.key;
      }
    }
    if (req.cursor) {
      params.cDate = req.cursor.date;
      params.cId = req.cursor.id;
    }
    // Pinned messages and messages that came back from snooze are served by their own small indexed
    // queries (page 1) and left out of the paged query, so ORDER BY keeps using the date index.
    // While nobody has pinned or snoozed anything, the main query is exactly as before.
    const topSets = this.topSets(req, sort, asc, f, order, keyExpr);
    where += topSets.extraWhere;
    const rows = this.db
      .prepare(
        `SELECT m.*, ${keyExpr} AS sort_key ${f.from} WHERE ${where} ORDER BY ${order} LIMIT :limit`,
      )
      .all(params) as (MessageRow & { sort_key: string })[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    let total: number | null = null;
    if (!req.cursor) {
      total = this.countFromFolders(req) ?? (
        this.db.prepare(`SELECT COUNT(*) AS n ${f.from} WHERE ${f.where}`).get(f.params) as { n: number }
      ).n;
    }
    return {
      items: [...topSets.returned.map(rowToHeader), ...page.map(rowToHeader)],
      nextCursor:
        hasMore && last
          ? {
              date: last.date_ms,
              id: last.id,
              ...(sort !== 'date' ? { key: last.sort_key ?? '' } : {}),
            }
          : null,
      total,
      ...(topSets.pinned.length > 0 ? { pinned: topSets.pinned.map(rowToHeader) } : {}),
    };
  }

  /**
   * The folders keep their message counts up to date (total without deleted and snoozed mail, and
   * unread), so the size of a folder or Inbox view is a sum over a few rows instead of a scan of
   * every message. Other views are counted from the messages.
   */
  private countFromFolders(req: ListMessagesReq): number | null {
    const col = req.unreadOnly || req.scope.kind === 'unifiedUnread' ? 'unread_count' : 'total_count';
    const s = req.scope;
    const row =
      s.kind === 'folder'
        ? this.db.prepare(`SELECT ${col} AS n FROM folder WHERE id = ?`).get(s.folderId)
        : s.kind === 'accountInbox'
          ? this.db
              .prepare(`SELECT COALESCE(SUM(${col}),0) AS n FROM folder WHERE role = 'inbox' AND account_id = ?`)
              .get(s.accountId)
          : s.kind === 'unifiedInbox' || s.kind === 'unifiedUnread'
            ? this.unifiedCount(col)
            : undefined;
    return row ? (row as { n: number }).n : null;
  }

  /** Sum of a folder count over the Inboxes of the accounts that are in All inboxes. */
  private unifiedCount(col: 'unread_count' | 'total_count'): { n: number } {
    const ex = excludedFromUnified(this.db);
    if (ex.length === 0) {
      return this.db.prepare(`SELECT COALESCE(SUM(${col}),0) AS n FROM folder WHERE role = 'inbox'`).get() as { n: number };
    }
    return this.db
      .prepare(
        `SELECT COALESCE(SUM(${col}),0) AS n FROM folder WHERE role = 'inbox'
          AND account_id NOT IN (${ex.map(() => '?').join(',')})`,
      )
      .get(...ex) as { n: number };
  }

  private stmtAnyPinned?: Statement;
  private stmtAnyReturned?: Statement;

  /**
   * DESIGN-SPEC 3.13.6 / 3.13.2. Folder and Inbox views (no unread filter) show pinned messages
   * first (any sort). In date order newest first, every view puts mail that came back from snooze
   * before the rest (after the pinned ones), newest return first, so the list shows it as one group
   * at the top and the date groups below it each appear once. Both sets are tiny (pins max 10 per
   * folder; returned ones are cleared when read). Returns the extra WHERE for the paged query and
   * the rows for page 1.
   */
  private topSets(
    req: ListMessagesReq,
    sort: string,
    asc: boolean,
    f: ScopeFilter,
    order: string,
    keyExpr: string,
  ): { extraWhere: string; pinned: MessageRow[]; returned: MessageRow[] } {
    let extraWhere = '';
    let pinned: MessageRow[] = [];
    let returned: MessageRow[] = [];
    const k = req.scope.kind;
    const pinsApply = !req.unreadOnly && (k === 'folder' || k === 'accountInbox' || k === 'unifiedInbox');
    if (pinsApply) {
      this.stmtAnyPinned ??= this.db.prepare('SELECT 1 FROM message WHERE pinned_at IS NOT NULL LIMIT 1');
      if (this.stmtAnyPinned.get() !== undefined) {
        extraWhere += ' AND m.pinned_at IS NULL';
        if (!req.cursor) {
          pinned = this.db
            .prepare(
              `SELECT m.*, ${keyExpr} AS sort_key ${f.from} WHERE ${f.where} AND m.pinned_at IS NOT NULL
               ORDER BY ${order} LIMIT 200`,
            )
            .all(f.params) as MessageRow[];
        }
      }
    }
    if (sort === 'date' && !asc) {
      this.stmtAnyReturned ??= this.db.prepare(
        'SELECT 1 FROM message WHERE snooze_returned_at IS NOT NULL LIMIT 1',
      );
      if (this.stmtAnyReturned.get() !== undefined) {
        // A pinned message stays in the Pinned group, so only the views that have that group leave it out here.
        const notPinned = pinsApply ? ' AND m.pinned_at IS NULL' : '';
        const rows = this.db
          .prepare(
            `SELECT m.* ${f.from} WHERE ${f.where} AND m.snooze_returned_at IS NOT NULL${notPinned}
             ORDER BY m.snooze_returned_at DESC, m.id DESC LIMIT 100`,
          )
          .all(f.params) as MessageRow[];
        if (rows.length > 0) {
          // Exactly the rows listed on page 1 stay out of the paged query (a view with more than
          // 100 returned messages shows the rest in their date place).
          extraWhere += ` AND m.id NOT IN (${rows.map((r) => r.id).join(',')})`;
          if (!req.cursor) returned = rows;
        }
      }
    }
    return { extraWhere, pinned, returned };
  }

  /** Rows in the shape the contacts index reads (id order, ids above `afterId`). */
  contactSources(afterId: number, limit: number): { id: number; source: ContactSource }[] {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.account_id, f.role, m.from_name, m.from_addr, m.to_json, m.cc_json, m.bcc_json,
                m.reply_to_json, m.date_ms, m.message_id
           FROM message m JOIN folder f ON f.id = m.folder_id
          WHERE m.id > ? AND m.flag_deleted = 0 AND m.uid > 0
          ORDER BY m.id LIMIT ?`,
      )
      .all(afterId, limit) as ContactRow[];
    return rows.map(toContactSource);
  }

  /** Same for specific ids (rows just added by a sync). */
  contactSourcesByIds(ids: MessageId[]): ContactSource[] {
    const out: ContactSource[] = [];
    const stmt = this.db.prepare(
      `SELECT m.id, m.account_id, f.role, m.from_name, m.from_addr, m.to_json, m.cc_json, m.bcc_json,
              m.reply_to_json, m.date_ms, m.message_id
         FROM message m JOIN folder f ON f.id = m.folder_id
        WHERE m.id = ? AND m.flag_deleted = 0`,
    );
    for (const id of ids) {
      const r = stmt.get(id) as ContactRow | undefined;
      if (r) out.push(toContactSource(r).source);
    }
    return out;
  }

  // ---------- local drafts (rows that exist before the server has the draft) ----------
  /**
   * Create or update the row that shows a draft in the Drafts folder. A new row gets a placeholder
   * UID (minus its own id, like a row that is being moved) until the server copy is known.
   */
  upsertLocalDraft(
    id: MessageId | null,
    d: {
      accountId: string;
      folderId: FolderId;
      messageId: string;
      inReplyTo: string | null;
      references: string | null;
      subject: string;
      from: Address | null;
      to: Address[];
      cc: Address[];
      bcc: Address[];
      dateMs: number;
      hasAttachments: boolean;
      snippet: string;
      html: string;
      sync: DraftSyncState | null;
    },
    now: number,
  ): { id: MessageId; created: boolean } {
    const cols = {
      subject: d.subject,
      subjectNorm: normalizeSubject(d.subject),
      fromName: d.from?.name ?? null,
      fromAddr: d.from?.address ?? null,
      to: JSON.stringify(d.to),
      cc: JSON.stringify(d.cc),
      bcc: JSON.stringify(d.bcc),
      dateMs: d.dateMs,
      hasAttachments: d.hasAttachments ? 1 : 0,
      snippet: d.snippet,
      sync: d.sync === 'saved' ? null : d.sync,
      inReplyTo: d.inReplyTo,
      references: d.references,
    };
    let out!: { id: MessageId; created: boolean };
    this.db.transaction(() => {
      let rowId = id !== null && this.row(id) ? id : null;
      let created = false;
      if (rowId === null) {
        const thread = this.threads.resolve({
          accountId: d.accountId,
          messageId: d.messageId,
          inReplyTo: d.inReplyTo,
          references: d.references,
          subject: d.subject,
          fromAddr: d.from?.address ?? null,
          to: d.to,
          cc: d.cc,
          dateMs: d.dateMs,
        });
        this.touchThreads([
          { accountId: d.accountId, threadId: thread.threadId },
          ...thread.merged.map((t) => ({ accountId: d.accountId, threadId: t })),
        ]);
        const res = this.db
          .prepare(
            `INSERT INTO message (id,account_id,folder_id,uid,message_id,in_reply_to,references_h,thread_key,subject,
               from_name,from_addr,to_json,cc_json,bcc_json,date_ms,internal_ms,snippet,
               flag_seen,flag_draft,has_attachments,draft_sync,thread_id,subject_norm)
             VALUES (@id,@accountId,@folderId,-@id,@messageId,@inReplyTo,@references,@threadKey,@subject,
               @fromName,@fromAddr,@to,@cc,@bcc,@dateMs,@dateMs,@snippet,1,1,@hasAttachments,@sync,
               @threadId,@subjectNorm)`,
          )
          .run({
            ...cols,
            id: this.ids.next(),
            threadId: thread.threadId,
            subjectNorm: thread.subjectNorm,
            accountId: d.accountId,
            folderId: d.folderId,
            messageId: d.messageId,
            threadKey: threadKey({
              messageId: d.messageId,
              inReplyTo: d.inReplyTo,
              references: d.references,
            }),
          });
        rowId = Number(res.lastInsertRowid);
        created = true;
      } else {
        this.db
          .prepare(
            `UPDATE message SET subject=@subject, subject_norm=@subjectNorm, from_name=@fromName, from_addr=@fromAddr, to_json=@to,
               cc_json=@cc, bcc_json=@bcc, date_ms=@dateMs, internal_ms=@dateMs, snippet=@snippet,
               has_attachments=@hasAttachments, draft_sync=@sync, flag_draft=1, flag_seen=1,
               in_reply_to=@inReplyTo, references_h=@references
             WHERE id=@id`,
          )
          .run({ ...cols, id: rowId });
      }
      // The text is kept here, so the draft opens at once without asking the server.
      this.saveBody(
        rowId,
        {
          text: null,
          html: d.html,
          snippet: d.snippet,
          attachments: [],
          ftsBodyText: ftsText(null, d.html),
        },
        now,
      );
      this.db
        .prepare('UPDATE message SET has_attachments=? WHERE id=?')
        .run(cols.hasAttachments, rowId);
      out = { id: rowId, created };
    })();
    return out;
  }

  /** Change the upload state of draft rows (null or 'saved' = the server has the latest text). */
  setDraftSync(ids: MessageId[], state: DraftSyncState | null): void {
    const upd = this.db.prepare('UPDATE message SET draft_sync = ? WHERE id = ?');
    this.db.transaction(() => {
      for (const id of ids) upd.run(state === 'saved' ? null : state, id);
    })();
  }

  /** Real (server) rows of a folder with this Message-ID. */
  serverRowsByMessageId(
    folderId: FolderId,
    messageIdHeader: string,
  ): { id: MessageId; uid: number }[] {
    return this.db
      .prepare('SELECT id, uid FROM message WHERE folder_id = ? AND message_id = ? AND uid > 0')
      .all(folderId, messageIdHeader) as { id: number; uid: number }[];
  }

  /** Move a row to another folder/uid, keeping its id (and cached body, search entry). */
  relocate(id: MessageId, folderId: FolderId, uid: number): void {
    // A pin belongs to the folder it was made in; a snooze to the view it hid the message from
    // (DESIGN-SPEC 3.13): both end when the message goes to another folder.
    this.stmtRelocate ??= this.db.prepare(
      `UPDATE message SET
         pinned_at = CASE WHEN folder_id = @f THEN pinned_at END,
         snoozed_until = CASE WHEN folder_id = @f THEN snoozed_until END,
         folder_id = @f, uid = @u WHERE id = @id`,
    );
    this.stmtRelocate.run({ f: folderId, u: uid, id });
  }

  idAt(folderId: FolderId, uid: number): MessageId | null {
    this.stmtIdAt ??= this.db.prepare('SELECT id FROM message WHERE folder_id = ? AND uid = ?');
    const r = this.stmtIdAt.get(folderId, uid) as { id: number } | undefined;
    return r?.id ?? null;
  }

  /** A draft goes on under another Message-ID. */
  replaceMessageId(id: MessageId, messageIdHeader: string): void {
    this.db.prepare('UPDATE message SET message_id = ? WHERE id = ?').run(messageIdHeader, id);
  }

  /** Give a row that has no Message-ID one. */
  setMessageId(id: MessageId, messageIdHeader: string): void {
    this.db.prepare('UPDATE message SET message_id = ? WHERE id = ? AND message_id IS NULL').run(messageIdHeader, id);
  }

  /** Rows of a folder with this RFC Message-ID header (used when a move gave no new UID). */
  idsByMessageId(folderId: FolderId, messageIdHeader: string): MessageId[] {
    return (
      this.db
        .prepare('SELECT id FROM message WHERE folder_id = ? AND message_id = ? AND uid > 0')
        .all(folderId, messageIdHeader) as { id: number }[]
    ).map((r) => r.id);
  }

  /** Rows of a folder without a Message-ID that have this date (to find a moved message again). */
  idsWithoutMessageId(folderId: FolderId, dateMs: number): MessageId[] {
    return (
      this.db
        .prepare('SELECT id FROM message WHERE folder_id = ? AND date_ms = ? AND message_id IS NULL AND uid > 0')
        .all(folderId, dateMs) as { id: number }[]
    ).map((r) => r.id);
  }

  /** Bring back the pin and the snooze of a message (undo of a move). */
  setMarks(id: MessageId, pinnedAt: number | null, snoozedUntil: number | null): void {
    this.db.prepare('UPDATE message SET pinned_at = ?, snoozed_until = ? WHERE id = ?').run(pinnedAt, snoozedUntil, id);
  }

  /** Ids of unread messages behind a scope (or a whole account). */
  unreadIds(scope: ListScope | { kind: 'account'; accountId: string }): MessageId[] {
    if (scope.kind === 'account') {
      return (
        this.db
          .prepare(
            'SELECT id FROM message WHERE account_id = ? AND flag_seen = 0 AND flag_deleted = 0 AND uid > 0',
          )
          .all(scope.accountId) as { id: number }[]
      ).map((r) => r.id);
    }
    const f = scopeFilter(scope, true, excludedFromUnified(this.db));
    return (
      this.db.prepare(`SELECT m.id ${f.from} WHERE ${f.where} AND m.uid > 0`).all(f.params) as {
        id: number;
      }[]
    ).map((r) => r.id);
  }

  setFlagColumn(
    ids: MessageId[],
    column: 'flag_seen' | 'flag_flagged' | 'flag_answered' | 'flag_forwarded' | 'flag_deleted',
    value: boolean,
  ): MessageId[] {
    const changed: MessageId[] = [];
    // Reading a message ends its "came back from snooze" chip (DESIGN-SPEC 3.13.2).
    const extra = column === 'flag_seen' && value ? ', snooze_returned_at = NULL' : '';
    const stmt = this.db.prepare(
      `UPDATE message SET ${column} = ?${extra} WHERE id = ? AND ${column} != ? RETURNING id`,
    );
    this.db.transaction(() => {
      for (const id of ids) {
        const r = stmt.get(value ? 1 : 0, id, value ? 1 : 0) as { id: number } | undefined;
        if (r) changed.push(r.id);
      }
    })();
    return changed;
  }

  // ---------- per-sender image allow list ----------
  senderImagesAllowed(address: string | null): boolean {
    if (!address) return false;
    return (
      this.db.prepare('SELECT 1 FROM image_allow WHERE address = ?').get(address.toLowerCase()) !==
      undefined
    );
  }

  setSenderImagesAllowed(address: string, allow: boolean): void {
    const a = address.trim().toLowerCase();
    if (allow) this.db.prepare('INSERT OR IGNORE INTO image_allow (address) VALUES (?)').run(a);
    else this.db.prepare('DELETE FROM image_allow WHERE address = ?').run(a);
  }

  listAllowedSenders(): string[] {
    return (
      this.db.prepare('SELECT address FROM image_allow ORDER BY address').all() as {
        address: string;
      }[]
    ).map((r) => r.address);
  }

  // ---------- body & attachments ----------
  /**
   * Store a downloaded body. `opts.prefetched`: the background download saved it, the user has not
   * opened it, so `opened_at` stays NULL (the cache cleanup then orders it by the message date).
   * Returns the bytes the cache now holds for this body (text + html + stored source).
   */
  saveBody(id: MessageId, body: BodyInput, now: number, opts: { prefetched?: boolean } = {}): number {
    const row = this.row(id);
    if (!row) return 0;
    const bytes = (body.text?.length ?? 0) + (body.html?.length ?? 0) + (body.rawZ?.length ?? 0);
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO body (message_pk, text_plain, html, fetched_at, opened_at, size_bytes, raw_z, raw_bytes, incomplete)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(message_pk) DO UPDATE SET text_plain=excluded.text_plain, html=excluded.html,
             fetched_at=excluded.fetched_at, size_bytes=excluded.size_bytes,
             raw_z=excluded.raw_z, raw_bytes=excluded.raw_bytes, incomplete=excluded.incomplete,
             opened_at=COALESCE(excluded.opened_at, body.opened_at)`,
        )
        .run(
          id,
          body.text,
          body.html,
          now,
          opts.prefetched ? null : now,
          (body.text?.length ?? 0) + (body.html?.length ?? 0),
          body.rawZ ?? null,
          body.rawZ?.length ?? 0,
          body.incomplete ? 1 : 0,
        );
      if (!body.incomplete) this.setBodyTries(id, 0);
      // (Not even its parts could be read this time: what is known of them stays.)
      if (!body.incomplete || body.attachments.length > 0) this.saveAttachments(id, body.attachments);
      this.db
        .prepare("UPDATE message SET body_state='cached', snippet=?, has_attachments=? WHERE id=?")
        .run(body.snippet, body.attachments.some((a) => !a.inline) ? 1 : row.has_attachments, id);
      this.ftsReplace(id, {
        subject: row.subject,
        from: [row.from_name, row.from_addr].filter(Boolean).join(' '),
        to: parseAddrs(row.to_json)
          .map((a) => `${a.name ?? ''} ${a.address}`)
          .join(' '),
        snippet: body.snippet,
        body: body.ftsBodyText,
      });
    })();
    return bytes;
  }

  /**
   * The mail was stored again: the same part keeps its number, so that a window that is open still works. Another part gets
   * a new one, and the number of a part that is gone is never given again (see ids.ts).
   */
  private saveAttachments(id: MessageId, parts: BodyInput['attachments']): void {
    const old = new Map(this.attachmentRows(id).map((r) => [r.part_id, r]));
    const keep = this.db.prepare('UPDATE attachment SET content_id = ?, inline = ?, cached_path = ? WHERE id = ?');
    const add = this.db.prepare(
      `INSERT INTO attachment (id, message_pk, part_id, filename, content_type, size, content_id, inline, cached_path)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (const a of parts) {
      const was = old.get(a.partId);
      const inline = a.inline ? 1 : 0;
      if (was && was.filename === a.filename && was.size === a.size && was.content_type === a.contentType) {
        keep.run(a.contentId, inline, a.cachedPath ?? null, was.id);
        old.delete(a.partId);
      } else {
        add.run(this.attachmentIds.next(), id, a.partId, a.filename, a.contentType, a.size, a.contentId, inline, a.cachedPath ?? null);
      }
    }
    for (const gone of old.values()) this.db.prepare('DELETE FROM attachment WHERE id = ?').run(gone.id);
  }

  // ---------- mail that cannot be read (migration 021) ----------

  /** True when reading this message failed (or never finished) too often with this app version. */
  isBodyBlocked(row: Pick<MessageRow, 'body_tries' | 'body_tries_version'>): boolean {
    return row.body_tries >= MAX_BODY_TRIES && row.body_tries_version === this.appVersion;
  }

  setBodyTries(id: MessageId, tries: number): void {
    this.db
      .prepare('UPDATE message SET body_tries = ?, body_tries_version = ? WHERE id = ? AND (body_tries <> ? OR ? > 0)')
      .run(tries, tries > 0 ? this.appVersion : null, id, tries, tries);
  }

  /** Total size of downloaded bodies plus attachment files kept on disk (bytes). */
  bodyCacheBytes(): number {
    const b = this.db
      .prepare('SELECT COALESCE(SUM(size_bytes + raw_bytes),0) AS n FROM body')
      .get() as { n: number };
    const a = this.db
      .prepare('SELECT COALESCE(SUM(size),0) AS n FROM attachment WHERE cached_path IS NOT NULL')
      .get() as { n: number };
    return b.n + a.n;
  }

  /** Cached bodies, least recently opened first, with the bytes each one keeps (body + files). */
  cachedBodiesOldestFirst(limit: number): { id: MessageId; accountId: string; bytes: number }[] {
    const rows = this.db
      .prepare(
        `SELECT b.message_pk AS id, m.account_id AS accountId,
                b.size_bytes + b.raw_bytes + COALESCE((SELECT SUM(a.size) FROM attachment a
                                         WHERE a.message_pk = b.message_pk AND a.cached_path IS NOT NULL), 0) AS bytes
         FROM body b JOIN message m ON m.id = b.message_pk
         ORDER BY COALESCE(b.opened_at, m.date_ms) ASC, b.message_pk ASC LIMIT ?`,
      )
      .all(limit) as { id: number; accountId: string; bytes: number }[];
    return rows;
  }

  /** Mark a cached body as just opened (the cache removes the least recently opened first). */
  touchBody(id: MessageId, now: number): void {
    this.db.prepare('UPDATE body SET opened_at = ? WHERE message_pk = ?').run(now, id);
  }

  // ---------- background download (prefetch) ----------

  /**
   * Ids of Inbox mail of one account whose body is not downloaded, newest first (unread first within
   * a day); when the Inbox is done, the same for Sent. The backfill queue: ids only, one batch at a time, so a 50k mailbox costs nothing in
   * memory. Mail with an unknown size is left out (the size rule needs it). Rows with uid <= 0 are
   * waiting for a move on this PC.
   */
  prefetchNextIds(
    accountId: string,
    cutoffMs: number,
    maxBytes: number,
    limit: number,
    excludeKeys: string[],
  ): { id: MessageId; key: string }[] {
    const inbox = this.prefetchIdsOf('inbox', accountId, cutoffMs, maxBytes, limit, excludeKeys);
    return inbox.length > 0 ? inbox : this.prefetchIdsOf('sent', accountId, cutoffMs, maxBytes, limit, excludeKeys);
  }

  private prefetchIdsOf(
    role: 'inbox' | 'sent',
    accountId: string,
    cutoffMs: number,
    maxBytes: number,
    limit: number,
    excludeKeys: string[],
  ): { id: MessageId; key: string }[] {
    return (
      this.db
        .prepare(
          `SELECT m.id, (m.id || ':' || m.uid || ':' || COALESCE((SELECT uidvalidity FROM folder WHERE id = m.folder_id), 0)) AS key FROM message m
           WHERE m.folder_id IN (SELECT id FROM folder WHERE account_id = @acc AND role = @role)
             AND m.body_state = 'none' AND m.uid > 0 AND m.flag_deleted = 0 AND m.flag_draft = 0
             AND m.size IS NOT NULL AND m.size <= @max AND m.date_ms >= @cutoff
             AND NOT (m.body_tries >= @tries AND m.body_tries_version IS @version)
             AND (m.id || ':' || m.uid || ':' || COALESCE((SELECT uidvalidity FROM folder WHERE id = m.folder_id), 0)) NOT IN (SELECT value FROM json_each(@skip))
           ORDER BY (m.date_ms / 86400000) DESC, m.flag_seen ASC, m.date_ms DESC, m.id DESC
           LIMIT @limit`,
        )
        .all({
          acc: accountId,
          role,
          max: maxBytes,
          cutoff: cutoffMs,
          skip: JSON.stringify(excludeKeys),
          limit,
          tries: MAX_BODY_TRIES,
          version: this.appVersion,
        }) as { id: number; key: string }[]
    );
  }

  /** How many messages `prefetchNextIds` would find in total (for the progress text). */
  prefetchCount(accountId: string, cutoffMs: number, maxBytes: number, excludeKeys: string[]): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM message m
           WHERE m.folder_id IN (SELECT id FROM folder WHERE account_id = @acc AND role IN ('inbox', 'sent'))
             AND m.body_state = 'none' AND m.uid > 0 AND m.flag_deleted = 0 AND m.flag_draft = 0
             AND m.size IS NOT NULL AND m.size <= @max AND m.date_ms >= @cutoff
             AND NOT (m.body_tries >= @tries AND m.body_tries_version IS @version)
             AND (m.id || ':' || m.uid || ':' || COALESCE((SELECT uidvalidity FROM folder WHERE id = m.folder_id), 0)) NOT IN (SELECT value FROM json_each(@skip))`,
        )
        .get({
          acc: accountId,
          max: maxBytes,
          cutoff: cutoffMs,
          skip: JSON.stringify(excludeKeys),
          tries: MAX_BODY_TRIES,
          version: this.appVersion,
        }) as {
        n: number;
      }
    ).n;
  }

  /** A key (id, uid, folder UIDVALIDITY: changes when the folder is rebuilt) when this message is still a candidate (Inbox or Sent of the account, no body yet, small, not being moved), else null. */
  prefetchEligible(accountId: string, id: MessageId, maxBytes: number): string | null {
    const r = this.db
        .prepare(
          `SELECT (m.id || ':' || m.uid || ':' || COALESCE((SELECT uidvalidity FROM folder WHERE id = m.folder_id), 0)) AS key FROM message m JOIN folder f ON f.id = m.folder_id
           WHERE m.id = ? AND m.account_id = ? AND f.role IN ('inbox', 'sent') AND m.body_state = 'none'
             AND m.uid > 0 AND m.flag_deleted = 0 AND m.flag_draft = 0
             AND m.size IS NOT NULL AND m.size <= ?
             AND NOT (m.body_tries >= ? AND m.body_tries_version IS ?)`,
        )
        .get(id, accountId, maxBytes, MAX_BODY_TRIES, this.appVersion) as { key: string } | undefined;
    return r ? r.key : null;
  }

  /**
   * Forget the downloaded body and files of these messages. The header, the snippet and the header search entry stay;
   * opening the message downloads it again. The list of its attachments stays too: a window can still show it.
   */
  evictBodies(ids: MessageId[]): void {
    this.db.transaction(() => {
      for (const id of ids) {
        const row = this.row(id);
        this.db.prepare('DELETE FROM body WHERE message_pk = ?').run(id);
        this.db.prepare('UPDATE attachment SET cached_path = NULL WHERE message_pk = ? AND cached_path IS NOT NULL').run(id);
        if (!row) continue;
        this.db.prepare("UPDATE message SET body_state='none' WHERE id = ?").run(id);
        this.ftsReplace(id, {
          subject: row.subject,
          from: [row.from_name, row.from_addr].filter(Boolean).join(' '),
          to: parseAddrs(row.to_json)
            .map((a) => `${a.name ?? ''} ${a.address}`)
            .join(' '),
          snippet: row.snippet,
          body: '',
        });
      }
    })();
  }

  /**
   * Remove this account's local rows received before `cutoffMs` (INTERNALDATE, the same clock the
   * first sync uses). PC only: nothing is sent to the server. Skips messages that are being moved
   * (placeholder UID) and ones with a waiting change. Returns folder id -> removed ids.
   */
  pruneOlderThan(
    accountId: string,
    cutoffMs: number,
    keep: Set<MessageId>,
  ): Map<FolderId, MessageId[]> {
    const rows = this.db
      .prepare(
        'SELECT id, folder_id AS folderId FROM message WHERE account_id = ? AND internal_ms < ? AND uid > 0',
      )
      .all(accountId, cutoffMs) as { id: number; folderId: number }[];
    const out = new Map<FolderId, MessageId[]>();
    const del = this.db.prepare('DELETE FROM message WHERE id = ?');
    longTask('remove old messages', this.db.transaction(() => {
      const gone: number[] = [];
      for (const r of rows) {
        if (keep.has(r.id)) continue;
        this.captureThreads([r.id]);
        del.run(r.id);
        gone.push(r.id);
        const list = out.get(r.folderId) ?? [];
        list.push(r.id);
        out.set(r.folderId, list);
      }
      this.ftsDelete(gone);
    }));
    return out;
  }

  /** Lowest real UID still stored in a folder, or null when it has none. */
  minUid(folderId: FolderId, from = 1): number | null {
    const r = this.db
      .prepare('SELECT MIN(uid) AS u FROM message WHERE folder_id = ? AND uid >= ?')
      .get(folderId, from) as { u: number | null };
    return r.u;
  }

  getBody(id: MessageId): { text: string | null; html: string | null; incomplete: boolean } | null {
    const r = this.db.prepare('SELECT text_plain, html, incomplete FROM body WHERE message_pk = ?').get(id) as
      { text_plain: string | null; html: string | null; incomplete: number } | undefined;
    return r ? { text: r.text_plain, html: r.html, incomplete: r.incomplete === 1 } : null;
  }

  /**
   * This mail has files, and nothing here says which: the row of a draft that was written on this PC (see upsertLocalDraft)
   * has the text only. Its files are in the data of the draft, or in the mail on the server.
   */
  filesUnknown(id: MessageId): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM message m JOIN body b ON b.message_pk = m.id
            WHERE m.id = ? AND m.has_attachments = 1 AND b.raw_z IS NULL AND NOT EXISTS (SELECT 1 FROM attachment WHERE message_pk = m.id)`,
        )
        .get(id) !== undefined
    );
  }

  /** The stored compressed raw source of a cached message, or null when there is none. */
  getRawZ(id: MessageId): Buffer | null {
    const r = this.db.prepare('SELECT raw_z FROM body WHERE message_pk = ?').get(id) as
      { raw_z: Buffer | null } | undefined;
    return r?.raw_z ?? null;
  }

  extraHeaders(id: MessageId): {
    bcc: Address[];
    replyTo: Address[];
    inReplyTo: string | null;
    references: string | null;
  } | null {
    const r = this.row(id);
    if (!r) return null;
    return {
      bcc: parseAddrs(r.bcc_json),
      replyTo: parseAddrs(r.reply_to_json),
      inReplyTo: r.in_reply_to,
      references: r.references_h,
    };
  }

  /** In the order of the mail (a part that kept its number can stand behind a new one). */
  attachmentRows(messageId: MessageId): AttachmentRow[] {
    return this.db
      .prepare('SELECT * FROM attachment WHERE message_pk = ? ORDER BY CAST(part_id AS INTEGER), id')
      .all(messageId) as AttachmentRow[];
  }

  attachments(messageId: MessageId): AttachmentInfo[] {
    return this.attachmentRows(messageId).map((r) => ({
      id: r.id,
      filename: r.filename,
      contentType: r.content_type ?? 'application/octet-stream',
      size: r.size ?? 0,
      contentId: r.content_id,
      inline: r.inline === 1,
    }));
  }

  attachmentRow(id: number): AttachmentRow | null {
    return (this.db.prepare('SELECT * FROM attachment WHERE id = ?').get(id) as AttachmentRow | undefined) ?? null;
  }

  attachmentByContentId(messageId: MessageId, contentId: string) {
    const norm = contentId.replace(/^<|>$/g, '');
    return (
      (this.db
        .prepare(
          "SELECT * FROM attachment WHERE message_pk = ? AND (content_id = ? OR content_id = '<' || ? || '>')",
        )
        .get(messageId, norm, norm) as
        { id: number; cached_path: string | null; content_type: string | null } | undefined) ?? null
    );
  }

  /**
   * After a download: only into the row of this file of this mail. It can be gone since. Not for a mail without its text
   * here: the cleaning of the download space goes by the texts and would never delete the file.
   */
  setAttachmentPath(a: { id: number; message_pk: MessageId; part_id: string }, path: string): void {
    this.db
      .prepare(
        `UPDATE attachment SET cached_path = ? WHERE id = ? AND message_pk = ? AND part_id = ?
           AND EXISTS (SELECT 1 FROM body WHERE body.message_pk = attachment.message_pk)`,
      )
      .run(path, a.id, a.message_pk, a.part_id);
  }

  // ---------- unsubscribe headers (DESIGN-SPEC 3.13.1) ----------
  /** The headers kept when the body was downloaded (JSON), null if not read yet, undefined if no body. */
  listHeaders(id: MessageId): string | null | undefined {
    const r = this.db.prepare('SELECT list_headers FROM body WHERE message_pk = ?').get(id) as
      | { list_headers: string | null }
      | undefined;
    return r === undefined ? undefined : r.list_headers;
  }

  setListHeaders(id: MessageId, json: string): void {
    this.db.prepare('UPDATE body SET list_headers = ? WHERE message_pk = ?').run(json, id);
    // Headers of mail that was stored before the sync asked for List-Unsubscribe.
    const r = this.db
      .prepare(
        `UPDATE message SET has_list = (json_extract(?, '$.lu') IS NOT NULL) WHERE id = ? AND has_list IS NULL
         RETURNING account_id AS a, message_id AS m, has_list AS v`,
      )
      .get(json, id) as { a: string; m: string | null; v: number } | undefined;
    if (r?.v === 1 && r.m) this.db.prepare('UPDATE sender_mail SET has_list = 1 WHERE account_id = ? AND mid = ?').run(r.a, r.m);
  }

  /** Oldest synced UID info for load-older decisions. */
  countInFolder(folderId: FolderId): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS n FROM message WHERE folder_id = ?').get(folderId) as {
        n: number;
      }
    ).n;
  }
}
