// Notes about one folder in the table kv: `<name>:<folder id>`, or `<name>:<folder id>:<more>`.
import type { Db } from './connection';

const NAMES = ['bad_mail:sync', 'bad_mail:first', 'bad_mail:new', 'bad_mail:older', 'bad_mail:widen', 'bad_mail:rows', 'bad_mail:gap', 'new_mail', 'gap_check', 'rows_checked', 'thrid_done', 'copied', 'marks_wait'];

/** The notes of folders that are gone. (SQLite gives the number of a deleted folder to the next new one.) */
export function dropOrphanNotes(db: Db): void {
  const del = db.prepare(
    `DELETE FROM kv WHERE substr(k, 1, length(@name)) = @name
        AND CAST(substr(k, length(@name) + 1) AS INTEGER) NOT IN (SELECT id FROM folder)`,
  );
  for (const n of NAMES) del.run({ name: `${n}:` });
  // (`marks_wait_at:<account id>:<path>`: of a folder that is not here at the moment.)
  db.prepare(`DELETE FROM kv WHERE k >= 'marks_wait_at:' AND k < 'marks_wait_at;' AND NOT EXISTS (SELECT 1 FROM account a WHERE instr(k, ':' || a.id || ':') > 0)`).run();
}

export const readFolderNote = <T>(db: Db, name: string, folderId: number): T | null => readNote<T>(db, `${name}:${folderId}`);

export function readNote<T>(db: Db, k: string): T | null {
  const v = db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(k) as string | undefined;
  if (v === undefined) return null;
  try {
    const n = JSON.parse(v) as T | null;
    return typeof n === 'object' ? n : null;
  } catch {
    return null;
  }
}

/** Null: forget it. */
export const writeFolderNote = (db: Db, name: string, folderId: number, note: object | null): void =>
  writeNote(db, `${name}:${folderId}`, note);

export function writeNote(db: Db, k: string, note: object | null): void {
  if (note === null) db.prepare('DELETE FROM kv WHERE k = ?').run(k);
  else db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(note));
}
