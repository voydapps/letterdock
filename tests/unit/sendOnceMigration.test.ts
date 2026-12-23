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
