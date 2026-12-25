// No id of a message, a folder or an attachment is ever given twice (db/ids.ts): also not after a transaction that was taken back, a
// restart, a repair, or an update from a version that did not keep count.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupNow } from '../../src/engine/db/backup';
import type { Db } from '../../src/engine/db/connection';
import { openMailDatabase } from '../../src/engine/db/open';
import { AccountRepo } from '../../src/engine/db/repos/accountRepo';
import { MessageRepo } from '../../src/engine/db/repos/messageRepo';
import { nullLogger } from '../../src/engine/logger';
import { header, makeAccount } from '../helpers';

let dir = '';
let db: Db;
const open = (recovery?: 'repair') => (db = openMailDatabase({ dataDir: dir, log: nullLogger(), ...(recovery ? { recovery } : {}) }).db);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ld-ids-'));
  open();
  new AccountRepo(db).insert(makeAccount(), 1);
  db.prepare("INSERT INTO folder (id, account_id, path, name, role, uidvalidity) VALUES (1, 'acc-1', 'INBOX', 'Inbox', 'inbox', 7)").run();
});
afterEach(() => {
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

let uid = 0;
const add = (m: MessageRepo): number => m.upsertHeaders([header({ folderId: 1, uid: ++uid, messageId: `<${uid}@x>` })]).added[0]!;
/** Many messages in one commit (a commit for each is too slow on a slow disk). The id of the last one. */
const addMany = (m: MessageRepo, count: number): number =>
  db.transaction(() => {
    let id = 0;
    for (let i = 0; i < count; i++) id = add(m);
    return id;
  })();

it('the transaction that moved the number up is taken back: an id that was given after it does not come again', () => {
  const m = new MessageRepo(db);
  addMany(m, 1000); // (the next one moves it up)
  const nothing = new Error('taken back');
  expect(() => db.transaction(() => { for (let i = 0; i < 5; i++) add(m); throw nothing; })()).toThrow(nothing);
  const id = add(m);
  m.deleteById(id);
  expect(add(new MessageRepo(db))).toBeGreaterThan(id); // after a restart
});

it('the number of an attachment that is gone is not given again, also not after a restart', () => {
  const id = add(new MessageRepo(db));
  const store = (parts = 1) => {
    const m = new MessageRepo(db);
    m.saveBody(id, { rawZ: null, text: 'x', html: null, snippet: 'x', ftsBodyText: 'x', incomplete: false, attachments: parts === 0 ? [] : [{ partId: '0', filename: 'a.pdf', contentType: 'application/pdf', size: 1, contentId: null, inline: false }] }, 1);
    return m.attachments(id)[0]?.id ?? 0;
  };
  const first = store();
  new MessageRepo(db).evictBodies([id]);
  expect(store()).toBe(first); // (the same file)
  store(0);
  expect(store()).toBeGreaterThan(first);
});

describe('the count is not in the database, and rows that are gone are still named somewhere', () => {
  /** (table, what to put there): the id 700 of a message that has no row any more. */
  const NAMED: [string, string][] = [
    ['a waiting change', "INSERT INTO pending_op (account_id, kind, payload_json, created_at) VALUES ('acc-1', 'move', '{\"msgId\":3,\"copies\":[{\"id\":700,\"key\":\"k\"}],\"srcFolderId\":70}', 1)"],
    ['a waiting Empty Trash', "INSERT INTO pending_op (account_id, kind, payload_json, created_at) VALUES ('acc-1', 'folderEmpty', '{\"folderId\":70,\"ids\":[4,700,5]}', 1)"],
    ['the undo of a rule', "INSERT INTO rule_activity (rule_name, account_id, ts, summary, undo_json) VALUES ('r', 'acc-1', 1, 's', '[{\"id\":700,\"key\":\"k\",\"fromFolderId\":2,\"movedToFolderId\":70,\"readChanged\":true,\"flagChanged\":false}]')"],
    ['a draft', "INSERT INTO draft_state (draft_id, account_id, mode, message_id, updated_at, source_message_pk, server_folder_id) VALUES ('d', 'acc-1', 'reply', '<d@x>', 1, 700, 70)"],
  ];

  it.each(NAMED)('%s, in a database of an older version', (_what, sql) => {
    db.exec(sql);
    db.exec("DELETE FROM kv WHERE k LIKE 'last_%'");
    expect(add(new MessageRepo(db))).toBeGreaterThan(700);
  });

  it.each(NAMED)('%s, and the database is repaired', (_what, sql) => {
    add(new MessageRepo(db));
    db.exec(sql);
    db.exec("DELETE FROM kv WHERE k LIKE 'last_%'");
    db.close();
    open('repair');
    const saved = (k: string) => Number(db.prepare('SELECT v FROM kv WHERE k = ?').pluck().get(k));
    expect(saved('last_message_id')).toBeGreaterThan(700);
    expect(saved('last_folder_id')).toBeGreaterThan(70);
    expect(saved('last_attachment_id')).toBeGreaterThan(0);
  });
});

it('a repair from an old backup starts far above it: nobody knows what was given since', () => {
  const m = new MessageRepo(db);
  const first = add(m);
  backupNow(db, { dataDir: dir, now: Date.now() - 86_400_000 });
  const last = addMany(m, 2500);
  db.close();
  writeFileSync(join(dir, 'mail.db'), 'garbage garbage');
  open('repair');
  expect(first).toBeLessThan(last);
  expect(add(new MessageRepo(db))).toBeGreaterThan(last);
});
