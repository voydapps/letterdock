// Older versions gave the id of a deleted row to the next new row, and what they stored can still have such an id. Whoever still remembers the old id (a Windows
// notification, an undo, a change that waits for the server, a reply on its way) must not touch the new mail.
import { afterEach, describe, expect, it } from 'vitest';
import { rowKey } from '../../src/engine/messages/identity';
import type { ApplyActionRes, ComposeDraft, RuleActivityItem, SendReq } from '../../src/shared/ipc';
import { createHarness, reuseIds, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
let h: Harness | null = null;

afterEach(async () => {
  await h?.cleanup();
  await imap?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  h = imap = smtp = null;
});

const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;
const mail = (subject: string, id: string | null) => {
  const raw = rawMessage({ subject, messageId: id ?? '<x>', from: 'Alice <alice@example.com>' });
  return { raw: id === null ? raw.replace(/^Message-ID:.*\r\n/im, '') : raw };
};

async function boot(firstId: string | null = '<first@x>') {
  imap = await startFakeImap({ inbox: [mail('Old', '<old@x>'), mail('First', firstId)] });
  smtp = await startFakeSmtp();
  h = await createHarness(imap, { smtp });
  h.engine.ctx.draftPushDelayMs = 0;
  const acc = await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } });
  await waitFor('synced', () => h!.inboxMessages(acc.id).length === 2);
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  return { acc, first: h.inboxMessages(acc.id).find((m) => m.subject === 'First')! };
}

/** "First" disappears from the server and from this PC; the next mail gets its id. Returns that mail. */
async function replaceFirst(accountId: string, firstRowId: number, secondId: string | null = '<second@x>') {
  const row = h!.engine.ctx.messages.row(firstRowId);
  const server = imap!.mailbox('INBOX').messages.find((m) => String(m.raw).includes('Subject: First'));
  if (server) await imap!.expunge('INBOX', server.uid);
  // Ask for the sync: these tests are about ids, not about how fast the server announces a change.
  const sync = () => void h!.engine.sessions.get(accountId).syncFolderById(h!.folderByRole(accountId, 'inbox').id).catch(() => undefined);
  sync();
  await waitFor('first is gone here', () => {
    // A row that waits for the server (moved, offline) is removed by hand: a sync would do it later.
    if (row && h!.engine.sessions.statuses()[0]?.state !== 'online') h!.engine.ctx.messages.deleteById(firstRowId);
    return h!.engine.ctx.messages.row(firstRowId) === null;
  });
  reuseIds(h!);
  imap!.deliver('INBOX', mail('Second', secondId));
  sync();
  const second = await waitFor('second arrived', () => h!.inboxMessages(accountId).find((m) => m.subject === 'Second'));
  expect(second.id).toBe(firstRowId); // the point of this file
  return second;
}

const serverFlags = (subject: string) =>
  imap!.mailbox('INBOX').messages.find((m) => String(m.raw).includes(`Subject: ${subject}`))!.flags;

describe('an id that belongs to another mail now', () => {
  for (const [what, a, b] of [
    ['with Message-IDs', '<first@x>', '<second@x>'],
    ['without Message-IDs', null, null],
  ] as const) {
    it(`a notification button of the old mail does nothing (${what})`, async () => {
      const { acc, first } = await boot(a);
      const key = rowKey(h!.engine.ctx.messages.row(first.id)!);
      const second = await replaceFirst(acc.id, first.id, b);
      for (const action of ['read', 'archive', 'delete'] as const) {
        expect(await call('notifications.action', { accountId: acc.id, messageId: first.id, key, action })).toEqual({ done: false });
      }
      expect(await call('notifications.check', { accountId: acc.id, messageId: first.id, key })).toEqual({ same: false });
      // A notification of an older version has no fingerprint: refused too.
      expect(await call('notifications.action', { accountId: acc.id, messageId: first.id, key: '', action: 'delete' })).toEqual({ done: false });
      await h!.engine.actions.drain();
      const row = h!.engine.ctx.messages.row(second.id)!;
      expect(row).toMatchObject({ subject: 'Second', flag_seen: 0, folder_id: first.folderId });
      expect(serverFlags('Second')).not.toContain('\\Seen');
      // Its own notification works.
      expect(await call('notifications.action', { accountId: acc.id, messageId: second.id, key: rowKey(row), action: 'read' })).toEqual({ done: true });
    });
  }

  it('undo of an old Archive does not move the new mail', async () => {
    const { acc, first } = await boot();
    const res = await call<ApplyActionRes>('messages.apply', { messageIds: [first.id], action: { type: 'archive' } });
    await h!.engine.actions.drain();
    const archive = h!.folderByRole(acc.id, 'archive');
    await waitFor('archived', () => (h!.engine.ctx.messages.row(first.id)?.uid ?? 0) > 0);
    await imap!.expunge('Archive', imap!.mailbox('Archive').messages[0]!.uid);
    h!.engine.ctx.messages.deleteById(first.id);
    reuseIds(h!);
    imap!.deliver('Archive', mail('Second', '<second@x>'));
    await h!.engine.sessions.get(acc.id).syncFolderById(archive.id);
    const second = h!.folderMessages(archive.id).find((m) => m.subject === 'Second')!;
    expect(second.id).toBe(first.id);
    await expect(call('messages.undo', { undoToken: res.undoToken })).resolves.toMatchObject({ restored: [], asked: 1, gone: 1 });
    expect(h!.engine.ctx.messages.row(second.id)!.folder_id).toBe(archive.id);
  });

  it('a waiting "mark as read" of the old mail is dropped, the new mail stays unread here and on the server', async () => {
    const { acc, first } = await boot();
    await call('system.networkChanged', { online: false });
    await waitFor('offline', () => h!.engine.sessions.statuses()[0]?.state === 'offline');
    await call('messages.apply', { messageIds: [first.id], action: { type: 'markRead', read: true } });
    const uid = imap!.mailbox('INBOX').messages.find((m) => String(m.raw).includes('Subject: First'))!.uid;
    await imap!.expunge('INBOX', uid);
    h!.engine.ctx.messages.deleteById(first.id);
    reuseIds(h!);
    imap!.deliver('INBOX', mail('Second', '<second@x>'));
    // The queue may not run before the new mail has the id.
    const flush = h!.engine.actions.flush.bind(h!.engine.actions);
    h!.engine.actions.flush = () => Promise.resolve();
    await call('system.networkChanged', { online: true });
    const second = await waitFor('second arrived', () => h!.inboxMessages(acc.id).find((m) => m.subject === 'Second'));
    expect(second.id).toBe(first.id);
    h!.engine.actions.flush = flush;
    await h!.engine.actions.flush(acc.id);
    await waitFor('queue empty', () => h!.engine.actions.count(acc.id) === 0);
    expect(serverFlags('Second')).not.toContain('\\Seen');
    expect(h!.engine.ctx.messages.row(second.id)!.flag_seen).toBe(0);
  });

  it('a reply to the old mail does not mark the new one as answered', async () => {
    const { acc, first } = await boot();
    const d = await call<ComposeDraft>('compose.prepare', { mode: 'reply', sourceMessageId: first.id });
    const second = await replaceFirst(acc.id, first.id);
    const req: SendReq = { draftId: d.draftId, accountId: acc.id, to: d.to, cc: [], bcc: [], subject: d.subject, html: '<p>x</p>', attachmentTokens: [] };
    await call('compose.send', req);
    await waitFor('sent', () => h!.eventsOfType('send:result').some((e) => e.ok));
    await h!.engine.actions.drain();
    expect(h!.engine.ctx.messages.row(second.id)!.flag_answered).toBe(0);
    expect(serverFlags('Second')).not.toContain('\\Answered');
  });

  it('undo of a snooze or a pin of the old mail leaves the new one alone', async () => {
    const { acc, first } = await boot();
    const s = await call<{ undoToken: string }>('snooze.set', { messageIds: [first.id], until: Date.now() + 3_600_000 });
    await call('snooze.clear', { messageIds: [first.id] });
    const p = await call<{ undoToken: string }>('pin.set', { messageIds: [first.id], pinned: true });
    const second = await replaceFirst(acc.id, first.id);
    h!.engine.ctx.db.prepare('UPDATE message SET pinned_at = 77, snoozed_until = 88 WHERE id = ?').run(second.id);
    await call('messages.undo', { undoToken: p.undoToken });
    await call('messages.undo', { undoToken: s.undoToken });
    expect(h!.engine.ctx.messages.row(second.id)).toMatchObject({ pinned_at: 77, snoozed_until: 88 });
  });

  it('undo in the rules activity list leaves the new mail alone, and a damaged entry only loses its undo', async () => {
    const { acc, first } = await boot();
    const rule = { name: 'Read', enabled: true, accountId: acc.id, matchMode: 'all', conditions: [{ field: 'subject', value: 'First' }], actions: { markRead: true, flag: false, delete: false, stop: false }, trigger: 'inbox' };
    await call('rules.create', rule);
    await call('rules.runNow', { ruleId: 'all', folderId: first.folderId, runId: 'r1' });
    const entry = await waitFor('entry', async () => (await call<RuleActivityItem[]>('rulesActivity.list'))[0]);
    expect(entry.canUndo).toBe(true);
    const second = await replaceFirst(acc.id, first.id);
    h!.engine.ctx.db.prepare('UPDATE message SET flag_seen = 1 WHERE id = ?').run(second.id);
    expect((await call<RuleActivityItem[]>('rulesActivity.list'))[0]!.canUndo).toBe(false);
    await expect(call('rulesActivity.undo', { id: entry.id })).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
    expect(h!.engine.ctx.messages.row(second.id)!.flag_seen).toBe(1);

    h!.engine.ctx.db.prepare("UPDATE rule_activity SET undo_json = '[{\"id\":\"x\"}'").run();
    expect((await call<RuleActivityItem[]>('rulesActivity.list'))[0]!.canUndo).toBe(false);
    await expect(call('rulesActivity.undo', { id: entry.id })).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
  });
});
