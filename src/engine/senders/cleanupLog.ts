// The History of clean-ups (DESIGN-SPEC 0.8 C3) and their undo. The rows are written in the transaction of the
// moves, so after a crash the History holds exactly what was moved, and the undo works after a restart.
import type {
  CleanupLogEntry,
  CleanupLogRes,
  CleanupUndoRes,
  MessageId,
  SenderChoiceDays,
  SenderChoiceMode,
} from '../../shared/ipc';
import { AppException } from '../../shared/errors';
import type { EngineContext } from '../context';
import { notYet, type ActionService, type MovedMail, type MoveEntry } from '../messages/actionService';
import { DAY_MS, type SenderMail } from './senderMail';

const KEEP_MS = 30 * DAY_MS;
const MAX_ENTRIES = 1000;
const MAX_ITEMS = 100_000;
const SUBJECTS = 50;
const TOKEN = 'cleanup:';

interface LogRow {
  id: number;
  ts: number;
  kind: 'clean' | 'auto';
  address: string;
  name: string | null;
  senders: number;
  mode: SenderChoiceMode | null;
  days: SenderChoiceDays | null;
  count: number;
  restored: number;
  gone: number;
  choices_json: string | null;
}

interface ItemRow {
  id: number;
  account_id: string;
  key: string;
  message_id: string | null;
  date_ms: number;
  size: number | null;
  message_pk: number;
  folder_id: number | null;
  folder_path: string;
  subject: string;
}

export const logToken = (id: number): string => `${TOKEN}${id}`;
export function logIdOf(token: string): number | null {
  return /^cleanup:\d+$/.test(token) ? Number(token.slice(TOKEN.length)) : null;
}

/** Local calendar day, for "one entry per sender and day" and "cleaned today". */
export function dayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export class CleanupLog {
  /** Entries that are being undone. */
  private running = new Set<number>();
  /** Entries that a job is still writing to. */
  private busy = new Map<number, number>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly actions: ActionService,
    private readonly mail: SenderMail,
  ) {}

  // ---------- writing ----------

  open(e: { kind: 'clean' | 'auto'; address: string; name: string | null; senders?: number; mode?: string; days?: number | null }): number {
    const now = this.ctx.now();
    const r = this.ctx.db
      .prepare('INSERT INTO cleanup_log (ts, kind, address, name, senders, mode, days, day) VALUES (?,?,?,?,?,?,?,?)')
      .run(now, e.kind, e.address, e.name, e.senders ?? 1, e.mode ?? null, e.days ?? null, dayOf(now));
    return Number(r.lastInsertRowid);
  }

  /**
   * A job writes to this entry: it is not removed, however old or empty it is, until the returned function is called.
   * Then it is removed when nothing was moved.
   */
  keep(logId: number): () => void {
    this.busy.set(logId, (this.busy.get(logId) ?? 0) + 1);
    return () => {
      const n = this.busy.get(logId)! - 1;
      if (n > 0) this.busy.set(logId, n);
      else this.busy.delete(logId);
      this.dropIfEmpty(logId);
    };
  }

  /** Today's entry of a choice, as long as nothing of it was undone. */
  openAuto(address: string, name: string | null, mode: string, days: number | null): number {
    const id = this.ctx.db
      .prepare(
        `SELECT id FROM cleanup_log WHERE kind = 'auto' AND address = ? AND day = ? AND mode = ? AND days IS ? AND restored = 0 AND gone = 0
          ORDER BY id DESC LIMIT 1`,
      )
      .pluck()
      .get(address, dayOf(this.ctx.now()), mode, days) as number | undefined;
    return id ?? this.open({ kind: 'auto', address, name, mode, days });
  }

  /** Inside the transaction of the moves. */
  add(logId: number, moved: MoveEntry[]): void {
    if (moved.length === 0) return;
    const ins = this.ctx.db.prepare(
      `INSERT INTO cleanup_item (log_id, account_id, key, message_id, date_ms, size, message_pk, folder_id, folder_path, subject)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const m of moved) {
      const folder = this.ctx.folders.row(m.srcFolderId);
      const row = this.ctx.messages.row(m.id)!;
      ins.run(logId, m.accountId, m.key!, m.messageIdHeader, row.date_ms, row.size, m.id, folder?.id ?? null, folder?.path ?? '', row.subject.slice(0, 200));
    }
    this.ctx.db.prepare('UPDATE cleanup_log SET count = count + ?, ts = ? WHERE id = ?').run(moved.length, this.ctx.now(), logId);
  }

  setChoices(logId: number, json: string): void {
    this.ctx.db.prepare('UPDATE cleanup_log SET choices_json = ? WHERE id = ?').run(json, logId);
  }

  /** Entries that ended without a message: the server refused every move. Their mail is where it was. */
  readonly empty = new Set<number>();

  /** An entry without messages and without a choice says nothing. */
  dropIfEmpty(logId: number): void {
    if (this.busy.has(logId)) return;
    const n = this.ctx.db.prepare('DELETE FROM cleanup_log WHERE id = ? AND count = 0 AND choices_json IS NULL').run(logId).changes;
    if (n > 0) this.empty.add(logId);
  }

  /** The server refused these moves: they never happened. Returns the entries that changed. */
  refused(entries: MovedMail[]): { logId: number; address: string; kind: string; n: number }[] {
    const out = new Map<number, number>();
    const del = this.ctx.db.prepare(
      'DELETE FROM cleanup_item WHERE id = (SELECT id FROM cleanup_item WHERE key = ? AND date_ms = ? AND size IS ? AND log_id = ? AND state = 0 LIMIT 1)',
    );
    for (const e of entries) {
      if (e.logId === undefined) continue;
      const n = del.run(e.key, e.date, e.size ?? null, e.logId).changes;
      if (n > 0) out.set(e.logId, (out.get(e.logId) ?? 0) + n);
    }
    const res: { logId: number; address: string; kind: string; n: number }[] = [];
    for (const [logId, n] of out) {
      this.ctx.db.prepare('UPDATE cleanup_log SET count = count - ? WHERE id = ?').run(n, logId);
      const r = this.ctx.db.prepare('SELECT address, kind FROM cleanup_log WHERE id = ?').get(logId) as { address: string; kind: string };
      res.push({ logId, n, ...r });
      this.dropIfEmpty(logId);
    }
    if (res.length > 0) this.changed();
    return res;
  }

  /** Undo queued the way back, but the server did not do it: in Trash again, or gone from there. */
  notRestored(entries: (MovedMail & { gone: boolean })[]): void {
    const mark = this.ctx.db.prepare(
      'UPDATE cleanup_item SET state = ?, tried = 1 WHERE id = (SELECT id FROM cleanup_item WHERE key = ? AND date_ms = ? AND size IS ? AND log_id = ? AND state = 1 LIMIT 1)',
    );
    const count = this.ctx.db.prepare('UPDATE cleanup_log SET restored = restored - 1, gone = gone + ? WHERE id = ?');
    let n = 0;
    for (const e of entries) {
      if (mark.run(e.gone ? 2 : 0, e.key, e.date, e.size ?? null, e.logId).changes === 0) continue;
      count.run(e.gone ? 1 : 0, e.logId);
      n++;
    }
    if (n > 0) this.changed();
  }

  prune(): void {
    const db = this.ctx.db;
    const before = db.prepare('SELECT COUNT(*) FROM cleanup_log').pluck().get() as number;
    if (before === 0) return;
    const busy = JSON.stringify([...this.busy.keys(), ...this.running]);
    const FREE = 'id NOT IN (SELECT value FROM json_each(?))';
    // Entries are written one after the other: one with an earlier time than the entry before it was written while
    // the clock of the PC was behind. It is at least as young as that one.
    db.prepare(
      `DELETE FROM cleanup_log WHERE ${FREE} AND id IN (SELECT id FROM (SELECT id, MAX(ts) OVER (ORDER BY id) AS t FROM cleanup_log) WHERE t < ?)`,
    ).run(busy, this.mail.safeNow() - KEEP_MS);
    db.prepare(`DELETE FROM cleanup_log WHERE ${FREE} AND id NOT IN (SELECT id FROM cleanup_log ORDER BY id DESC LIMIT ?)`).run(busy, MAX_ENTRIES);
    // The newest entry always stays, however big it is.
    db.prepare(
      `DELETE FROM cleanup_log WHERE ${FREE} AND id IN (
         SELECT id FROM (SELECT id, SUM(count) OVER (ORDER BY id DESC) AS upto, ROW_NUMBER() OVER (ORDER BY id DESC) AS nr FROM cleanup_log)
          WHERE upto > ? AND nr > 1)`,
    ).run(busy, MAX_ITEMS);
    if ((db.prepare('SELECT COUNT(*) FROM cleanup_log').pluck().get() as number) !== before) this.changed();
  }

  changed(): void {
    this.ctx.hub.emit({ type: 'cleanup:logChanged', today: this.today() });
  }

  // ---------- reading ----------

  today(): number {
    const d = new Date(this.ctx.now());
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return this.ctx.db
      .prepare('SELECT COALESCE(SUM(count - restored), 0) FROM cleanup_log WHERE ts >= ?')
      .pluck()
      .get(start) as number;
  }

  private row(id: number): LogRow | null {
    return (this.ctx.db.prepare('SELECT * FROM cleanup_log WHERE id = ?').get(id) as LogRow | undefined) ?? null;
  }

  list(req: { cursor?: number | null; limit?: number }): CleanupLogRes {
    const limit = req.limit ?? 50;
    // The cursor is an entry id: "older than this entry".
    const at = req.cursor ? this.row(req.cursor) : null;
    const rows = this.ctx.db
      .prepare(
        `SELECT l.*, EXISTS (SELECT 1 FROM cleanup_item i WHERE i.log_id = l.id AND i.state = 0) AS open,
                (SELECT COUNT(*) FROM cleanup_item i WHERE i.log_id = l.id AND i.state = 0 AND i.tried = 1) AS unsure
           FROM cleanup_log l WHERE count > 0 ${at ? 'AND (ts < @ts OR (ts = @ts AND id < @id))' : ''}
          ORDER BY ts DESC, id DESC LIMIT @limit`,
      )
      .all({ limit: limit + 1, ...(at ? { ts: at.ts, id: at.id } : {}) }) as (LogRow & { open: number; unsure: number })[];
    const items = rows.slice(0, limit).map(
      (r): CleanupLogEntry => ({
        id: r.id,
        ts: r.ts,
        kind: r.kind,
        address: r.address,
        name: r.name,
        senders: r.senders,
        mode: r.mode,
        days: r.days,
        count: r.count,
        restored: r.restored,
        gone: r.gone,
        unsure: r.unsure,
        asked: r.restored + r.gone + r.unsure,
        // Not from the numbers: the mail of a removed account is not listed any more.
        undone: r.open === 0,
      }),
    );
    return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null, today: this.today() };
  }

  items(id: number): { subjects: string[]; more: number } {
    const r = this.row(id);
    if (!r) throw new AppException('NOT_FOUND', 'That entry is no longer there.');
    const subjects = this.ctx.db
      .prepare('SELECT subject FROM cleanup_item WHERE log_id = ? ORDER BY date_ms DESC, id DESC LIMIT ?')
      .pluck()
      .all(id, SUBJECTS) as string[];
    return { subjects, more: Math.max(0, r.count - subjects.length) };
  }

  // ---------- undo ----------

  /** What the choices were before this clean-up set its own (JSON), once. */
  takeChoices(id: number): string | null {
    const json = this.row(id)?.choices_json ?? null;
    if (json !== null) this.ctx.db.prepare('UPDATE cleanup_log SET choices_json = NULL WHERE id = ?').run(id);
    return json;
  }

  async undo(id: number): Promise<CleanupUndoRes & { ids: MessageId[] }> {
    const log = this.row(id);
    if (!log) throw new AppException('NOT_FOUND', 'This can no longer be undone.');
    if (this.running.has(id)) throw new AppException('INVALID_INPUT', 'This is being undone already.');
    this.running.add(id);
    try {
      const itemOf = new Map<MoveEntry, number>();
      const left: MoveEntry[] = [];
      const nowhere: number[] = [];
      for (const i of this.ctx.db.prepare('SELECT * FROM cleanup_item WHERE log_id = ? AND state = 0 ORDER BY id').all(id) as ItemRow[]) {
        const trash = this.ctx.folders.rowByRole(i.account_id, 'trash');
        const from = (i.folder_id !== null ? this.ctx.folders.row(i.folder_id) : null) ?? this.ctx.folders.rowByPath(i.account_id, i.folder_path);
        const target = from ?? this.ctx.folders.rowByRole(i.account_id, 'inbox');
        if (!trash || !target) {
          nowhere.push(i.id);
          continue;
        }
        const e: MoveEntry = {
          id: i.message_pk,
          accountId: i.account_id,
          srcFolderId: target.id,
          destFolderId: trash.id,
          messageIdHeader: i.message_id,
          key: i.key,
          dateMs: i.date_ms,
          size: i.size,
          subject: i.subject,
        };
        left.push(e);
        itemOf.set(e, i.id);
      }
      const mark = this.ctx.db.prepare('UPDATE cleanup_item SET state = ? WHERE id = ?');
      const count = this.ctx.db.prepare('UPDATE cleanup_log SET restored = restored + ?, gone = gone + ? WHERE id = ?');
      const r = await this.actions.moveBack(left, (back) => {
        count.run(back.reduce((n, e) => n + mark.run(1, itemOf.get(e)).changes, 0), 0, id);
      }, id);
      // A message that is not found only counts as gone when the server could be asked for it.
      // An item that is not there any more was held back or refused while this waited: it was never moved at all.
      let gone = 0;
      this.ctx.db.transaction(() => {
        for (const e of [...r.inPlace, ...r.elsewhere, ...r.lost.filter((x) => !x.unsure)]) gone += mark.run(2, itemOf.get(e)).changes;
        if (gone > 0) count.run(0, gone, id);
      })();
      const open = r.lost.filter((e) => e.unsure);
      const tried = this.ctx.db.prepare('UPDATE cleanup_item SET tried = 1 WHERE id = ?');
      this.ctx.db.transaction(() => [...open.map((e) => itemOf.get(e)!), ...nowhere].forEach((i) => tried.run(i)))();
      const wait = notYet(open);
      const n = { restored: r.restored.length, gone, ...wait, unsure: wait.unsure + nowhere.length };
      return { ids: r.restored, asked: n.restored + n.gone + n.later + n.unsure, ...n };
    } finally {
      this.running.delete(id);
      this.changed();
    }
  }
}
