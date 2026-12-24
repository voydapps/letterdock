// The disk is full while the app runs: nothing is lost, the user is told, and everything goes on when there is room.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { DISK_FULL_TEXT } from '../../src/shared/errors';
import { backupNow, noteRemovedAccount, removedAccounts } from '../../src/engine/db/backup';
import { Housekeeping } from '../../src/engine/housekeeping';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { fullDiskFrom, noCommit } from '../fakes/fullDisk';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer;
let h: Harness;
let dir: string;
afterEach(async () => {
  await h.cleanup();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The database may not grow any more. Returns the way back. */
function fillDisk(): () => void {
  const db = h.engine.ctx.db;
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true }) as number}`);
  for (const size of [3000, 1]) {
    expect(() => {
      for (let i = 0; i < 100_000; i++) db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(`fill ${size} ${i}`, 'x'.repeat(size));
    }).toThrow(/full/);
  }
  return () => void db.pragma('max_page_count = 1000000');
}

it('new mail cannot be saved: the user is told, mail that is here still opens, and the new mail comes later', async () => {
  dir = mkdtempSync(join(tmpdir(), 'ld-full-'));
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  h = await createHarness(server, { dbFile: join(dir, 'mail.db'), dataDir: dir, connTimings: { recheckMs: [200, 400] } });
  const acc = await h.addAccount();
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('quiet', () => h.engine.sessions.statuses()[0]?.state === 'online');
  const room = fillDisk();
  for (const n of [1, 2, 3]) server.deliver('INBOX', { raw: rawMessage({ subject: `New ${n}`, text: 'text '.repeat(3000) }) });
  await h.engine.handle('sync.all', undefined);
  await waitFor('told', () => h.eventsOfType('disk:full').length > 0, 5000);
  const one = h.inboxMessages(acc.id)[0]!;
  expect(await h.engine.handle('messages.get', { messageId: one.id })).toMatchObject({ text: expect.stringContaining('Hello') });
  const before = h.eventsOfType('disk:room').length;
  room();
  await waitFor('all here', () => h.inboxMessages(acc.id).length === 4, 10_000);
  await waitFor('the notice can go', () => h.eventsOfType('disk:room').length === before + 1);
  await waitFor('announced', () => h.eventsOfType('notify:newMail').length > 0);
});

it('an account cannot be removed: its backups count as good again', async () => {
  dir = mkdtempSync(join(tmpdir(), 'ld-full-'));
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  h = await createHarness(server, { dbFile: join(dir, 'mail.db'), dataDir: dir });
  const acc = await h.addAccount();
  await waitForInboxCursors(h, [acc.id]);
  const { ctx } = h.engine;
  const hk = new Housekeeping(ctx, { dbFile: join(dir, 'mail.db') }); // (the harness opens the database itself: no backups)
  ctx.onAccountRemoving = (id) => hk.accountRemoving(id);
  ctx.onAccountStays = (id) => hk.accountStays(id);
  backupNow(ctx.db, { dataDir: dir, now: Date.now() });
  noteRemovedAccount(dir, 'acc-gone');
  const room = fillDisk();
  await expect(h.engine.handle('accounts.remove', { accountId: acc.id })).rejects.toMatchObject({ appError: { message: DISK_FULL_TEXT } });
  expect(removedAccounts(dir)).toEqual(['acc-gone']);
  room();
  await h.engine.handle('accounts.remove', { accountId: acc.id });
  expect(removedAccounts(dir)).toEqual(['acc-gone', acc.id]);
});

it.each([
  ['the star', { type: 'flag', flagged: true }, 'flag_flagged', '\\Flagged'],
  ['"read"', { type: 'markRead', read: true }, 'flag_seen', '\\Seen'],
] as const)('%s: it is set here and on the server, or the user is told and neither has it', async (_, action, col, flag) => {
  dir = mkdtempSync(join(tmpdir(), 'ld-full-'));
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  h = await createHarness(server);
  const acc = await h.addAccount();
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('quiet', () => h.engine.sessions.statuses()[0]?.state === 'online');
  const { ctx, actions } = h.engine;
  const { id, folderId } = h.inboxMessages(acc.id)[0]!;
  const unread = () => ctx.folders.counts().perFolder.find((f) => f.folderId === folderId)!.unread;
  /** `end` is taken back before the queue can be sent, so only the change itself met the full disk. */
  const change = async (end: () => void) => {
    const res = await h.engine.handle('messages.apply', { messageIds: [id], action }).then(() => 'done', (e: { appError?: { message: string } }) => e.appError?.message);
    end();
    const here = ctx.messages.row(id)![col];
    const waiting = ctx.pendingOps!.count(acc.id);
    await actions.drain();
    const there = server.mailbox('INBOX').messages[0]!.flags.includes(flag);
    return { res, here, waiting, there, unread: unread() };
  };
  const nothing = { res: DISK_FULL_TEXT, here: 0, waiting: 0, there: false, unread: 1 };
  expect(await change(noCommit(ctx.db))).toEqual(nothing);
  for (let from = 1; ; from++) {
    const seen = fullDiskFrom(ctx.db, from);
    const now = await change(seen.room);
    if (seen.count < from) {
      expect(from).toBeGreaterThan(2);
      expect(now).toMatchObject({ res: 'done', here: 1, there: true, unread: col === 'flag_seen' ? 0 : 1 });
      break;
    }
    expect({ from, ...now }).toEqual({ from, ...nothing });
  }
});

it('snooze, and back again: it is done, or the user is told and nothing changed', async () => {
  dir = mkdtempSync(join(tmpdir(), 'ld-full-'));
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  h = await createHarness(server);
  const acc = await h.addAccount();
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('quiet', () => h.engine.sessions.statuses()[0]?.state === 'online');
  const { ctx } = h.engine;
  const { id, folderId } = h.inboxMessages(acc.id)[0]!;
  const until = Date.now() + 3_600_000;
  for (const [channel, req, before, after] of [
    ['snooze.set', { messageIds: [id], until }, { until: null, total: 1 }, { until, total: 0 }],
    ['snooze.clear', { messageIds: [id] }, { until, total: 0 }, { until: null, total: 1 }],
  ] as const) {
    for (let from = 0; ; from++) {
      const seen = from === 0 ? { count: 0, room: noCommit(ctx.db) } : fullDiskFrom(ctx.db, from);
      const res = await h.engine.handle(channel, req).then(() => 'done', (e: { appError?: { message: string } }) => e.appError?.message);
      seen.room();
      const now = { until: ctx.messages.row(id)!.snoozed_until, total: ctx.folders.counts().perFolder.find((f) => f.folderId === folderId)!.total };
      expect({ channel, from, res, ...now }).toEqual({ channel, from, res: res === 'done' ? 'done' : DISK_FULL_TEXT, ...(res === 'done' ? after : before) });
      if (res === 'done') {
        expect(from).toBeGreaterThan(1);
        break;
      }
    }
  }
});
