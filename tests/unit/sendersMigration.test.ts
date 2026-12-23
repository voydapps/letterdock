import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { migrate } from '../../src/engine/db/connection';
import { MIGRATIONS } from '../../src/engine/db/migrations';

it('025: a database of 0.7 keeps what it knew about the numbers of All Mail; other folders stay as they are', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS.filter((m) => m.version < 25));
  db.exec(`INSERT INTO account (id,email,display_name,provider,auth_type,imap_host,imap_port,imap_security,smtp_host,smtp_port,smtp_security,username,created_at)
           VALUES ('a','a@x.com','A','gmail','password','h',993,'ssl','h',465,'ssl','a',1);
           INSERT INTO folder (id,account_id,path,name,role,uidvalidity,uidnext) VALUES
             (1,'a','INBOX','INBOX','inbox',7,20), (2,'a','All Mail','All Mail','all',NULL,NULL), (12,'a','Starred','Starred','flagged',NULL,NULL);
           INSERT INTO kv (k, v) VALUES ('rows_checked:2', '1700000001'), ('rows_checked:1', '99');`);
  migrate(db);
  expect(db.prepare('SELECT id, uidvalidity AS uv, uidnext FROM folder ORDER BY id').all()).toEqual([
    { id: 1, uv: 7, uidnext: 20 },
    { id: 2, uv: 1700000001, uidnext: null },
    { id: 12, uv: null, uidnext: null },
  ]);
  db.close();
});
