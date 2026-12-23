// imapflow answers a refused or broken SEARCH with `false`. Read as "no messages", a sync removed the whole
// folder from this PC (the mail was still on the server, but it did not come back by itself).
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let imap: FakeImapServer | null = null;
let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  await imap?.close().catch(() => undefined);
  h = imap = null;
});

const mails = (n: number) => Array.from({ length: n }, (_, i) => ({ raw: rawMessage({ subject: `M${i}`, messageId: `<m${i}@x>` }) }));

async function boot() {
  imap = await startFakeImap({ inbox: mails(5) });
  h = await createHarness(imap);
  const acc = await h.addAccount();
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('synced', () => h!.inboxMessages(acc.id).length === 5);
  await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  return { acc, inbox: h.folderByRole(acc.id, 'inbox') };
}

describe('a search without an answer is not an empty folder', () => {
  it('refused: the mail stays, and the change is still noticed', async () => {
    const { acc, inbox } = await boot();
    imap!.rejectCommands(['UID SEARCH'], 'Server busy');
    imap!.deliver('INBOX', { raw: rawMessage({ subject: 'New', messageId: '<new@x>' }) });
    await h!.engine.sessions.get(acc.id).syncFolderById(inbox.id).catch(() => undefined);
    await waitFor('new mail', () => h!.inboxMessages(acc.id).some((m) => m.subject === 'New'));
    expect(h!.inboxMessages(acc.id)).toHaveLength(6);
  });

  it('the connection breaks at that moment: the mail stays', async () => {
    const { acc, inbox } = await boot();
    imap!.dropOnCommands(['UID SEARCH']);
    imap!.deliver('INBOX', { raw: rawMessage({ subject: 'New', messageId: '<new@x>' }) });
    await h!.engine.sessions.get(acc.id).syncFolderById(inbox.id).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 500));
    expect(h!.inboxMessages(acc.id).filter((m) => m.subject.startsWith('M'))).toHaveLength(5);
    imap!.allowCommands();
  });

  it('the connection breaks while new mail is read: it is read with the next sync, not skipped for good', async () => {
    const { acc } = await boot();
    imap!.dropOnCommands(['UID FETCH']);
    imap!.deliver('INBOX', { raw: rawMessage({ subject: 'New', messageId: '<new@x>' }) });
    await h!.engine.sessions.get(acc.id).syncFolderById(h!.folderByRole(acc.id, 'inbox').id).catch(() => undefined);
    imap!.allowCommands();
    await waitFor('new mail', async () => {
      await h!.engine.sessions.get(acc.id).syncFolderById(h!.folderByRole(acc.id, 'inbox').id).catch(() => undefined);
      return h!.inboxMessages(acc.id).some((m) => m.subject === 'New');
    }, 12_000);
    expect(h!.inboxMessages(acc.id)).toHaveLength(6);
  });

  it('refused in the first sync: the folder is not marked as read, the mail arrives with the next try', async () => {
    imap = await startFakeImap({ inbox: mails(3) });
    imap.rejectNext(['UID SEARCH'], { times: 1 });
    h = await createHarness(imap, { connTimings: { recheckMs: [200, 200, 200] } as never });
    const acc = await h.addAccount();
    await waitFor('mail', () => h!.inboxMessages(acc.id).length === 3, 15_000);
  });
});
