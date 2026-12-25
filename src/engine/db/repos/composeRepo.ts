// Outbox, local draft state and picked compose files.
import { basename, dirname } from 'node:path';
import type { MissingAttachment } from '../../../shared/ipc';
import type { Db } from '../connection';

export interface OutboxRow {
  id: number;
  account_id: string;
  raw_path: string;
  created_at: number;
  attempts: number;
  last_error: string | null;
  /** 'sent': the server took it; only follow-up work is left (never shown, never sent again). */
  state: 'queued' | 'sending' | 'failed' | 'sent';
  subject: string;
  send_after: number;
  meta_json: string | null;
  /** The whole message was given to the server at this time; its answer is not known yet (migration 020). */
  data_at: number | null;
  accepted_at: number | null;
  settled: number;
  /** With state 'failed': it may have been sent. */
  maybe_sent: number;
}

export type OutboxPatch = Partial<
  Pick<
    OutboxRow,
    'state' | 'attempts' | 'last_error' | 'send_after' | 'data_at' | 'accepted_at' | 'settled' | 'maybe_sent'
  >
>;

export interface DraftStateRow {
  draft_id: string;
  account_id: string;
  mode: string;
  source_message_pk: number | null;
  in_reply_to: string | null;
  references_h: string | null;
  message_id: string;
  content_json: string | null;
  server_folder_id: number | null;
  updated_at: number;
  /** Row in the Drafts folder that shows this draft. */
  local_message_pk: number | null;
  /** 1 while the server copy is older than the local text. */
  server_dirty: number;
  /** Counts saves. */
  rev: number;
  /** The time a scheduled message had before "Edit" turned it into this draft ("Same time"). */
  paused_send_at?: number | null;
  /** Fingerprint of the message behind source_message_pk (its id can be used again for another mail). */
  source_key?: string | null;
  // The next three are not part of a save (migration 023); they have their own setters.
  /** Size and date of the copy we uploaded last (see uploadMark). */
  server_mark?: string | null;
  /** Restored from a backup: the Message-ID it had. In Sent = it was sent since then. */
  check_mid?: string | null;
  /** 1 = found by the update to 0.7 without a row in any list. */
  lost?: number;
  /** The copies on the server that this text replaces (migration 024, see smtp/draftCopies.ts). */
  known_copies?: string | null;
}

/** The place of a server draft without a Message-ID that was opened here (migration 022). */
export interface OldCopyRow {
  account_id: string;
  message_id: string;
  folder_id: number;
  uid: number;
  uidvalidity: number;
}

export interface ComposeFileRow {
  token: string;
  path: string;
  filename: string;
  size: number;
  content_type: string;
  created_at: number;
}

/** So many copies by their word (`m:`) and by their UID (`u:`); the newest ones count. A copy whose word is gone is not deleted. */
const MAX_MARKS = 40;
const MAX_UIDS = 20;
const splitWords = (s: string | null | undefined): Set<string> => new Set((s ?? '').split(' ').filter(Boolean));
function joinWords(words: Iterable<string>): string {
  const all = [...new Set(words)];
  const marks = all.filter((w) => w.startsWith('m:')).slice(-MAX_MARKS);
  const uids = all.filter((w) => !w.startsWith('m:')).slice(-MAX_UIDS);
  return [...uids, ...marks].join(' ');
}

/** Files that a draft should have and does not have (see MissingAttachment). */
export interface MissingFile extends MissingAttachment {
  /** So many attached files had the same name then: one more, and the user has added it. */
  have: number;
  /** The file of a saved draft that is gone. */
  token?: string;
}
export interface MissingNote {
  /** When "Send" was refused because of them. */
  told: number | null;
  files: MissingFile[];
}
const MISSING_KEY = 'compose.missing';

export class ComposeRepo {
  constructor(private readonly db: Db) {}

  // ---------- files that are missing (one row in kv: hardly any draft has some) ----------
  private missingNotes(): Record<string, MissingNote> {
    const v = this.db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(MISSING_KEY) as string | undefined;
    try {
      return v ? (JSON.parse(v) as Record<string, MissingNote>) : {};
    } catch {
      return {};
    }
  }

  missing(draftId: string): MissingNote | null {
    return this.missingNotes()[draftId] ?? null;
  }

  /** The draft must have its row already: notes without one are dropped here. */
  setMissing(draftId: string, note: MissingNote | null): void {
    const all = this.missingNotes();
    if (!note && !all[draftId]) return;
    if (note) all[draftId] = note;
    else delete all[draftId];
    for (const id of Object.keys(all)) if (!this.draft(id)) delete all[id];
    if (Object.keys(all).length === 0) this.db.prepare('DELETE FROM kv WHERE k = ?').run(MISSING_KEY);
    else this.db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(MISSING_KEY, JSON.stringify(all));
  }

  // ---------- outbox ----------
  insertOutbox(r: {
    accountId: string;
    subject: string;
    sendAfter: number;
    metaJson: string;
    createdAt: number;
    /** The finished message; the file is written before the row. */
    rawPath: string;
    /** A message that was on its way before (a scheduled one after a restart) keeps its history. */
    attempts?: number;
    lastError?: string | null;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO outbox (account_id, raw_path, created_at, attempts, last_error, state, subject, send_after, meta_json)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(
        r.accountId,
        r.rawPath,
        r.createdAt,
        r.attempts ?? 0,
        r.lastError ?? null,
        r.subject,
        r.sendAfter,
        r.metaJson,
      );
    return Number(res.lastInsertRowid);
  }

  outbox(id: number): OutboxRow | null {
    return (this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow) ?? null;
  }

  listOutbox(): OutboxRow[] {
    return this.db.prepare('SELECT * FROM outbox ORDER BY id').all() as OutboxRow[];
  }

  updateOutbox(id: number, p: OutboxPatch): void {
    const cur = this.outbox(id);
    if (!cur) return;
    const n = { ...cur, ...p };
    this.db
      .prepare(
        `UPDATE outbox SET state=?, attempts=?, last_error=?, send_after=?, data_at=?, accepted_at=?,
           settled=?, maybe_sent=? WHERE id=?`,
      )
      .run(n.state, n.attempts, n.last_error, n.send_after, n.data_at, n.accepted_at, n.settled, n.maybe_sent, id);
  }

  /**
   * updateOutbox() for the marks that must survive a power cut: they are on the disk when this returns.
   * (The database runs with synchronous = NORMAL, which can lose the last writes when the PC loses power.)
   */
  updateOutboxDurable(id: number, p: OutboxPatch): void {
    this.db.pragma('synchronous = FULL');
    try {
      this.updateOutbox(id, p);
    } finally {
      this.db.pragma('synchronous = NORMAL');
    }
  }

  deleteOutbox(id: number): void {
    this.db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
  }

  // ---------- draft state ----------
  draft(draftId: string): DraftStateRow | null {
    return (
      (this.db.prepare('SELECT * FROM draft_state WHERE draft_id = ?').get(draftId) as
        DraftStateRow | undefined) ?? null
    );
  }

  upsertDraft(row: DraftStateRow): void {
    // `paused_send_at` is not part of a save: only setPausedSendAt() changes it.
    const { paused_send_at: _p, server_mark: _s, check_mid: _c, lost: _l, known_copies: _k, ...rest } = row;
    void [_p, _s, _c, _l, _k];
    const d = { ...rest, source_key: rest.source_key ?? null };
    // A live draft owns its Message-ID again: no server copy of it may be deleted any more. The next upload
    // replaces the copies that were to be deleted.
    const known = this.tombstone(d.account_id, d.message_id)?.known;
    this.clearTombstone(d.account_id, d.message_id);
    this.db
      .prepare(
        `INSERT INTO draft_state (draft_id, account_id, mode, source_message_pk, in_reply_to, references_h,
           message_id, content_json, server_folder_id, updated_at, local_message_pk, server_dirty, rev, source_key)
         VALUES (@draft_id,@account_id,@mode,@source_message_pk,@in_reply_to,@references_h,
           @message_id,@content_json,@server_folder_id,@updated_at,@local_message_pk,@server_dirty,@rev,@source_key)
         ON CONFLICT(draft_id) DO UPDATE SET account_id=excluded.account_id, mode=excluded.mode,
           source_message_pk=excluded.source_message_pk, in_reply_to=excluded.in_reply_to,
           references_h=excluded.references_h, message_id=excluded.message_id,
           content_json=excluded.content_json, server_folder_id=excluded.server_folder_id,
           updated_at=excluded.updated_at, local_message_pk=excluded.local_message_pk,
           server_dirty=excluded.server_dirty, rev=excluded.rev, source_key=excluded.source_key`,
      )
      .run(d);
    if (known) this.addKnownCopies(d.draft_id, known);
  }

  /**
   * The draft shown by this Drafts-folder row. The Message-ID must match: the row the draft pointed at may
   * be gone, and its id may belong to another mail now.
   */
  draftByRow(messageId: number): DraftStateRow | null {
    return (
      (this.db
        .prepare(
          `SELECT d.* FROM draft_state d JOIN message m ON m.id = d.local_message_pk AND m.message_id = d.message_id
            WHERE d.local_message_pk = ?`,
        )
        .get(messageId) as DraftStateRow | undefined) ?? null
    );
  }

  /** Drafts of one account with this Message-ID. */
  draftsByMessageId(accountId: string, messageId: string): DraftStateRow[] {
    return this.db
      .prepare('SELECT * FROM draft_state WHERE account_id = ? AND message_id = ?')
      .all(accountId, messageId) as DraftStateRow[];
  }

  /** Drafts whose server copy is not up to date (oldest first). */
  dirtyDrafts(): DraftStateRow[] {
    return this.db
      .prepare('SELECT * FROM draft_state WHERE server_dirty = 1 ORDER BY updated_at')
      .all() as DraftStateRow[];
  }

  /** The upload of save number `rev` finished; a newer save keeps the draft dirty. */
  markClean(draftId: string, rev: number, serverFolderId: number): boolean {
    const r = this.db
      .prepare(
        'UPDATE draft_state SET server_dirty = 0, server_folder_id = ? WHERE draft_id = ? AND rev = ?',
      )
      .run(serverFolderId, draftId, rev);
    return r.changes > 0;
  }

  setLocalRow(draftId: string, messageId: number | null): void {
    this.db.prepare('UPDATE draft_state SET local_message_pk = ? WHERE draft_id = ?').run(messageId, draftId);
  }

  setServerFolder(draftId: string, folderId: number): void {
    this.db.prepare('UPDATE draft_state SET server_folder_id = ? WHERE draft_id = ?').run(folderId, draftId);
  }

  setUploadMark(draftId: string, mark: string | null): void {
    this.db.prepare('UPDATE draft_state SET server_mark = ? WHERE draft_id = ?').run(mark, draftId);
  }

  /** These copies on the server are ours too. */
  addKnownCopies(draftId: string, words: Iterable<string>): void {
    const cur = this.draft(draftId);
    if (cur) this.setKnownCopies(draftId, [...splitWords(cur.known_copies), ...words]);
  }

  /**
   * The server answered an upload with NO. `sure`: so it has no copy with this word. Else it may have one all the
   * same; but this word is the first to go when there are too many.
   */
  uploadRefused(draftId: string, word: string, sure: boolean): void {
    const words = splitWords(this.draft(draftId)?.known_copies);
    if (!words.delete(word)) return;
    this.setKnownCopies(draftId, sure ? words : [word, ...words]);
  }

  setKnownCopies(draftId: string, words: Iterable<string>): void {
    this.db.prepare('UPDATE draft_state SET known_copies = ? WHERE draft_id = ?').run(joinWords(words), draftId);
  }

  /** The origin of the text is settled: it is a normal draft from now on. */
  clearOrigin(draftId: string): void {
    this.db.prepare('UPDATE draft_state SET check_mid = NULL, lost = 0 WHERE draft_id = ?').run(draftId);
  }

  /** Clean drafts with nothing to upload, last saved before `ms` (see ComposeService.tidyDrafts). */
  quietDrafts(ms: number, accountId?: string): DraftStateRow[] {
    return this.db
      .prepare(
        `SELECT * FROM draft_state WHERE updated_at < ? AND (server_dirty = 0 OR content_json IS NULL)
           AND (? IS NULL OR account_id = ?)`,
      )
      .all(ms, accountId ?? null, accountId ?? null) as DraftStateRow[];
  }

  /** Every picked file that a draft, an Outbox row or a scheduled message names, also in a damaged row. */
  referencedTokens(): Set<string> {
    const out = new Set<string>();
    const rows = this.db
      .prepare(
        `SELECT content_json AS j FROM draft_state WHERE content_json IS NOT NULL
         UNION ALL SELECT meta_json FROM outbox WHERE meta_json IS NOT NULL UNION ALL SELECT meta_json FROM scheduled_send`,
      )
      .iterate() as IterableIterator<{ j: string }>;
    for (const { j } of rows) for (const m of j.matchAll(/file:[0-9a-f-]{36}/g)) out.add(m[0]);
    return out;
  }

  /** What in this folder of the data folder has a row: names of files, for "compose" of the folder around the file. */
  ownedFiles(folder: 'outbox' | 'scheduled' | 'compose'): Set<string> {
    const sql = { outbox: 'SELECT raw_path FROM outbox', scheduled: 'SELECT raw_path FROM scheduled_send', compose: 'SELECT path FROM compose_file' };
    const paths = this.db.prepare(sql[folder]).pluck().all() as (string | null)[];
    return new Set(paths.map((p) => basename(folder === 'compose' ? dirname(p ?? '') : (p ?? ''))));
  }

  setPausedSendAt(draftId: string, at: number | null): void {
    this.db.prepare('UPDATE draft_state SET paused_send_at = ? WHERE draft_id = ?').run(at, draftId);
  }

  deleteDraft(draftId: string): void {
    this.db.prepare('DELETE FROM draft_state WHERE draft_id = ?').run(draftId);
  }

  // ---------- server copies still to delete ----------
  /** `known`: the copies to delete (see smtp/draftCopies.ts). A second order for the same draft adds to the first. */
  addTombstone(accountId: string, messageId: string, at: number, known: Iterable<string>): void {
    const cur = this.tombstone(accountId, messageId);
    if (cur && cur.known === null) return; // all of them anyway
    this.db
      .prepare(
        `INSERT INTO draft_tombstone (account_id, message_id, created_at, known_copies) VALUES (?,?,?,?)
         ON CONFLICT(account_id, message_id) DO UPDATE SET known_copies = excluded.known_copies`,
      )
      .run(accountId, messageId, at, joinWords([...(cur?.known ?? []), ...known]));
  }

  /** The order to delete copies of this draft, if there is one. `known` null: every copy (an old order). */
  tombstone(accountId: string, messageId: string): { known: Set<string> | null } | null {
    const r = this.db
      .prepare('SELECT known_copies AS k FROM draft_tombstone WHERE account_id = ? AND message_id = ?')
      .get(accountId, messageId) as { k: string | null } | undefined;
    return r ? { known: r.k === null ? null : splitWords(r.k) } : null;
  }

  hasTombstone(accountId: string, messageId: string): boolean {
    return this.tombstone(accountId, messageId) !== null;
  }

  clearTombstone(accountId: string, messageId: string): void {
    this.db
      .prepare('DELETE FROM draft_tombstone WHERE account_id = ? AND message_id = ?')
      .run(accountId, messageId);
  }

  tombstones(accountId: string): { message_id: string }[] {
    return this.db
      .prepare('SELECT message_id FROM draft_tombstone WHERE account_id = ? ORDER BY created_at')
      .all(accountId) as { message_id: string }[];
  }

  noteOldCopy(c: OldCopyRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO draft_old_copy (account_id, message_id, folder_id, uid, uidvalidity, ready)
         VALUES (@account_id, @message_id, @folder_id, @uid, @uidvalidity, 0)`,
      )
      .run(c);
  }

  /** The old copy is not needed any more. True when there was one. */
  releaseOldCopy(accountId: string, messageId: string): boolean {
    return (
      this.db
        .prepare('UPDATE draft_old_copy SET ready = 1 WHERE account_id = ? AND message_id = ?')
        .run(accountId, messageId).changes > 0
    );
  }

  /** Old copies to delete on the server. */
  releasedCopies(accountId: string): OldCopyRow[] {
    return this.db
      .prepare('SELECT * FROM draft_old_copy WHERE account_id = ? AND ready = 1')
      .all(accountId) as OldCopyRow[];
  }

  forgetOldCopy(accountId: string, messageId: string): void {
    this.db
      .prepare('DELETE FROM draft_old_copy WHERE account_id = ? AND message_id = ?')
      .run(accountId, messageId);
  }

  // ---------- compose files ----------
  insertFile(f: ComposeFileRow): void {
    this.db
      .prepare(
        'INSERT INTO compose_file (token, path, filename, size, content_type, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run(f.token, f.path, f.filename, f.size, f.content_type, f.created_at);
  }

  file(token: string): ComposeFileRow | null {
    return (
      (this.db.prepare('SELECT * FROM compose_file WHERE token = ?').get(token) as
        ComposeFileRow | undefined) ?? null
    );
  }

  deleteFile(token: string): void {
    this.db.prepare('DELETE FROM compose_file WHERE token = ?').run(token);
  }

  filesOlderThan(ms: number): ComposeFileRow[] {
    return this.db
      .prepare('SELECT * FROM compose_file WHERE created_at < ?')
      .all(ms) as ComposeFileRow[];
  }
}
