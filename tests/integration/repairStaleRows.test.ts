// Rows that a repair carried over describe the past. After the first sync each one is a mail that is really in
// that folder on the server, with its pin and snooze, or it is gone. Nothing is decided without an answer.
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { backupNow } from '../../src/engine/db/backup';
import { openMailDatabase } from '../../src/engine/db/open';
import { nullLogger } from '../../src/engine/logger';
import { KNOWN_PROVIDERS } from '../../src/shared/providers';
import type { ComposeDraft, ListConversationsRes, MessageBody, MessageHeader, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { PLUGINS_NO_CONDSTORE, rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';

const DAY = 86_400_000;
let imap: FakeImapServer | null = null;
let h: Harness;
let opts: HarnessOptions;
let dir = '';
let acc = '';
const providers = KNOWN_PROVIDERS.length;

afterEach(async () => {
  await h?.cleanup().catch(() => undefined);
  await imap?.close().catch(() => undefined);
  imap = null;
  KNOWN_PROVIDERS.length = providers;
  if (dir) await rm(dir, { recursive: true, force: true });
});

const call = <T>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const quiet = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const db = () => h.engine.ctx.db;
const roleId = (role: string) => h.folderByRole(acc, role).id;
const rows = (role = 'drafts'): MessageHeader[] => h.folderMessages(roleId(role));
const bodies = (name = 'Drafts') => imap!.mailbox(name).messages.map((m) => /TEXT-[A-Z0-9]+/.exec(String(m.raw))?.[0]).sort();
const uidOf = (box: string, subject: string) => imap!.mailbox(box).messages.find((m) => String(m.raw).includes(`Subject: ${subject}\r\n`))!.uid;
const real = (folderId: number): { total: number; unread: number } =>
  db().prepare('SELECT COUNT(*) AS total, COALESCE(SUM(flag_seen = 0), 0) AS unread FROM message WHERE folder_id = ? AND snoozed_until IS NULL').get(folderId) as { total: number; unread: number };
const counted = (folderId: number) => db().prepare('SELECT total_count AS total, unread_count AS unread FROM folder WHERE id = ?').get(folderId);

/** Every folder has finished a sync since the start. */
const synced = () =>
  waitFor('all folders synced', () =>
    (db().prepare('SELECT COUNT(*) AS n FROM folder WHERE uidnext IS NULL').get() as { n: number }).n === 0 &&
    h.engine.sessions.statuses()[0]?.state === 'online',
  );

async function boot(o: FakeImapOptions = {}, over: HarnessOptions = {}): Promise<void> {
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'Hello', messageId: '<hello@x>' }) }], ...o });
  dir = await mkdtemp(join(tmpdir(), 'letterdock-stale-'));
  opts = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map(), ...over };
  await start();
  acc = (await h.addAccount()).id;
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(acc, 'drafts'));
}
async function start(over: HarnessOptions = {}): Promise<void> {
  h = await createHarness(imap!, { ...opts, ...over });
  h.engine.ctx.draftPushDelayMs = 0;
  h.engine.ctx.draftRetryMs = 100;
}

/** Closes the app and makes a backup of what it has now. `change` runs on the database before that. */
async function closeWithBackup(change = ''): Promise<void> {
  await h.engine.shutdown();
  const d = new Database(opts.dbFile!);
  if (change) d.exec(change);
  backupNow(d, { dataDir: dir, now: Date.now() });
  d.close();
}
/** The database is unreadable: the app is repaired from the newest backup and started. */
async function repairAndStart(over: HarnessOptions = {}): Promise<void> {
  await h.engine.shutdown();
  for (const s of ['-wal', '-shm']) await rm(opts.dbFile! + s, { force: true });
  writeFileSync(opts.dbFile!, 'garbage garbage garbage');
  openMailDatabase({ dataDir: dir, recovery: 'repair', log: nullLogger() }).db.close();
  await start(over);
  h.engine.start();
}

async function newReq(text: string): Promise<SendReq> {
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId: acc });
  return { draftId: d.draftId, accountId: acc, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject: 'Subject', html: `<p>${text}</p>`, attachmentTokens: [] };
}
async function save(req: SendReq, text: string): Promise<SendReq> {
  const next = { ...req, html: `<p>${text}</p>` };
  await call('compose.saveDraft', next);
  await waitFor(`${text} uploaded`, () => bodies().includes(text) && rows().every((m) => m.draftSync === 'saved'));
  await h.engine.compose.drain();
  await quiet(100);
  return next;
}
const drafts = async () => (await call<ListConversationsRes>('conversations.list', { scope: { kind: 'folder', folderId: roleId('drafts') }, cursor: null, limit: 50 })).items;
const pin = (id: number) => call('pin.set', { messageIds: [id], pinned: true });
const bySubject = (subject: string, role = 'inbox') => rows(role).concat(pinnedOf(role)).find((m) => m.subject === subject);
const pinnedOf = (role: string) =>
  h.engine.ctx.messages.headers((db().prepare('SELECT id FROM message WHERE folder_id = ? AND pinned_at IS NOT NULL').all(roleId(role)) as { id: number }[]).map((r) => r.id));

describe('drafts after a repair from an older backup', () => {
  it('a draft that was changed since the backup is there once, with the new text, also in the grouped view', async () => {
    await boot();
    await synced();
    const req = await save(await newReq('TEXT-OLD'), 'TEXT-OLD');
    await closeWithBackup();
    await start();
    h.engine.start();
    await synced();
    await save(req, 'TEXT-NEW');
    await repairAndStart();
    await synced();
    await waitFor('new text listed', () => rows()[0]?.snippet.includes('TEXT-NEW'));
    for (let round = 0; round < 2; round++) {
      expect(rows().map((m) => m.snippet)).toEqual(['TEXT-NEW']);
      const list = await drafts();
      expect(list.map((c) => c.latest.snippet)).toEqual(['TEXT-NEW']);
      expect(list[0]!.folderMessageIds).toHaveLength(1);
      expect(counted(roleId('drafts'))).toEqual({ total: 1, unread: 0 });
      expect((await call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: rows()[0]!.id })).html).toContain('TEXT-NEW');
      if (round > 0) break;
      await h.engine.shutdown();
      await start();
      h.engine.start();
      await synced();
    }
    expect(bodies()).toEqual(['TEXT-NEW']);
  });

  it('a draft that was sent or deleted since the backup is gone', async () => {
    await boot();
    await synced();
    await save(await newReq('TEXT-OLD'), 'TEXT-OLD');
    await closeWithBackup();
    await imap!.expunge('Drafts', imap!.mailbox('Drafts').messages[0]!.uid);
    await repairAndStart();
    await synced();
    await quiet();
    expect(rows()).toEqual([]);
    expect(await drafts()).toEqual([]);
    expect(counted(roleId('drafts'))).toEqual({ total: 0, unread: 0 });
    expect(bodies()).toEqual([]);
  });

  /** The backup has text that was not uploaded: it comes back as a draft of its own. */
  const withUnsaved = async () => {
    await boot();
    await synced();
    await save(await newReq('TEXT-SERVER'), 'TEXT-SERVER');
    await closeWithBackup("UPDATE draft_state SET server_dirty = 1, content_json = json_set(content_json, '$.html', '<p>TEXT-BACKUP</p>')");
    await repairAndStart();
    await synced();
    await waitFor('both on the server', () => bodies().join() === 'TEXT-BACKUP,TEXT-SERVER');
    await waitFor('both listed', () => rows().length === 2 && rows().every((m) => m.draftSync === 'saved'));
    await h.engine.compose.drain();
  };
  const settled = async (n: number) => {
    await synced();
    await waitFor('nothing waits', () => (db().prepare('SELECT COUNT(*) AS n FROM draft_state WHERE server_dirty = 1').get() as { n: number }).n === 0);
    await h.engine.compose.drain();
    await quiet();
    expect(rows()).toHaveLength(n);
    expect(counted(roleId('drafts'))).toEqual({ total: n, unread: 0 });
  };

  it('a second and a third repair from the same backup make no more copies', async () => {
    await withUnsaved();
    for (let i = 0; i < 2; i++) {
      await repairAndStart();
      await settled(2);
      expect(bodies()).toEqual(['TEXT-BACKUP', 'TEXT-SERVER']);
    }
  });

  it.each(['sync first', 'upload first'])('the restored draft was changed before the second repair: the change stays (%s)', async (order) => {
    await withUnsaved();
    const row = rows().find((m) => m.snippet.includes('BACKUP'))!;
    const open = await call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: row.id });
    await call('compose.saveDraft', { draftId: open.draftId, accountId: acc, to: open.to, cc: [], bcc: [], subject: 'Subject', html: '<p>TEXT-EDITED</p>', attachmentTokens: [] });
    await waitFor('edited on the server', () => bodies().join() === 'TEXT-EDITED,TEXT-SERVER');
    await h.engine.compose.drain();
    // Holds the other side: the look for the draft on the server, or the list of the Drafts folder.
    const isLook = (p: { attributes?: { value?: unknown }[] }) => JSON.stringify(p.attributes ?? []).toLowerCase().includes('message-id');
    const held = imap!.holdCommands(['UID SEARCH'], (p) => (order === 'sync first') === isLook(p) && imap!.mailbox('Drafts').messages.length > 0);
    await repairAndStart();
    await waitFor('held', () => held.held() > 0);
    // Whoever comes first recognises the copy, without the other.
    await waitFor('recognised', () => (db().prepare('SELECT COUNT(*) AS n FROM draft_state').get() as { n: number }).n === 0, 8000);
    held.release();
    await settled(2);
    expect(bodies()).toEqual(['TEXT-EDITED', 'TEXT-SERVER']);
    expect(rows().map((m) => m.snippet).sort()).toEqual(['TEXT-EDITED', 'TEXT-SERVER']);
  });

  it('typing in the restored draft before the server was asked makes a draft of its own', async () => {
    await withUnsaved();
    const row = rows().find((m) => m.snippet.includes('BACKUP'))!;
    const open = await call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: row.id });
    const content = { accountId: acc, to: open.to, cc: [], bcc: [], subject: 'Subject', attachmentTokens: [] };
    await call('compose.saveDraft', { ...content, draftId: open.draftId, html: '<p>TEXT-EDITED</p>' });
    await waitFor('edited on the server', () => bodies().join() === 'TEXT-EDITED,TEXT-SERVER');
    await h.engine.compose.drain();
    await repairAndStart({ online: false });
    const again = await call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: rows().find((m) => m.snippet.includes('BACKUP'))!.id });
    await call('compose.saveDraft', { ...content, draftId: again.draftId, html: '<p>TEXT-MINE</p>' });
    await h.engine.shutdown();
    await start();
    h.engine.start();
    await waitFor('all three', () => bodies().length === 3);
    await settled(3);
    expect(bodies()).toEqual(['TEXT-EDITED', 'TEXT-MINE', 'TEXT-SERVER']);
  });

  it('throwing the restored draft away before the server was asked deletes nothing newer', async () => {
    await withUnsaved();
    await repairAndStart({ online: false });
    const row = rows().find((m) => m.snippet.includes('BACKUP'))!;
    const open = await call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: row.id });
    await call('compose.discard', { draftId: open.draftId });
    await h.engine.shutdown();
    await start();
    h.engine.start();
    await settled(2);
    expect(bodies()).toEqual(['TEXT-BACKUP', 'TEXT-SERVER']);
  });
});

describe('pinned and snoozed mail after a repair', () => {
  /** An old mail below the downloaded range, pinned; the backup is made. Returns its row id. */
  const old = (subject: string, days = 90) => ({ raw: rawMessage({ subject, messageId: `<${subject}@x>`, date: new Date(Date.now() - days * DAY) }), internaldate: new Date(Date.now() - days * DAY), flags: ['\\Seen'] });
  const fresh = (i: number) => ({ raw: rawMessage({ subject: `Fresh${i}`, messageId: `<f${i}@x>` }) });
  async function pinnedOld(o: FakeImapOptions = {}): Promise<number> {
    await boot({ inbox: [old('Older'), old('Oldest'), old('Third'), ...[1, 2, 3].map(fresh)], ...o });
    await synced();
    await call('sync.loadOlder', { scope: { kind: 'folder', folderId: roleId('inbox') } });
    await waitFor('older mail', () => bySubject('Older'));
    const id = bySubject('Older')!.id;
    await pin(id);
    await closeWithBackup();
    return id;
  }
  const consistent = () => expect(counted(roleId('inbox'))).toEqual(real(roleId('inbox')));

  it.each([['with CONDSTORE', undefined], ['without', PLUGINS_NO_CONDSTORE]])(
    'one that still exists below the downloaded range stays, and later changes are noticed (%s)',
    async (_n, plugins) => {
      const id = await pinnedOld({ plugins });
      await repairAndStart();
      await synced();
      expect(h.engine.ctx.messages.row(id)).toMatchObject({ subject: 'Older', uid: uidOf('INBOX', 'Older'), flag_seen: 1 });
      expect(h.engine.ctx.messages.row(id)!.pinned_at).not.toBeNull();
      expect(bySubject('Oldest')).toBeUndefined();
      expect(h.engine.ctx.folders.syncState(roleId('inbox'))!.oldestSyncedUid).toBeGreaterThan(uidOf('INBOX', 'Older'));
      consistent();
      await imap!.setFlags('INBOX', uidOf('INBOX', 'Older'), { remove: ['\\Seen'] });
      await call('sync.folder', { folderId: roleId('inbox') });
      await waitFor('unread', () => h.engine.ctx.messages.row(id)?.flag_seen === 0);
      await waitFor('counted', () => JSON.stringify(counted(roleId('inbox'))) === JSON.stringify(real(roleId('inbox'))));
      await imap!.expunge('INBOX', uidOf('INBOX', 'Older'));
      await call('sync.folder', { folderId: roleId('inbox') });
      await waitFor('gone', () => h.engine.ctx.messages.row(id) === null);
      expect(pinnedOf('inbox')).toEqual([]);
    },
  );

  it('one that was deleted meanwhile is gone; the counts are right', async () => {
    const id = await pinnedOld();
    await imap!.expunge('INBOX', uidOf('INBOX', 'Older'));
    await repairAndStart();
    await synced();
    expect(h.engine.ctx.messages.row(id)?.subject).not.toBe('Older');
    expect(pinnedOf('inbox')).toEqual([]);
    expect(counted(roleId('inbox'))).toEqual({ total: 3, unread: 3 });
    // The lists on the screen are told.
    await waitFor('told', () => h.eventsOfType('messages:changed').some((e) => e.removed.includes(id)));
  });

  it('the server numbered the folder again: the pin and the snooze follow their mail, no other mail gets them', async () => {
    const id = await pinnedOld();
    await start();
    const snoozed = bySubject('Third')!.id;
    db().prepare('UPDATE message SET snoozed_until = ? WHERE id = ?').run(Date.now() + 5 * DAY, snoozed);
    await closeWithBackup();
    imap!.resetMailbox('INBOX', [old('Third'), old('Oldest'), old('Older'), ...[1, 2, 3].map(fresh)]); // 1 and 3 changed places
    await repairAndStart();
    await synced();
    expect(h.engine.ctx.messages.row(id)).toMatchObject({ subject: 'Older', uid: 3, snoozed_until: null });
    expect(h.engine.ctx.messages.row(snoozed)).toMatchObject({ subject: 'Third', uid: 1, pinned_at: null });
    expect(h.engine.ctx.messages.row(id)!.pinned_at).not.toBeNull();
    expect(h.engine.ctx.messages.row(snoozed)!.snoozed_until).not.toBeNull();
    expect(pinnedOf('inbox')).toHaveLength(1);
    expect(((await call('messages.get', { messageId: id })) as MessageBody).header.subject).toBe('Older');
    consistent();
  });

  it('the same mail has another number now (moved away and back): the pin stays', async () => {
    const id = await pinnedOld();
    await imap!.expunge('INBOX', uidOf('INBOX', 'Older'));
    const uid = imap!.deliver('INBOX', old('Older'));
    await repairAndStart();
    await synced();
    expect(h.engine.ctx.messages.row(id)).toMatchObject({ subject: 'Older', uid });
    expect(pinnedOf('inbox').map((m) => m.id)).toEqual([id]);
    consistent();
  });

  it('mail without a Message-ID is known by date, sender and subject', async () => {
    const plain = (subject: string) => ({ ...old(subject), raw: old(subject).raw.replace(/Message-ID:.*\r\n/, '') });
    const [a, b] = [plain('PlainA'), plain('PlainB')];
    await boot({ inbox: [a, b, fresh(1)] });
    await synced();
    await call('sync.loadOlder', { scope: { kind: 'folder', folderId: roleId('inbox') } });
    await waitFor('older mail', () => bySubject('PlainA'));
    const id = bySubject('PlainA')!.id;
    await pin(id);
    await closeWithBackup();
    await repairAndStart();
    await synced();
    expect(pinnedOf('inbox').map((m) => m.subject)).toEqual(['PlainA']);
    imap!.resetMailbox('INBOX', [b, a, fresh(1)]);
    await repairAndStart();
    await synced();
    expect(h.engine.ctx.messages.row(id)).toMatchObject({ subject: 'PlainA', uid: 2 });
    expect(pinnedOf('inbox').map((m) => m.subject)).toEqual(['PlainA']);
  });

  it('offline, and with a server that refuses to answer, nothing is removed', async () => {
    const id = await pinnedOld();
    const uid = uidOf('INBOX', 'Older');
    await repairAndStart({ online: false });
    await quiet();
    expect(bySubject('Older')).toBeDefined();
    expect(counted(roleId('inbox'))).toEqual({ total: 1, unread: 0 });
    await h.engine.shutdown();
    for (const command of ['UID SEARCH', 'UID FETCH']) {
      imap!.rejectCommands([command], 'Too many requests');
      await start();
      h.engine.start();
      await waitFor('connected', () => ['online', 'syncing'].includes(h.engine.sessions.statuses()[0]?.state ?? ''));
      await quiet(800);
      expect(h.engine.ctx.messages.row(id)).toMatchObject({ subject: 'Older', uid });
      expect(h.engine.ctx.messages.row(id)!.pinned_at).not.toBeNull();
      await h.engine.shutdown();
      imap!.allowCommands();
    }
    await start();
    h.engine.start();
    await synced();
    expect(pinnedOf('inbox').map((m) => m.id)).toEqual([id]);
    consistent();
  });

  it('a server that cannot search for a Message-ID: the mail is found by reading the list', async () => {
    const id = await pinnedOld();
    imap!.resetMailbox('INBOX', [old('Third'), old('Oldest'), old('Older'), fresh(1)]);
    const search = imap!.raw.getCommandHandler('UID SEARCH');
    if (!search) throw new Error('no search');
    imap!.raw.setCommandHandler('UID SEARCH', (conn, parsed, data, done) => {
      if (!JSON.stringify((parsed as { attributes?: unknown }).attributes).toLowerCase().includes('message-id')) return search(conn, parsed, data, done);
      conn.send({ tag: parsed.tag, command: 'NO', attributes: [{ type: 'TEXT', value: 'not supported' }] }, 'NO', parsed, data);
      done();
    });
    await repairAndStart();
    await synced();
    expect(h.engine.ctx.messages.row(id)).toMatchObject({ subject: 'Older', uid: 3 });
    expect(pinnedOf('inbox').map((m) => m.id)).toEqual([id]);
  });

  it('a folder that is not synced (All Mail of Gmail) is checked too', async () => {
    KNOWN_PROVIDERS.push({ ...KNOWN_PROVIDERS[0]!, imap: { host: '127.0.0.1', port: 1, security: 'ssl' }, domains: [], skipSyncRoles: ['all'] });
    await boot({ gmailLayout: true, folders: { 'All Mail': [old('Older', 3), old('Third', 3)] } });
    const all = await waitFor('All Mail', () => h.engine.ctx.folders.rowByRole(acc, 'all'));
    await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
    expect(h.engine.ctx.folders.syncState(all.id)!.uidnext).toBeNull(); // not synced by itself
    await call('sync.folder', { folderId: all.id }); // the user looked into it once
    await waitFor('rows', () => h.folderMessages(all.id).length === 2);
    for (const m of h.folderMessages(all.id)) await pin(m.id);
    await closeWithBackup();
    await imap!.expunge('All Mail', uidOf('All Mail', 'Third'));
    await repairAndStart();
    await waitFor('checked', () => pinnedOf('all').length === 1);
    expect(pinnedOf('all').map((m) => m.subject)).toEqual(['Older']);
    expect(counted(all.id)).toEqual({ total: 1, unread: 0 });
  });
});

describe('All Mail of Gmail: not synced, but it holds the archived mail', () => {
  const arch = (i: number) => ({ raw: rawMessage({ subject: `Arch${i}`, messageId: `<arch${i}@x>` }) });
  /** Commands that open All Mail, from now on. */
  let opened = 0;
  const hold = { on: false };
  const watch = () => {
    opened = 0;
    return imap!.holdCommands(['EXAMINE', 'SELECT'], (p) => {
      if (!String(p.attributes?.[0]?.value).endsWith('All Mail')) return false;
      opened++;
      return hold.on;
    });
  };
  async function archived(): Promise<number> {
    hold.on = false;
    KNOWN_PROVIDERS.push({ ...KNOWN_PROVIDERS[0]!, imap: { host: '127.0.0.1', port: 1, security: 'ssl' }, domains: [], skipSyncRoles: ['all'] });
    await boot({ gmailLayout: true, inbox: [1, 2, 3].map(arch) });
    const all = await waitFor('All Mail', () => h.engine.ctx.folders.rowByRole(acc, 'all'));
    await waitFor('mail', () => rows('inbox').length === 3);
    await call('messages.apply', { messageIds: rows('inbox').map((m) => m.id), action: { type: 'archive' } });
    await h.engine.actions.drain();
    await waitFor('archived', () => real(all.id).total === 3 && h.engine.ctx.messages.serverRows(all.id).length === 3);
    expect(h.engine.ctx.folders.syncState(all.id)!.uidnext).toBeNull();
    return all.id;
  }
  const again = async () => {
    await h.engine.shutdown();
    await start({ gapCheckDelayMs: 50 });
    h.engine.start();
    await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
    // The check for missing mail comes after everything else a connection does.
    await waitFor('Inbox checked', () => db().prepare('SELECT 1 FROM kv WHERE k = ?').get(`gap_check:${roleId('inbox')}`));
    await quiet();
  };

  it('its rows are checked once, not at every connect', async () => {
    const all = await archived();
    watch();
    await again();
    expect(opened).toBe(1);
    await again();
    await again();
    expect(opened).toBe(1);
    expect(h.engine.ctx.messages.serverRows(all)).toHaveLength(3);
  });

  it('the check does not hold up the rest', async () => {
    await archived();
    db().prepare('DELETE FROM kv').run();
    hold.on = true;
    const held = watch();
    await again(); // it waits for the Inbox to be compared
    expect(held.held()).toBe(1);
    hold.on = false;
    held.release();
  });

  it('new numbers: a search on the server notices it before it lists anything', async () => {
    const all = await archived();
    await again();
    const id = h.engine.ctx.messages.serverRows(all).find((r) => r.subject === 'Arch1')!.id;
    await pin(id);
    imap!.resetMailbox('All Mail', [arch(9), arch(3), arch(2), arch(1)]);
    await call('search.server', { query: 'Arch9' });
    const now = h.engine.ctx.messages.serverRows(all);
    expect(now.map((r) => [r.uid, r.subject])).toEqual([[1, 'Arch9'], [2, 'Arch3'], [3, 'Arch2'], [4, 'Arch1']]);
    expect(now.find((r) => r.pinned_at !== null)).toMatchObject({ id, subject: 'Arch1' });
  });
});

it('the source of an answer that is gone goes too; the answer itself stays', async () => {
  await boot({ inbox: [{ raw: rawMessage({ subject: 'Question', messageId: '<q@x>' }) }, { raw: rawMessage({ subject: 'Other', messageId: '<o@x>' }) }] });
  await synced();
  const id = bySubject('Question')!.id;
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'reply', sourceMessageId: id, accountId: acc });
  await call('compose.saveDraft', { draftId: d.draftId, accountId: acc, to: d.to, cc: [], bcc: [], subject: d.subject, html: '<p>TEXT-ANSWER</p>', attachmentTokens: [] });
  await waitFor('uploaded', () => bodies().includes('TEXT-ANSWER'));
  await h.engine.compose.drain();
  await closeWithBackup('UPDATE draft_state SET server_dirty = 1');
  await imap!.expunge('INBOX', uidOf('INBOX', 'Question'));
  await imap!.expunge('Drafts', imap!.mailbox('Drafts').messages[0]!.uid);
  await repairAndStart();
  await synced();
  await waitFor('uploaded again', () => bodies().join() === 'TEXT-ANSWER' && rows().every((m) => m.draftSync === 'saved'));
  expect(rows('inbox').map((m) => m.subject)).toEqual(['Other']);
  expect(rows().map((m) => m.subject)).toEqual(['Re: Question']);
  expect(counted(roleId('inbox'))).toEqual({ total: 1, unread: 1 });
});
