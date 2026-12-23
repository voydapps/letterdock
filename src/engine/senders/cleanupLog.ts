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
import type { ActionService, MoveEntry } from '../messages/actionService';
import { DAY_MS } from './senderMail';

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
  message_pk: number;
  folder_id: number | null;
  folder_path: string;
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
  private running = new Set<number>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly actions: ActionService,
  ) {}

  // ---------- writing ----------

  open(e: { kind: 'clean' | 'auto'; address: string; name: string | null; senders?: number; mode?: string; days?: number | null }): number {
    const now = this.ctx.now();
    const r = this.ctx.db
      .prepare('INSERT INTO cleanup_log (ts, kind, address, name, senders, mode, days, day) VALUES (?,?,?,?,?,?,?,?)')
      .run(now, e.kind, e.address, e.name, e.senders ?? 1, e.mode ?? null, e.days ?? null, dayOf(now));
    return Number(r.lastInsertRowid);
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
      `INSERT INTO cleanup_item (log_id, account_id, key, message_id, date_ms, message_pk, folder_id, folder_path, subject)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (const m of moved) {
      const folder = this.ctx.folders.row(m.srcFolderId);
      const row = this.ctx.messages.row(m.id)!;
      ins.run(logId, m.accountId, m.key!, m.messageIdHeader, m.dateMs ?? row.date_ms, m.id, folder?.id ?? null, folder?.path ?? '', row.subject.slice(0, 200));
    }
    this.ctx.db.prepare('UPDATE cleanup_log SET count = count + ?, ts = ? WHERE id = ?').run(moved.length, this.ctx.now(), logId);
  }

  setChoices(logId: number, json: string): void {
    this.ctx.db.prepare('UPDATE cleanup_log SET choices_json = ? WHERE id = ?').run(json, logId);
  }

  /** An entry without messages and without a choice says nothing. */
  dropIfEmpty(logId: number): void {
    this.ctx.db.prepare('DELETE FROM cleanup_log WHERE id = ? AND count = 0 AND choices_json IS NULL').run(logId);
  }

  /** The server refused these moves: they never happened. Returns the entries that changed. */
  refused(entries: { key: string; logId?: number }[]): { logId: number; address: string; kind: string; n: number }[] {
    const out = new Map<number, number>();
    const del = this.ctx.db.prepare(
      'DELETE FROM cleanup_item WHERE id = (SELECT id FROM cleanup_item WHERE key = ? AND log_id = ? AND state = 0 LIMIT 1)',
    );
    for (const e of entries) {
      if (e.logId === undefined) continue;
      const n = del.run(e.key, e.logId).changes;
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
  notRestored(entries: { key: string; logId: number; gone: boolean }[]): void {
    const mark = this.ctx.db.prepare(
      'UPDATE cleanup_item SET state = ? WHERE id = (SELECT id FROM cleanup_item WHERE key = ? AND log_id = ? AND state = 1 LIMIT 1)',
    );
    const count = this.ctx.db.prepare('UPDATE cleanup_log SET restored = restored - 1, gone = gone + ? WHERE id = ?');
    let n = 0;
    for (const e of entries) {
      if (mark.run(e.gone ? 2 : 0, e.key, e.logId).changes === 0) continue;
      count.run(e.gone ? 1 : 0, e.logId);
      n++;
    }
    if (n > 0) this.changed();
  }

  prune(): void {
    const db = this.ctx.db;
    const before = db.prepare('SELECT COUNT(*) FROM cleanup_log').pluck().get() as number;
    if (before === 0) return;
    db.prepare('DELETE FROM cleanup_log WHERE ts < ?').run(this.ctx.now() - KEEP_MS);
    db.prepare('DELETE FROM cleanup_log WHERE id NOT IN (SELECT id FROM cleanup_log ORDER BY ts DESC, id DESC LIMIT ?)').run(MAX_ENTRIES);
    // The newest entry always stays, however big it is.
    db.prepare(
      `DELETE FROM cleanup_log WHERE id IN (
         SELECT id FROM (SELECT id, SUM(count) OVER (ORDER BY ts DESC, id DESC) AS upto, ROW_NUMBER() OVER (ORDER BY ts DESC, id DESC) AS nr FROM cleanup_log)
          WHERE upto > ? AND nr > 1)`,
    ).run(MAX_ITEMS);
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
        `SELECT l.*, EXISTS (SELECT 1 FROM cleanup_item i WHERE i.log_id = l.id AND i.state = 0) AS open FROM cleanup_log l WHERE count > 0 ${at ? 'AND (ts < @ts OR (ts = @ts AND id < @id))' : ''}
          ORDER BY ts DESC, id DESC LIMIT @limit`,
      )
      .all({ limit: limit + 1, ...(at ? { ts: at.ts, id: at.id } : {}) }) as (LogRow & { open: number })[];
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
      let noTrash = 0;
      for (const i of this.ctx.db.prepare('SELECT * FROM cleanup_item WHERE log_id = ? AND state = 0 ORDER BY id').all(id) as ItemRow[]) {
        const trash = this.ctx.folders.rowByRole(i.account_id, 'trash');
        const from = (i.folder_id !== null ? this.ctx.folders.row(i.folder_id) : null) ?? this.ctx.folders.rowByPath(i.account_id, i.folder_path);
        const target = from ?? this.ctx.folders.rowByRole(i.account_id, 'inbox');
        if (!trash || !target) {
          noTrash++;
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
        };
        left.push(e);
        itemOf.set(e, i.id);
      }
      const mark = this.ctx.db.prepare('UPDATE cleanup_item SET state = ? WHERE id = ?');
      const count = this.ctx.db.prepare('UPDATE cleanup_log SET restored = restored + ?, gone = gone + ? WHERE id = ?');
      const r = await this.actions.moveBack(left, (back) => {
        for (const e of back) mark.run(1, itemOf.get(e));
        count.run(back.length, 0, id);
      }, id);
      // A message that is not found only counts as gone when the server could be asked for it.
      const gone = [...r.elsewhere, ...r.lost.filter((e) => !e.unsure)];
      if (gone.length > 0) {
        this.ctx.db.transaction(() => {
          for (const e of gone) mark.run(2, itemOf.get(e));
          count.run(0, gone.length, id);
        })();
      }
      return { ids: r.restored, restored: r.restored.length, gone: gone.length, later: r.elsewhere.length + r.lost.length - gone.length + noTrash };
    } finally {
      this.running.delete(id);
      this.changed();
    }
  }
}
