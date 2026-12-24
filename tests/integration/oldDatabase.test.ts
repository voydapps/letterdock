// The update: files that the real code of an older version wrote (tests/fixtures/oldDatabase.make.ts) are opened by this one.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { CleanupLogRes, ComposeDraft, FolderCounts, ListMessagesRes, RuleActivityItem, ScheduledCount, ScheduledItem, SnoozeCount, SnoozedItem } from '../../src/shared/ipc';
import { LATEST_VERSION } from '../../src/engine/db/migrations';
import { openMailDatabase } from '../../src/engine/db/open';
import { nullLogger } from '../../src/engine/logger';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

interface Old {
  version: string;
  now: number;
  account: string;
  password: string;
  /** The highest message id that version gave: the mail is gone, only the list of what rules did still has the id. */
  highest: number;
  boxes: Record<'INBOX' | 'Projects' | 'Trash', { uidnext: number; messages: { raw: string; flags: string[]; internaldate: string }[] }>;
  files: Record<string, string>;
}

let server: FakeImapServer | null = null;
let h: Harness | null = null;
let dir = '';
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
  h = server = null;
});

async function boot(version: string) {
  const old = JSON.parse(gunzipSync(readFileSync(join(import.meta.dirname, `../fixtures/old-${version}.json.gz`))).toString()) as Old;
  const box = (p: keyof Old['boxes']) => old.boxes[p].messages.map((m) => ({ raw: m.raw, flags: m.flags.filter((f) => f !== '\\Recent'), internaldate: new Date(m.internaldate) }));
  server = await startFakeImap({ inbox: box('INBOX'), folders: { Projects: box('Projects'), Trash: box('Trash') } });
  for (const [p, b] of Object.entries(old.boxes)) server.mailbox(p).uidnext = b.uidnext;
  dir = mkdtempSync(join(tmpdir(), 'ld-update-'));
  for (const [name, data] of Object.entries(old.files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), Buffer.from(data, 'base64'));
  }
  const dbFile = join(dir, 'mail.db');
  const raw = new Database(dbFile);
  raw.prepare("UPDATE scheduled_send SET raw_path = replace(raw_path, '{DATA}', ?)").run(dir);
  raw.prepare('UPDATE account SET imap_host = ?, imap_port = ?, smtp_host = ?').run(server.host, server.port, server.host);
  raw.close();
  openMailDatabase({ dataDir: dir, log: nullLogger(), now: () => old.now }).db.close(); // as the app does it: a backup, then the update

  const from = Date.now();
  h = await createHarness(server, { dbFile, dataDir: dir, secrets: new Map([[old.account, old.password]]), now: () => old.now + (Date.now() - from), online: false });
  h.engine.start?.();
  return { old, acc: old.account, db: h.engine.ctx.db };
}
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const subjectOf = (raw: unknown) => /Subject: (.*)\r?\n/.exec(String(raw))![1]!;
const on = (path: string) => server!.mailbox(path).messages.map((m) => subjectOf(m.raw)).sort();
const here = (acc: string, path: string) => h!.folderMessages(h!.folderByPath(acc, path).id).map((m) => m.subject).sort();

/** What the user sees of pins, snoozes and planned mail, and every number beside a folder against the mail in it. */
async function lists(acc: string) {
  const { db, folders } = h!.engine.ctx;
  const { perFolder, unifiedInboxUnread } = await call<FolderCounts>('folders.counts');
  const count = (id: number, more = '') =>
    db.prepare(`SELECT count(*) FROM message WHERE folder_id = ? AND flag_deleted = 0 AND snoozed_until IS NULL ${more}`).pluck().get(id) as number;
  const mine = perFolder.filter((f) => folders.row(f.folderId)?.account_id === acc);
  expect(mine.length).toBeGreaterThanOrEqual(4);
  expect(mine.map((f) => [f.folderId, f.unread, f.total])).toEqual(mine.map((f) => [f.folderId, count(f.folderId, 'AND flag_seen = 0'), count(f.folderId)]));
  const inbox = h!.folderByPath(acc, 'INBOX').id;
  expect(unifiedInboxUnread).toBe(count(inbox, 'AND flag_seen = 0'));
  return {
    unread: unifiedInboxUnread,
    pinned: (await call<ListMessagesRes>('messages.list', { scope: { kind: 'folder', folderId: inbox }, cursor: null, limit: 50 })).pinned?.map((m) => m.subject),
    snoozed: (await call<SnoozedItem[]>('snooze.list', {})).map((s) => s.header.subject),
    snoozeCount: (await call<SnoozeCount>('snooze.count')).total,
    planned: await call<ScheduledCount>('scheduled.count'),
  };
}
const SEEN = { pinned: ['Pinned'], snoozed: ['Snoozed'], snoozeCount: 1, planned: { total: 1, scheduled: 1, held: 0 } };

describe.each(['0.7.0', '0.8.0'])('the data of %s', (version) => {
  const news = version === '0.7.0' ? [] : ['News 1', 'News 2'];

  it('everything is there, offline', async () => {
    const { acc, db } = await boot(version);
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_VERSION);
    expect([db.pragma('integrity_check', { simple: true }), db.pragma('foreign_key_check')]).toEqual(['ok', []]);
    expect(h!.engine.actions.count(acc)).toBe(3 + news.length);
    const seen = await lists(acc);
    expect(seen).toMatchObject(SEEN);
    expect(seen.unread).toBe(news.length > 0 ? 3 : 5); // (the number that the old version showed: "Pinned", "Starred offline", "Question", and the news)
    expect(here(acc, 'INBOX')).toEqual(['Question', 'Starred offline', ...(news.length > 0 ? [] : ['News 1', 'News 2'])].sort());
    expect([here(acc, 'Projects'), here(acc, 'Trash')]).toEqual([['In Projects', 'Moved offline'], news]);

    const draftId = db.prepare("SELECT draft_id FROM draft_state WHERE content_json LIKE '%Unsent draft%'").pluck().get() as string;
    const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: h!.folderMessages(h!.folderByRole(acc, 'drafts').id)[0]!.id });
    expect(d).toMatchObject({ draftId, subject: 'Unsent draft', html: expect.stringContaining('Text of Unsent draft') as string });
    expect(await call<ScheduledItem[]>('scheduled.list', {})).toMatchObject([{ id: 1, subject: 'Planned mail', status: 'scheduled' }]);
    expect(await call('rules.list')).toMatchObject([{ name: 'Read it', enabled: true }]);
    expect((await call<RuleActivityItem[]>('rulesActivity.list')).every((a) => !a.canUndo)).toBe(true); // that mail is gone
    expect((await call<CleanupLogRes>('cleanupLog.list', {})).items).toMatchObject(news.length > 0 ? [{ count: 2, undone: false }] : []);
  });

  it('no id comes a second time', async () => {
    const { acc, db, old } = await boot(version);
    const top = (t: string) => db.prepare(`SELECT max(id) FROM ${t}`).pluck().get() as number;
    expect(top('message')).toBeLessThan(old.highest);
    const folders = top('folder');
    const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId: acc });
    const req = { draftId: d.draftId, accountId: acc, to: [{ address: 'bob@x.example' }], cc: [], bcc: [], subject: 'New here', html: '<p>x</p>', attachmentTokens: [] };
    await call('compose.saveDraft', req);
    expect(top('message')).toBeGreaterThan(old.highest);
    await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null });
    expect(top('folder')).toBeGreaterThan(folders);
    expect(await call<ScheduledItem>('scheduled.create', { draftId: d.draftId, sendAt: old.now + 90 * 86_400_000, draft: req })).toMatchObject({ id: 2 });
  });

  it('online: what waited is done, once, and the rest stays', async () => {
    const { acc, db, old } = await boot(version);
    await call('system.networkChanged', { online: true });
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    await waitFor('all is sent', async () => {
      await h!.engine.actions.flush(acc);
      return h!.engine.actions.count(acc) === 0;
    });
    expect([on('Projects'), on('Trash')]).toEqual([['In Projects', 'Moved offline'], news]);
    expect(server!.mailbox('INBOX').messages.find((m) => subjectOf(m.raw) === 'Starred offline')!.flags).toContain('\\Flagged');
    await waitFor('the draft is on the server', () => on('Drafts').length === 1);
    expect(on('Drafts')).toEqual(['Unsent draft']);

    server!.deliver('INBOX', { raw: rawMessage({ subject: 'After the update', messageId: '<after@x>' }) });
    await h!.engine.sessions.get(acc).syncFolderById(h!.folderByPath(acc, 'INBOX').id);
    await waitFor('new mail', () => here(acc, 'INBOX').includes('After the update'));
    expect(db.prepare("SELECT id FROM message WHERE subject = 'After the update'").pluck().get()).toBeGreaterThan(old.highest);
    const seen = await lists(acc);
    expect(seen).toMatchObject(SEEN);
    expect(seen.unread).toBe(news.length > 0 ? 4 : 6); // and the new one

    if (news.length === 0) return;
    const [entry] = (await call<CleanupLogRes>('cleanupLog.list', {})).items;
    expect(await call('cleanupLog.undo', { id: entry!.id })).toMatchObject({ asked: 2, restored: 2 });
    await waitFor('back', async () => {
      await h!.engine.actions.flush(acc);
      return on('Trash').length === 0;
    });
    expect(on('INBOX')).toEqual(expect.arrayContaining(news));
  });
});
