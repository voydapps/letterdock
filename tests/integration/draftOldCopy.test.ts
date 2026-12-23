// A draft on the server without a Message-ID (written by another program): editing it here must not leave
// the old copy behind, and must never delete anything else. The old copy is known only by its place.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ComposeDraft, OutboxItem, SendReq } from '../../src/shared/ipc';
import { BUILD_MS, bundled, startCrashEngine, type CrashEngine } from '../fakes/crashEngine';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
let child: CrashEngine | null = null;
const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(async () => {
  child?.kill();
  await child?.gone;
  child = null;
  for (const h of harnesses.splice(0)) await h.cleanup();
  await imap?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  imap = smtp = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const call = <T>(h: Harness, ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const net = (h: Harness, online: boolean) => call(h, 'system.networkChanged', { online });
const quiet = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const noId = (subject: string) => ({
  raw: rawMessage({ subject, messageId: '<x>', from: 'me@example.com' }).replace(/^Message-ID:.*\r\n/im, ''),
  flags: ['\\Draft', '\\Seen'],
});
const subjectOf = (raw: unknown) => /^Subject: (.*)$/im.exec(String(raw))![1]!.trim();
const onServer = () => imap!.mailbox('Drafts').messages.map((m) => subjectOf(m.raw)).sort();
const records = (h: Harness) => (h.engine.ctx.db.prepare('SELECT COUNT(*) AS n FROM draft_old_copy').get() as { n: number }).n;

async function boot() {
  imap = await startFakeImap({
    inbox: [{ raw: rawMessage({ subject: 'Hello', messageId: '<hello@x>' }) }],
    folders: { Drafts: [noId('Other draft'), noId('Old text'), noId('Third draft')] },
  });
  smtp = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'letterdock-oldcopy-'));
  dirs.push(dir);
  const extra = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map<string, string>() };
  const h = await createHarness(imap, { smtp, ...extra });
  harnesses.push(h);
  h.engine.ctx.draftPushDelayMs = 0;
  h.engine.ctx.draftRetryMs = 100;
  const acc = await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } });
  await waitForInboxCursors(h, [acc.id]);
  const drafts = await waitFor('drafts folder', () => h.engine.ctx.folders.rowByRole(acc.id, 'drafts'));
  await waitFor('drafts listed', () => h.folderMessages(drafts.id).length === 3);
  await waitFor('cursor', () => h.engine.ctx.folders.syncState(drafts.id)?.uidvalidity);
  const row = h.folderMessages(drafts.id).find((m) => m.subject === 'Old text')!;
  return { h, acc, drafts, row, dir, extra };
}

const edit = (d: ComposeDraft): SendReq => ({
  draftId: d.draftId,
  accountId: d.accountId,
  to: [{ address: 'x@example.com' }],
  cc: [],
  bcc: [],
  subject: 'New text',
  html: '<p>new</p>',
  attachmentTokens: [],
});
const open = (h: Harness, id: number) => call<ComposeDraft>(h, 'compose.prepare', { mode: 'new', draftMessageId: id });

/** One copy of the edited draft, the other drafts untouched, here and on the server. */
async function expectReplaced(h: Harness, draftsId: number) {
  await waitFor('old copy gone', () => onServer().join() === 'New text,Other draft,Third draft');
  await waitFor('record gone', () => records(h) === 0);
  await h.engine.compose.drain();
  await quiet();
  expect(onServer()).toEqual(['New text', 'Other draft', 'Third draft']);
  expect(h.folderMessages(draftsId).map((m) => m.subject).sort()).toEqual(['New text', 'Other draft', 'Third draft']);
}

describe('editing a server draft without a Message-ID', () => {
  it('online: the new copy replaces the old one, later saves keep replacing, no other draft is touched', async () => {
    const { h, row, drafts } = await boot();
    const d = await open(h, row.id);
    await call(h, 'compose.saveDraft', edit(d));
    await expectReplaced(h, drafts.id);
    await call(h, 'compose.saveDraft', { ...edit(d), html: '<p>newer</p>' });
    await waitFor('second save uploaded', () => imap!.mailbox('Drafts').messages.some((m) => String(m.raw).includes('newer')));
    await expectReplaced(h, drafts.id);
  });

  it('only opened: nothing is deleted, also after opening it twice; a save then replaces it', async () => {
    const { h, row, drafts } = await boot();
    await open(h, row.id);
    const d = await open(h, row.id);
    await h.engine.compose.purgeServerDrafts(d.accountId);
    await quiet();
    expect(onServer()).toEqual(['Old text', 'Other draft', 'Third draft']);
    await call(h, 'compose.saveDraft', edit(d));
    await expectReplaced(h, drafts.id);
  });

  it('offline: the old copy stays until the new one is uploaded', async () => {
    const { h, row, drafts } = await boot();
    const d = await open(h, row.id);
    await net(h, false);
    await waitFor('offline', () => h.engine.sessions.statuses()[0]?.state === 'offline');
    await call(h, 'compose.saveDraft', edit(d));
    await quiet();
    expect(onServer()).toEqual(['Old text', 'Other draft', 'Third draft']);
    await net(h, true);
    await expectReplaced(h, drafts.id);
  });

  it('the server refuses the new copy: the old one stays, until an upload works', async () => {
    const { h, row, drafts } = await boot();
    const d = await open(h, row.id);
    imap!.rejectCommands(['APPEND']);
    await call(h, 'compose.saveDraft', edit(d));
    await quiet();
    expect(onServer()).toEqual(['Old text', 'Other draft', 'Third draft']);
    imap!.allowCommands();
    await expectReplaced(h, drafts.id);
  });

  it('the server numbered the folder again: nothing is deleted, whatever has the old UID now', async () => {
    const { h, acc, row } = await boot();
    const d = await open(h, row.id);
    const uid = h.engine.ctx.messages.row(row.id)!.uid;
    await net(h, false);
    await waitFor('offline', () => h.engine.sessions.statuses()[0]?.state === 'offline');
    await call(h, 'compose.saveDraft', edit(d));
    imap!.resetMailbox('Drafts', [noId('A'), noId('B'), noId('C')]);
    expect(imap!.mailbox('Drafts').messages.some((m) => m.uid === uid)).toBe(true);
    await net(h, true);
    await waitFor('uploaded', () => onServer().includes('New text'));
    await waitFor('record gone', () => records(h) === 0);
    await h.engine.compose.drain();
    await h.engine.compose.purgeServerDrafts(acc.id);
    await quiet();
    expect(onServer()).toEqual(['A', 'B', 'C', 'New text']);
  });

  it('sending it, or throwing it away, removes the old copy too', async () => {
    const { h, row, drafts } = await boot();
    await call(h, 'compose.send', edit(await open(h, row.id)));
    await waitFor('sent', async () => smtp!.mails.length === 1 && (await call<OutboxItem[]>(h, 'outbox.list')).length === 0);
    await waitFor('old copy gone', () => onServer().join() === 'Other draft,Third draft');
    const third = h.folderMessages(drafts.id).find((m) => m.subject === 'Third draft')!;
    const d = await open(h, third.id);
    await call(h, 'compose.discard', { draftId: d.draftId });
    await waitFor('discarded copy gone', () => onServer().join() === 'Other draft');
    await quiet();
    expect(h.folderMessages(drafts.id).map((m) => m.subject)).toEqual(['Other draft']);
  });
});

describe('killed in between', () => {
  beforeAll(bundled, BUILD_MS);
  for (const [name, command, serverDid] of [
    ['while the new copy is uploaded (the server kept it)', 'APPEND', true],
    ['while the new copy is uploaded (the server did not get it)', 'APPEND', false],
    ['after the upload, before the old copy is deleted', 'UID STORE', false],
  ] as const) {
    it(name, async () => {
      const { h, row, drafts, dir, extra } = await boot();
      await open(h, row.id); // loads the body, so that the process below can open it at once
      await h.engine.shutdown();
      harnesses.length = 0;
      child = await startCrashEngine({ dataDir: dir, passwords: Object.fromEntries(extra.secrets), imapCa: imap!.ca, smtpCa: smtp!.ca });
      const d = await child.call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: row.id });
      const hold = imap!.holdCommands([command]);
      await child.call('compose.saveDraft', edit(d));
      await waitFor('in flight', () => hold.held() > 0);
      child.kill();
      await child.gone;
      if (serverDid) hold.release();
      else imap!.allowCommands();
      expect(onServer()).toContain('Old text'); // never gone before the new copy is known to be there
      const h2 = await createHarness(imap!, { smtp: smtp!, ...extra });
      harnesses.push(h2);
      h2.engine.start();
      await expectReplaced(h2, drafts.id);
    });
  }
});
