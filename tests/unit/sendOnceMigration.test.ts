import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../../src/engine/db/connection';
import { MIGRATIONS } from '../../src/engine/db/migrations';
import { addressList, outboxMeta, parseColumn, ruleConditions } from '../../src/engine/db/json';

describe('migration 020 (send once)', () => {
  it('counts a message that an older version was sending as handed over, and nothing else', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS.filter((m) => m.version < 20));
    db.exec(`INSERT INTO account (id,email,display_name,provider,auth_type,imap_host,imap_port,imap_security,smtp_host,smtp_port,smtp_security,username,created_at)
             VALUES ('a','a@x.com','A','generic','password','h',993,'ssl','h',465,'ssl','a',1);
             INSERT INTO outbox (account_id,raw_path,created_at,state) VALUES ('a','1',11,'sending'),('a','2',12,'queued'),('a','3',13,'failed');
             INSERT INTO draft_state (draft_id,account_id,mode,message_id,updated_at) VALUES ('d','a','new','<d@x>',1);`);
    migrate(db);
    expect(db.prepare('SELECT state, data_at, accepted_at, settled, maybe_sent FROM outbox ORDER BY id').all()).toEqual([
      { state: 'sending', data_at: 11, accepted_at: null, settled: 0, maybe_sent: 0 },
      { state: 'queued', data_at: null, accepted_at: null, settled: 0, maybe_sent: 0 },
      { state: 'failed', data_at: null, accepted_at: null, settled: 0, maybe_sent: 0 },
    ]);
    expect(db.prepare('SELECT source_key FROM draft_state').get()).toEqual({ source_key: null });
  });

  it('a message 0.6 tried and queued again may have left with the first try: the user decides', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS.filter((m) => m.version < 20));
    db.exec(`INSERT INTO account (id,email,display_name,provider,auth_type,imap_host,imap_port,imap_security,smtp_host,smtp_port,smtp_security,username,created_at)
             VALUES ('a','a@x.com','A','generic','password','h',993,'ssl','h',465,'ssl','a',1);
             INSERT INTO outbox (account_id,raw_path,created_at,state,attempts,last_error) VALUES
               ('a','1',1,'queued',0,NULL),
               ('a','2',1,'queued',2,'The server took too long to answer.'),
               ('a','3',1,'failed',4,'The server took too long to answer.'),
               ('a','4',1,'failed',4,'Could not reach the mail server. Check the address and your internet connection.'),
               ('a','5',1,'failed',1,'The server did not accept the email address or password.');`);
    migrate(db);
    expect(db.prepare('SELECT raw_path AS p, state, maybe_sent AS m FROM outbox ORDER BY id').all()).toEqual([
      { p: '1', state: 'queued', m: 0 },
      { p: '2', state: 'failed', m: 1 },
      { p: '3', state: 'failed', m: 1 },
      { p: '4', state: 'failed', m: 1 },
      { p: '5', state: 'failed', m: 0 },
    ]);
  });

  it('023 finds draft data without a row in any list', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS.filter((m) => m.version < 23));
    db.exec(`INSERT INTO account (id,email,display_name,provider,auth_type,imap_host,imap_port,imap_security,smtp_host,smtp_port,smtp_security,username,created_at)
             VALUES ('a','a@x.com','A','generic','password','h',993,'ssl','h',465,'ssl','a',1);
             INSERT INTO folder (id,account_id,path,name,role) VALUES (1,'a','Drafts','Drafts','drafts');
             INSERT INTO message (id,account_id,folder_id,uid,subject,date_ms,internal_ms,message_id) VALUES (7,'a',1,1,'d',5,5,'<shown@x>'),(8,'a',1,2,'other',5,5,'<other@x>');
             INSERT INTO draft_state (draft_id,account_id,mode,message_id,content_json,updated_at,server_dirty,local_message_pk) VALUES
               ('shown','a','new','<shown@x>','{}',1,0,7),
               ('gone','a','new','<gone@x>','{}',1,0,99),
               ('reused','a','new','<reused@x>','{}',1,0,8),
               ('waiting','a','new','<waiting@x>','{}',1,1,NULL),
               ('empty','a','new','<empty@x>',NULL,1,0,NULL);`);
    migrate(db);
    expect(db.prepare('SELECT draft_id FROM draft_state WHERE lost = 1 ORDER BY draft_id').all()).toEqual([{ draft_id: 'gone' }, { draft_id: 'reused' }]);
  });
});

describe('parseColumn', () => {
  it('gives null for anything that is not exactly the expected shape', () => {
    for (const bad of [null, undefined, '', 'nope', 'null', '5', '{}', '[1]', '[{"name":"x"}]']) expect(parseColumn(addressList, bad)).toBeNull();
    expect(parseColumn(addressList, '[{"address":"a@x","name":null},{"address":"b@x","name":"B"}]')).toEqual([
      { address: 'a@x' },
      { address: 'b@x', name: 'B' },
    ]);
    expect(parseColumn(outboxMeta, '{"req":{}}')).toBeNull();
  });

  it('one bad condition makes the whole rule unreadable (dropping it would match more mail)', () => {
    expect(parseColumn(ruleConditions, '[{"field":"from","value":"a"},{"field":"size","value":"9"}]')).toBeNull();
    expect(parseColumn(ruleConditions, '[]')).toBeNull();
    expect(parseColumn(ruleConditions, '[{"field":"hasAttachment"}]')).toEqual([{ field: 'hasAttachment' }]);
  });
});
