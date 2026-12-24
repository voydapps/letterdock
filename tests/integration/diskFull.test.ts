// The disk is full while the app runs: nothing is lost, the user is told, and everything goes on when there is room.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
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
  room();
  await waitFor('all here', () => h.inboxMessages(acc.id).length === 4, 10_000);
  await waitFor('announced', () => h.eventsOfType('notify:newMail').length > 0);
});
