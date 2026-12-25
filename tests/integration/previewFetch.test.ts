// The file for a preview (DESIGN-SPEC 3.17): progress, cancel, and every error with its own state. Real engine, fake server.
import type * as FsPromises from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PreviewList } from '../../src/shared/internal';
import { getFile, listFiles, problemOf, type EngineCalls } from '../../src/main/preview/source';
import { MessageService } from '../../src/engine/messages/messageService';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startSlowProxy, type SlowProxy } from '../fakes/slowProxy';

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof FsPromises>();
  return {
    ...real,
    writeFile: async (...a: Parameters<typeof real.writeFile>) => {
      if (!disk.full || !/[\\/]attachments[\\/]/.test(String(a[0]))) return real.writeFile(...a);
      await real.writeFile(a[0], 'half'); // a full disk takes the first part
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
  };
});

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(300_000, 'x')]);
const part = (name: string, data: Buffer) =>
  [`--B`, `Content-Type: application/octet-stream; name="${name}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${name}"`, '', data.toString('base64').replace(/(.{76})/g, '$1\r\n')].join('\r\n');
const mail = (subject: string) =>
  [`From: Alice <a@example.com>`, 'To: Me <me@example.com>', `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${subject}@fake.test>`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="B"', '', '--B', 'Content-Type: text/plain', '', 'See the files.', part('one.pdf', PDF), part('notes.txt', Buffer.from('text')), part('two.png', Buffer.from('not a picture')), '--B--', ''].join('\r\n');

let imap: FakeImapServer;
let proxy: SlowProxy;
let h: Harness;
let engine: EngineCalls;
let messageId: number;
let ids: number[];

beforeEach(async () => {
  disk.full = false;
  imap = await startFakeImap({ inbox: [{ raw: mail('files') }] });
  proxy = await startSlowProxy(imap.port);
  h = await createHarness({ ...imap, port: proxy.port });
  engine = { request: (ch, p) => h.engine.handle(ch, p) as Promise<never> };
  const { id } = await h.addAccount();
  await waitFor('inbox', () => h.inboxMessages(id).length === 1);
  messageId = h.inboxMessages(id)[0]!.id;
  const body = (await h.engine.handle('messages.get', { messageId })) as { attachments: { id: number }[] };
  ids = body.attachments.map((a) => a.id);
  forget();
});
afterEach(async () => {
  proxy.rate = Infinity;
  await h.cleanup();
  await proxy.close();
  await imap.close();
});

/** The mail is no longer on this PC: the file has to come from the server. */
function forget(): void {
  h.engine.ctx.db.prepare('UPDATE body SET raw_z = NULL').run();
}
const files = () => {
  const dir = join(h.engine.ctx.dataDir, 'attachments');
  return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.\w+$/.test(f)) : [];
};
const get = (id: number, signal = new AbortController().signal, onProgress = vi.fn()) => getFile(engine, { attachmentId: id }, { signal, onProgress });
const fails = async (p: Promise<unknown>, online = true) => problemOf(await p.then(() => expect.unreachable(), (e: unknown) => e), online);
/** What the engine still has: files that are held, and downloads. */
let service: { held: Map<string, unknown>; previews: Map<string, unknown> };
const prepare = MessageService.prototype.preparePreview;
vi.spyOn(MessageService.prototype, 'preparePreview').mockImplementation(function (this: MessageService, ...a) {
  service = this as unknown as typeof service;
  return prepare.apply(this, a);
});
const held = () => service.held.size;
const downloads = () => service.previews.size;

it('the list has the files of the mail in their order; nothing is downloaded for it', async () => {
  const before = proxy.moved;
  const list: PreviewList = await listFiles(engine, { attachmentId: ids[2]! });
  expect(list).toMatchObject({ messageId, files: [{ id: ids[0], filename: 'one.pdf', size: PDF.length }, { filename: 'notes.txt' }, { filename: 'two.png' }] });
  expect(proxy.moved).toBe(before);
  expect(files()).toEqual([]);
});

it('the mail is stored again while its file is open: its files get other numbers, and they are found by the mail', async () => {
  const db = h.engine.ctx.db;
  const f = await get(ids[0]!);
  // Another mail came meanwhile, so the numbers are not used again for the same files.
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO attachment (id, message_pk, part_id, filename, size) VALUES (50, 999999, '0', 'other', 1)").run();
  db.pragma('foreign_keys = ON');
  h.engine.ctx.messages.evictBodies([messageId]);
  forget();
  const body = (await h.engine.handle('messages.get', { messageId })) as { attachments: { id: number }[] };
  expect(body.attachments.map((a) => a.id)).not.toContain(ids[0]);
  await expect(listFiles(engine, { attachmentId: ids[0]! })).rejects.toBeTruthy(); // by the old number: nothing
  const list = await listFiles(engine, { attachmentId: ids[0]! }, messageId);
  expect(list).toMatchObject({ messageId, files: [{ filename: 'one.pdf', size: PDF.length }, { filename: 'notes.txt' }, { filename: 'two.png' }] });
  expect(list.files.map((x) => x.id)).toEqual(body.attachments.map((a) => a.id));
  expect(readFileSync(f.path!).equals(PDF)).toBe(true); // the open file is still there
  f.release();
  await expect(listFiles(engine, { attachmentId: 1 }, 999_999)).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
});

it('downloads with progress, holds the file, and lets go of it once', async () => {
  proxy.rate = 10_000;
  const onProgress = vi.fn();
  const f = await get(ids[0]!, undefined, onProgress);
  const seen = onProgress.mock.calls.map(([p]) => p as { received: number; total: number });
  expect(seen.length).toBeGreaterThan(1);
  for (const [i, p] of seen.entries()) {
    expect(p.total).toBe(PDF.length);
    expect(p.received).toBeLessThanOrEqual(PDF.length);
    if (i) expect(p.received).toBeGreaterThanOrEqual(seen[i - 1]!.received);
  }
  expect(f.size).toBe(PDF.length);
  expect(readFileSync(f.path!).equals(PDF)).toBe(true);
  expect(Buffer.from(await f.read(0, 5)).toString()).toBe('%PDF-');
  expect((await f.read(PDF.length - 2, 100)).length).toBe(2);
  expect(Buffer.from(await new Response(f.send() as never).arrayBuffer()).equals(PDF)).toBe(true);
  expect(held()).toBe(1);
  f.release();
  f.release();
  await waitFor('let go', () => held() === 0);
}, 60_000);

it('cancel ends the download at once: no file, no hold, no alarm, and the next one works', async () => {
  proxy.rate = 2000; // (the whole mail would take seconds)
  const stop = new AbortController();
  const onProgress = vi.fn();
  const p = get(ids[0]!, stop.signal, onProgress);
  p.catch(() => undefined);
  await waitFor('it moves', () => onProgress.mock.calls.length > 0);
  const at = performance.now();
  stop.abort();
  await expect(p).rejects.toMatchObject({ appError: { code: 'CANCELLED' } });
  expect(performance.now() - at).toBeLessThan(200);
  proxy.rate = Infinity;
  await waitFor('the engine stopped too', () => downloads() === 0);
  expect(files()).toEqual([]);
  expect(held()).toBe(0);
  expect(h.engine.sessions.statuses()[0]?.state).toBe('online');
  const again = await get(ids[0]!);
  expect(again.size).toBe(PDF.length);
  again.release();
});

it('cancel before the engine began: nothing is kept', async () => {
  const stop = new AbortController();
  const p = get(ids[0]!, stop.signal);
  stop.abort();
  await expect(p).rejects.toMatchObject({ appError: { code: 'CANCELLED' } });
  await waitFor('quiet', () => downloads() === 0);
  expect(held()).toBe(0);
  expect(files()).toEqual([]);
});

it('a mail that was opened is on this PC: its files need no connection', async () => {
  h.engine.ctx.messages.evictBodies([messageId]);
  await h.engine.handle('messages.get', { messageId }); // the user opens it: now it is stored
  await proxy.close();
  const f = await get(ids[0]!);
  expect(f.size).toBe(PDF.length);
  f.release();
});

it('each error has its state', async () => {
  // Disk full: half a file does not stay.
  disk.full = true;
  expect(await fails(get(ids[0]!))).toBe('diskFull');
  expect(files()).toEqual([]);
  disk.full = false;
  expect(held()).toBe(0);
  // The server refuses.
  imap.rejectCommands(['UID FETCH', 'FETCH'], 'Internal error');
  expect(await fails(get(ids[0]!))).toBe('failed');
  expect(await fails(get(ids[0]!), false)).toBe('offline');
  imap.allowCommands();
  // The number means nothing (any more).
  expect(await fails(get(999_999))).toBe('gone');
  expect(await fails(listFiles(engine, { attachmentId: 999_999 }))).toBe('gone');
  expect(held()).toBe(0);
}, 60_000);

it('no network: said within seconds, not "downloading" for ever; and it works when the network is back', async () => {
  // Windows says so.
  await h.engine.handle('system.networkChanged', { online: false });
  let at = performance.now();
  expect(await fails(get(ids[0]!), false)).toBe('offline');
  expect(performance.now() - at).toBeLessThan(3000);
  await h.engine.handle('system.networkChanged', { online: true });
  const f = await get(ids[0]!);
  expect(f.size).toBe(PDF.length);
  f.release();
  await waitFor('let go', () => held() === 0);
  // The server cannot be reached at all.
  h.engine.ctx.db.prepare('UPDATE attachment SET cached_path = NULL').run();
  await proxy.close();
  at = performance.now();
  expect(await fails(get(ids[0]!))).toBe('failed');
  expect(performance.now() - at).toBeLessThan(15_000);
  expect(held()).toBe(0);
}, 60_000);

it('the mail is gone from the server and this PC does not know yet: gone', async () => {
  imap.dropConnections();
  const uid = (h.engine.ctx.db.prepare('SELECT uid FROM message WHERE id = ?').get(messageId) as { uid: number }).uid;
  await h.engine.handle('system.networkChanged', { online: false });
  await imap.expunge('INBOX', uid);
  void h.engine.handle('system.networkChanged', { online: true });
  expect(await fails(get(ids[0]!))).toBe('gone');
  expect(files()).toEqual([]);
  expect(held()).toBe(0);
}, 60_000);
