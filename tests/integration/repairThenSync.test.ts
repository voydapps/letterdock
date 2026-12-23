// The whole way: an engine with a real file, a damaged database, the repair, and the mail coming back.
import { closeSync, mkdtempSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { createEngine, type Engine } from '../../src/engine/engine';
import { setDamageListener } from '../../src/engine/db/dbErrors';
import { nullLogger } from '../../src/engine/logger';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import type { Account, AppEvent, MessageBody, MessageHeader } from '../../src/shared/ipc';
import type { DbRecovery } from '../../src/shared/internal';
import { waitFor } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, TEST_PASSWORD, TEST_USER, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
let engine: Engine | null = null;
let dir = '';
afterEach(async () => {
  setDamageListener(null);
  await engine?.shutdown().catch(() => undefined);
  await server?.close().catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function boot(recovery?: DbRecovery): Engine {
  const events: AppEvent[] = [];
  engine = createEngine({
    dataDir: dir, recovery, send: (e) => events.push(e), log: nullLogger(),
    settings: () => ({ ...DEFAULT_SETTINGS, undoSendDelayMs: 0 }),
    secrets: { getCredential: async () => ({ kind: 'password', password: TEST_PASSWORD }), set: async () => undefined, delete: async () => undefined } as never,
    discoverDeps: { fetchText: async () => null, resolveMx: async () => [] },
    imapTrustedCa: server!.ca, prefetchStartDelayMs: 3_600_000,
  });
  return engine;
}

const inbox = (e: Engine, a: Account): MessageHeader[] => e.ctx.messages.headers(e.ctx.messages.idsForAccount(a.id));

it('pins and snoozes survive the repair, all other mail is downloaded again', async () => {
  dir = mkdtempSync(join(tmpdir(), 'ld-repair-'));
  server = await startFakeImap({
    inbox: Array.from({ length: 40 }, (_, i) => ({ raw: rawMessage({ subject: `Mail ${i + 1}`, messageId: `<m${i + 1}@x>`, from: 'Anna <anna@example.com>' }) })),
  });
  const first = boot();
  first.start();
  const acc = (await first.handle('accounts.add', {
    email: 'me@example.com', displayName: 'Me', authType: 'password', password: TEST_PASSWORD, username: TEST_USER,
    imap: { host: server.host, port: server.port, security: 'ssl' }, smtp: { host: server.host, port: 1, security: 'ssl' },
  })) as Account;
  await waitFor('synced', () => inbox(first, acc).length === 40 && first.ctx.folders.syncState(inbox(first, acc)[0]!.folderId)?.uidnext != null);
  const of = (e: Engine, subject: string) => inbox(e, acc).find((m) => m.subject === subject)!;
  const pinned = of(first, 'Mail 7').id;
  await first.handle('pin.set', { messageIds: [pinned], pinned: true });
  await first.handle('messages.get', { messageId: pinned });
  await first.handle('mute.set', { messageIds: [of(first, 'Mail 9').id], muted: true });
  await first.shutdown();

  // Garbage in the search index: the kind of damage that made the app unusable before.
  const file = join(dir, 'mail.db');
  const db = new Database(file);
  const size = db.pragma('page_size', { simple: true }) as number;
  const pages = db.prepare("SELECT pageno AS p FROM dbstat WHERE name LIKE 'message_fts%' OR name = 'thread_mid'").all() as { p: number }[];
  db.close();
  const fd = openSync(file, 'r+');
  for (const { p } of pages) writeSync(fd, Buffer.alloc(size, 0xcd), 0, size, (p - 1) * size);
  closeSync(fd);

  // Damage that shows up while the app runs is reported.
  const told: string[] = [];
  setDamageListener((d) => told.push(d));
  const broken = boot();
  await expect(broken.handle('search.local', { query: 'mail' })).rejects.toThrow();
  expect(told.length).toBeGreaterThan(0);
  setDamageListener(null);
  broken.ctx.db.close();

  const again = boot('repair');
  expect(again.repaired).toMatchObject({ accounts: 1, marked: 1 });
  expect(inbox(again, acc).map((m) => m.subject)).toEqual(['Mail 7']);
  again.start();
  await waitFor('downloaded again', () => inbox(again, acc).length === 40);
  expect(of(again, 'Mail 7').id).toBe(pinned);
  expect(again.ctx.messages.row(pinned)!.pinned_at).not.toBeNull();
  await waitFor('muted again', () => again.ctx.messages.row(of(again, 'Mail 9').id)?.muted === 1);
  expect(new Set(inbox(again, acc).map((m) => m.subject)).size).toBe(40); // nothing twice
  const body = (await again.handle('messages.get', { messageId: pinned })) as MessageBody;
  expect(body.text ?? body.html).toBeTruthy();
  const hits = (await again.handle('search.local', { query: 'Mail' })) as { items: unknown[] };
  expect(hits.items.length).toBeGreaterThan(30);
  await again.shutdown();
  // A normal start afterwards; the damaged file is still there.
  expect(boot().repaired).toBeUndefined();
  expect(readdirSync(join(dir, 'damaged'))).toHaveLength(1);
}, 60_000);
