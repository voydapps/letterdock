// Clean-up jobs, the weekly backup and the health check.
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDir, listBackups, noteRemovedAccount, removedAccounts } from '../../src/engine/db/backup';
import { openDatabase } from '../../src/engine/db/connection';
import { setDamageListener } from '../../src/engine/db/dbErrors';
import { MessageRepo } from '../../src/engine/db/repos/messageRepo';
import { checkDatabase, Housekeeping, pruneThreadMids } from '../../src/engine/housekeeping';
import { SWEEP_MIN_AGE_MS, sweepAttachments } from '../../src/engine/messages/attachmentSweep';
import type { EngineContext } from '../../src/engine/context';
import { header, makeAccount, makeCtx } from '../helpers';

const dirs: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  setDamageListener(null);
  for (const c of closers.splice(0)) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ld-house-'));
  dirs.push(d);
  return d;
}
function seeded(now = () => 1_700_000_000_000) {
  const { ctx, db } = makeCtx(now);
  ctx.dataDir = tempDir();
  ctx.accounts.insert(makeAccount(), 1);
  db.prepare("INSERT INTO folder (id, account_id, path, name, role) VALUES (1,'acc-1','INBOX','Inbox','inbox')").run();
  return { ctx, db };
}
const old = new Date(Date.now() - 3 * SWEEP_MIN_AGE_MS);
/** A file that looks a few days old. (Its creation time cannot be changed: the test moves the clock instead.) */
function put(path: string, when: Date | null = old): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'x');
  if (when) utimesSync(path, when, when);
  return path;
}

describe('attachment files of mail that is gone', () => {
  it('are deleted; files in use, new files and everything outside the folder stay', async () => {
    const { ctx, db } = seeded();
    const { added } = ctx.messages.upsertHeaders([1, 2, 3].map((uid) => header({ folderId: 1, uid })));
    const [a, b] = added as [number, number, number];
    const root = join(ctx.dataDir, 'attachments');
    const used = put(join(root, 'acc-1', String(a), '0_Photo.png'));
    const left = put(join(root, 'acc-1', String(a), '1_old.png')); // of an earlier message with this number
    const evicted = put(join(root, 'acc-1', String(b), '0_doc.pdf'));
    const gone = put(join(root, 'acc-1', '99999', '0_doc.pdf'));
    const noAccount = put(join(root, 'acc-gone', '5', '0_doc.pdf'));
    const otherAccount = put(join(root, 'acc-gone', String(a), '0_Photo.png'));
    const foreign = put(join(root, 'acc-1', 'notes', 'mine.txt'));
    const draft = put(join(ctx.dataDir, 'compose', 'uuid', 'picked.pdf'));
    const unsent = put(join(ctx.dataDir, 'outbox', '3.eml'));
    ctx.messages.saveBody(a, {
      text: 't', html: null, snippet: '', ftsBodyText: '',
      attachments: [{ partId: '0', filename: 'Photo.png', contentType: 'image/png', size: 1, contentId: null, inline: true, cachedPath: used }],
    }, 1);
    // Everything was created just now: nothing may be deleted.
    expect(await sweepAttachments(ctx)).toBe(0);
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * SWEEP_MIN_AGE_MS;
    try {
      expect(await sweepAttachments(ctx)).toBe(5);
    } finally {
      Date.now = realNow;
    }
    for (const f of [used, foreign, draft, unsent]) expect(existsSync(f), f).toBe(true);
    for (const f of [left, evicted, gone, noAccount, otherAccount]) expect(existsSync(f), f).toBe(false);
    expect(readdirSync(root)).toEqual(['acc-1']); // empty folders are gone too
    db.close();
  });
});

describe('Message-IDs of conversations that are gone', () => {
  it('are deleted, the ones of existing and muted conversations stay', async () => {
    const { ctx, db } = seeded();
    ctx.messages.upsertHeaders([header({ folderId: 1, uid: 1, messageId: '<alive@x>', references: '<parent@x>' })]);
    const put = db.prepare("INSERT INTO thread_mid VALUES ('acc-1', ?, ?)");
    for (let i = 0; i < 2500; i++) put.run(`gone${i}@x`, `t:gone${i % 7}`);
    put.run('muted@x', 't:muted');
    db.prepare("INSERT INTO muted_threads VALUES ('acc-1', 't:muted', 1, 1)").run();
    expect(await pruneThreadMids(db)).toBe(2500);
    expect((db.prepare('SELECT mid FROM thread_mid ORDER BY mid').all() as { mid: string }[]).map((r) => r.mid)).toEqual(['<alive@x>', '<parent@x>', 'muted@x']);
    db.close();
  });
});

describe('cache size', () => {
  it('is read from the index, not from the stored bodies', () => {
    const { ctx, db } = seeded();
    const { added } = ctx.messages.upsertHeaders([1, 2].map((uid) => header({ folderId: 1, uid })));
    for (const id of added) ctx.messages.saveBody(id, { text: 'abc', html: 'abcd', rawZ: Buffer.alloc(10), snippet: '', attachments: [], ftsBodyText: '' }, 1);
    expect(ctx.messages.bodyCacheBytes()).toBe(34);
    const plan = (sql: string) => JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all());
    expect(plan('SELECT COALESCE(SUM(size_bytes + raw_bytes),0) AS n FROM body')).toContain('COVERING INDEX idx_body_cache');
    expect(ctx.messages.cachedBodiesOldestFirst(1)).toEqual([{ id: added[0], accountId: 'acc-1', bytes: 17 }]);
    db.close();
  });
});

describe('Housekeeping', () => {
  function withFile() {
    let t = new Date(2026, 11, 1).getTime();
    const { ctx: base } = makeCtx();
    base.db.close();
    const dataDir = tempDir();
    const dbFile = join(dataDir, 'mail.db');
    const db = openDatabase(dbFile);
    closers.push(() => db.open && db.close());
    const ctx = { ...base, db, dataDir, now: () => t, messages: new MessageRepo(db) } as EngineContext;
    db.prepare("INSERT INTO account (id, email, display_name, provider, auth_type, imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security, username, created_at) VALUES ('acc-1','a@b.c','A','generic','password','h',1,'ssl','h',1,'ssl','u',1)").run();
    const hk = new Housekeeping(ctx, { dbFile });
    return { hk, db, dataDir, dbFile, ctx, later: (ms: number) => (t += ms) };
  }
  const DAY = 86_400_000;

  it('makes a backup about once a week, only in a quiet moment', async () => {
    const x = withFile();
    x.hk.start();
    await x.hk.runDue();
    // The user is busy, and has been for less than two days: wait. (No backup at all yet = overdue.)
    expect(listBackups(x.dataDir)).toHaveLength(1);
    x.later(8 * DAY);
    x.hk.touch();
    await x.hk.runDue();
    expect(listBackups(x.dataDir)).toHaveLength(1);
    x.later(2 * 60_000);
    await x.hk.runDue();
    expect(listBackups(x.dataDir)).toHaveLength(2);
    x.later(3 * DAY);
    await x.hk.runDue();
    expect(listBackups(x.dataDir)).toHaveLength(2);
    await x.hk.stop();
  });

  it('replaces the backups after an account was removed', async () => {
    const x = withFile();
    x.hk.start();
    await x.hk.runDue();
    x.later(5000);
    x.hk.accountRemoved();
    await x.hk.runDue();
    const b = listBackups(x.dataDir);
    expect(b).toHaveLength(1);
    expect(b[0]!.at).toBe(x.ctx.now());
    await x.hk.stop();
  });

  it('a removal that was refused: the account is not noted as removed any more, the others are', async () => {
    const x = withFile();
    await x.hk.runDue();
    const { dataDir } = x.ctx;
    const note = join(backupDir(dataDir), 'removed-accounts.json');
    x.hk.accountRemoving('acc-1');
    expect(removedAccounts(dataDir)).toEqual(['acc-1']);
    x.hk.accountStays('acc-1');
    expect(existsSync(note)).toBe(false);
    noteRemovedAccount(dataDir, 'acc-gone');
    x.hk.accountRemoving('acc-1');
    x.hk.accountStays('acc-1');
    expect(removedAccounts(dataDir)).toEqual(['acc-gone']);
    // The note cannot be written: it keeps the names it has, and new backups end it.
    mkdirSync(`${note}.tmp`);
    x.hk.accountRemoving('acc-2');
    expect(removedAccounts(dataDir)).toEqual(['acc-gone']);
    rmSync(`${note}.tmp`, { recursive: true });
    x.hk.accountRemoving('acc-1');
    mkdirSync(`${note}.tmp`);
    x.hk.accountStays('acc-1');
    expect(removedAccounts(dataDir)).toEqual(['acc-gone', 'acc-1']);
    x.later(1000);
    await x.hk.runDue();
    expect(existsSync(note)).toBe(false);
    expect(listBackups(dataDir)).toHaveLength(1);
  });

  it('the app stopped between the note and the removal: at the next start the account is there, so the note is wrong', async () => {
    const x = withFile();
    await x.hk.runDue();
    noteRemovedAccount(x.ctx.dataDir, 'acc-gone');
    x.hk.accountRemoving('acc-1');
    x.hk.start();
    expect(removedAccounts(x.ctx.dataDir)).toEqual(['acc-gone']);
    await x.hk.stop();
  });

  it('... also when the app is closed right after the removal', async () => {
    const x = withFile();
    x.hk.start();
    await x.hk.runDue();
    x.hk.accountRemoving('acc-2');
    await x.hk.stop();
    x.later(60_000);
    const again = new Housekeeping(x.ctx, { dbFile: x.dbFile });
    again.start();
    await again.runDue();
    const b = listBackups(x.dataDir);
    expect(b).toHaveLength(1);
    expect(b[0]!.at).toBe(x.ctx.now());
    x.later(60_000);
    await again.runDue(); // done: not again and again
    expect(listBackups(x.dataDir)[0]!.at).toBe(b[0]!.at);
    await again.stop();
  });

  it('checks the database sooner after the app was killed, and reports damage', async () => {
    const x = withFile();
    x.hk.start();
    x.later(10 * 60_000);
    await x.hk.runDue();
    const note = (k: string) => (x.db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string }).v;
    const first = note('hk.check');
    expect(note('hk.clean_exit')).toBe('0');
    // The app was killed (no stop()). Two days later the check runs again; after a normal end it would not.
    x.later(2 * DAY);
    const again = new Housekeeping(x.ctx, { dbFile: x.dbFile });
    again.start();
    x.later(10 * 60_000);
    await again.runDue();
    expect(note('hk.check')).not.toBe(first);
    const second = note('hk.check');
    await again.stop();
    expect(note('hk.clean_exit')).toBe('2');
    x.later(2 * DAY);
    const third = new Housekeeping(x.ctx, { dbFile: x.dbFile });
    third.start();
    x.later(10 * 60_000);
    await third.runDue();
    expect(note('hk.check')).toBe(second);
    await third.stop();

    // Garbage in one page of a table.
    x.db.exec("CREATE TABLE odd (a); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO odd SELECT 'some text ' || i FROM n");
    x.db.pragma('wal_checkpoint(TRUNCATE)');
    const size = x.db.pragma('page_size', { simple: true }) as number;
    const { p } = x.db.prepare("SELECT MAX(pageno) AS p FROM dbstat WHERE name = 'odd' AND pagetype = 'leaf'").get() as { p: number };
    x.db.close();
    const fd = openSync(x.dbFile, 'r+');
    writeSync(fd, Buffer.alloc(size, 0xab), 0, size, (p - 1) * size);
    closeSync(fd);
    const db2 = openDatabase(x.dbFile);
    closers.push(() => db2.close());
    expect(await checkDatabase(db2)).toMatch(/^odd: |malformed/);
    const told: string[] = [];
    setDamageListener((d) => told.push(d));
    x.later(60 * DAY);
    const fourth = new Housekeeping({ ...x.ctx, db: db2, messages: new MessageRepo(db2) } as EngineContext, { dbFile: null });
    await fourth.runDue();
    expect(told).toHaveLength(1);
  });
});
