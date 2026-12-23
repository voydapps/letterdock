// After a repair the engine starts with restored Outbox rows and scheduled mail: nothing may leave by itself.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { backupNow } from '../../src/engine/db/backup';
import { openMailDatabase } from '../../src/engine/db/open';
import { nullLogger } from '../../src/engine/logger';
import type { OutboxItem, ScheduledItem } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer;
let smtp: FakeSmtpServer;
let h: Harness | null = null;
let dir = '';
afterEach(async () => {
  await h?.cleanup().catch(() => undefined);
  h = null;
  await smtp.close();
  await imap.close();
  rmSync(dir, { recursive: true, force: true });
});

it.each(['live file', 'backup'])('unsent and scheduled mail from the %s waits for the user', async (from) => {
  dir = mkdtempSync(join(tmpdir(), 'ld-nosend-'));
  imap = await startFakeImap({ inbox: [] });
  smtp = await startFakeSmtp();
  const opts: HarnessOptions = { dataDir: dir, dbFile: join(dir, 'mail.db'), secrets: new Map(), smtp, settings: { undoSendDelayMs: 1500 } };
  h = await createHarness(imap, opts);
  const acc = await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: 'ssl' } });
  const mail = (draftId: string, subject: string) => ({
    draftId, accountId: acc.id, to: [{ address: 'you@example.com' }], cc: [], bcc: [], subject, html: '<p>Hi</p>', attachmentTokens: [],
  });
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  await h.engine.handle('compose.send', mail('d1', 'Waiting'));
  const later = (await h.engine.handle('scheduled.create', { draftId: 'd2', sendAt: Date.now() + 2500, draft: mail('d2', 'Later') })) as ScheduledItem;
  await h.engine.shutdown();

  if (from === 'backup') {
    const db = new Database(opts.dbFile!);
    backupNow(db, { dataDir: dir, now: Date.now() });
    db.close();
    writeFileSync(opts.dbFile!, 'garbage garbage garbage');
  }
  openMailDatabase({ dataDir: dir, recovery: 'repair', log: nullLogger() }).db.close();
  if (from === 'live file') {
    // The table is whole, so the schedule goes on; take it out here to look at the Outbox alone.
    const db = new Database(opts.dbFile!);
    expect(db.prepare('SELECT status FROM scheduled_send').get()).toEqual({ status: 'scheduled' });
    db.prepare('DELETE FROM scheduled_send').run();
    db.close();
  }
  h = await createHarness(imap, opts);
  h.engine.start();
  await waitFor('online again', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  await new Promise((r) => setTimeout(r, 4000)); // past the undo time and the scheduled time
  expect(smtp.mails).toHaveLength(0);
  const box = (await h.engine.handle('outbox.list', undefined)) as OutboxItem[];
  expect(box).toMatchObject([{ subject: 'Waiting', state: 'failed', maybeSent: true }]);
  if (from === 'backup') {
    expect(await h.engine.handle('scheduled.list', undefined)).toMatchObject([{ id: later.id, status: 'held' }]);
  }
  // The user decides: now it goes out, once.
  await h.engine.handle('outbox.retry', { outboxId: box[0]!.id });
  await waitFor('sent', () => smtp.mails.length === 1);
  await new Promise((r) => setTimeout(r, 500));
  expect(smtp.mails).toHaveLength(1);
}, 60_000);
