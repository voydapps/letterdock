// A sent mail shows up in Sent by itself, also when the server puts the copy there (Gmail, Outlook), and a
// little later. The check never touches the send, and it ends.
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { attachmentDir } from '../../src/engine/messages/attachmentFiles';
import type { ComposeDraft, MessageBody, OutboxItem, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapOptions, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

const LOOKS = [200, 300, 600, 1000]; // (2, 5, 15 and 45 seconds in the app)
const HOUR = 3_600_000;
let imap: FakeImapServer;
let smtp: FakeSmtpServer;
let h: Harness;
let accountId = '';
let opened: number[] = []; // when the Sent folder was opened
let timers: ReturnType<typeof setInterval>[] = [];

afterEach(async () => {
  timers.forEach(clearInterval);
  timers = [];
  await h?.engine.compose.shutdown().catch(() => undefined);
  await h?.cleanup();
  await imap?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
});

const call = <T>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inSent = () => {
  const f = h.engine.ctx.folders.rowByRole(accountId, 'sent');
  return f ? h.folderMessages(f.id).map((m) => m.subject).sort() : [];
};
const outbox = () => call<OutboxItem[]>('outbox.list');

/** The server puts the copy of this sent mail in Sent. */
const keepCopy = (i = 0) => imap.deliver('Sent', { raw: smtp.mails[i]!.raw.toString(), flags: ['\\Seen'] });

/**
 * `copies`: the server keeps a copy in Sent, of every mail or of those with this subject. It is there before the
 * server answers or cuts the connection. (A copy that comes later: `keepCopy`, or sendUnclear.test.ts.)
 */
async function boot(copies: boolean | RegExp, o: { gmail?: boolean; imap?: FakeImapOptions; harness?: HarnessOptions } = {}): Promise<void> {
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'Lunch?', from: 'Alice <alice@example.com>', messageId: '<orig@x>' }) }], ...o.imap });
  smtp = await startFakeSmtp();
  opened = [];
  imap.raw.commandChecks.push((_c, p) => {
    const box = (p.attributes as { value?: unknown }[] | undefined)?.[0]?.value;
    if (/^(SELECT|EXAMINE)$/i.test(p.command ?? '') && box === 'Sent') opened.push(Date.now());
    return undefined;
  });
  h = await createHarness(imap, { smtp, ...o.harness });
  Object.assign(h.engine.ctx, { sentSyncDelaysMs: LOOKS });
  h.engine.ctx.sentCheckDelaysMs = [0]; // one look for an unclear message, at once: the copy is there
  const smtpConfig = { host: smtp.host, port: smtp.port, security: smtp.security };
  accountId = (await h.addAccount({ smtp: smtpConfig, ...(o.gmail === false ? {} : { email: 'me@gmail.com' }) })).id;
  await waitFor('synced', () =>
    h.engine.sessions.statuses()[0]?.state === 'online' &&
    h.engine.ctx.folders.rowsForAccount(accountId).every((f) => f.selectable !== 1 || f.uidnext !== null),
  );
  // After the first sync a second pass opens every folder once more, for the preview texts.
  if (!o.imap?.omitFolders) await waitFor('the work after the first sync', () => opened.length === 2);
  opened = [];
  if (copies === false) return;
  smtp.onMail = (m) => {
    if (copies === true || copies.test(m.parsed.subject ?? '')) keepCopy(smtp.mails.indexOf(m));
  };
}

async function write(subject: string, over: Partial<SendReq> = {}, prepare: object = { mode: 'new', accountId }): Promise<SendReq> {
  const d = await call<ComposeDraft>('compose.prepare', prepare);
  return { draftId: d.draftId, accountId, to: [{ address: 'alice@example.com' }], cc: [], bcc: [], subject, html: '<p>x</p>', attachmentTokens: [], ...over };
}
const send = async (subject: string) => call('compose.send', await write(subject));
const sentCount = () => h.engine.ctx.db.prepare("SELECT sent_count FROM contact WHERE address = 'alice@example.com'").pluck().get();

const sentOut = () => waitFor('sent', async () => smtp.mails.length > 0 && (await outbox()).length === 0, 8000);
const SENT_ID = () => h.engine.ctx.folders.rowByRole(accountId, 'sent')!.id;

describe('the server puts the copy in Sent itself', () => {
  it('at once: one look, and the open list is told', async () => {
    await boot(true);
    await send('One');
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    await waitFor('told', () => h.eventsOfType('messages:changed').some((e) => e.folderIds.includes(SENT_ID()) && e.added.length === 1));
    await quiet(800);
    expect(inSent()).toEqual(['One']);
    expect(opened).toHaveLength(1);
    expect(await outbox()).toEqual([]);
    expect(smtp.mails).toHaveLength(1);
    expect(sentCount()).toBe(1);
  });

  it('some seconds later: it looks again, and stops when the mail is there', async () => {
    await boot(false);
    await send('One');
    await waitFor('two looks', () => opened.length === 2, 5000);
    await quiet(200); // (the second look is over; the third is far away)
    keepCopy();
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    await quiet(1300);
    expect(opened).toHaveLength(3);
    expect(inSent()).toEqual(['One']);
  });

  it('never: it stops after four looks, and the send is not touched', async () => {
    await boot(false);
    await send('One');
    await waitFor('four looks', () => opened.length === 4, 6000);
    await quiet(1300);
    expect(opened).toHaveLength(4);
    expect(await outbox()).toEqual([]);
    expect(smtp.mails).toHaveLength(1);
    expect(h.eventsOfType('send:result').map((e) => e.ok)).toEqual([true]);
  });

  it('a mail to yourself: it is in the Inbox at once, and the looks go on until Sent has it too', async () => {
    await boot(false);
    await call('compose.send', await write('Note', { to: [{ address: 'me@gmail.com' }] }));
    await sentOut();
    imap.deliver('INBOX', { raw: smtp.mails[0]!.raw.toString() });
    await waitFor('in the Inbox', () => h.inboxMessages(accountId).some((m) => m.subject === 'Note'), 5000);
    await waitFor('a look', () => opened.length >= 1, 5000);
    await quiet(100);
    keepCopy();
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    expect(inSent()).toEqual(['Note']);
  });

  it('several mails in a row share the looks', async () => {
    await boot(false);
    const reqs = [];
    for (let i = 1; i <= 5; i++) reqs.push(await write(`Mail ${i}`));
    await Promise.all(reqs.map((r) => call('compose.send', r)));
    await waitFor('four looks', () => opened.length >= 4, 6000);
    await quiet(1300);
    expect(smtp.mails).toHaveLength(5);
    expect(opened.length).toBeLessThanOrEqual(6); // (20 when each mail had its own)
  });

  it('later mails do not use up the looks of an earlier one', async () => {
    await boot(/quick/);
    await send('Slow');
    await waitFor('first look', () => opened.length === 1, 5000);
    for (const n of [1, 2, 3]) {
      await send(`quick ${n}`);
      await waitFor(`quick ${n} in Sent`, () => inSent().includes(`quick ${n}`), 5000);
    }
    expect(inSent()).not.toContain('Slow');
    keepCopy(0);
    await waitFor('the first one too', () => inSent().includes('Slow'), 5000);
  });

  it('a sync by the user at the same moment shows nothing twice', async () => {
    await boot(true);
    await send('One');
    await sentOut();
    const syncs: Promise<unknown>[] = [];
    const t = setInterval(() => syncs.push(call('sync.folder', { folderId: SENT_ID() })), 10);
    timers.push(t);
    await quiet(500);
    clearInterval(t);
    await Promise.all(syncs);
    expect(inSent()).toEqual(['One']);
    expect(sentCount()).toBe(1);
  });

  it('an answer: the conversation it belongs to is told when the copy comes', async () => {
    await boot(false, { harness: { settings: { groupConversations: true } } });
    const source = await waitFor('inbox', () => h.inboxMessages(accountId)[0]);
    await call('compose.send', await write('Re: Lunch?', {}, { mode: 'reply', sourceMessageId: source.id }));
    await sentOut();
    await waitFor('two looks', () => opened.length === 2, 5000);
    await quiet(200);
    const thread = h.engine.ctx.db.prepare("SELECT thread_id FROM message WHERE subject = 'Lunch?'").pluck().get() as string;
    const told = () => h.eventsOfType('conversations:changed').filter((e) => e.threadIds.includes(thread)).length;
    const before = told();
    keepCopy();
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    await waitFor('conversation told', () => told() > before);
  });

  it('an unclear message that was sent after all', async () => {
    await boot(true);
    smtp.nextData('acceptThenDrop');
    await send('One');
    await sentOut();
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    expect(inSent()).toEqual(['One']);
    expect(smtp.mails).toHaveLength(1);
  });

  it('a scheduled mail', async () => {
    let offset = 0;
    await boot(true, { harness: { now: () => Date.now() + offset } });
    h.engine.start();
    const draft = await write('Later');
    await call('scheduled.create', { draftId: draft.draftId, sendAt: Date.now() + HOUR, draft });
    offset = HOUR + 1000;
    await h.engine.scheduled.recheck();
    await sentOut();
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    expect(inSent()).toEqual(['Later']);
  });

  it('no Sent folder: no look, no error', async () => {
    await boot(false, { imap: { omitFolders: ['Sent'] } });
    expect(h.engine.ctx.folders.rowByRole(accountId, 'sent')).toBeFalsy();
    await send('One');
    await sentOut();
    await quiet(700);
    expect(opened).toHaveLength(0);
    expect(h.eventsOfType('send:result').map((e) => e.ok)).toEqual([true]);
  });

  describe('it only waits, so it is dropped', () => {
    const waiting = async () => {
      await boot(false);
      h.engine.ctx.sentSyncDelaysMs = [1000, 300];
      await send('One');
      await sentOut();
      expect(opened).toHaveLength(0);
    };

    it('when the app closes', async () => {
      await waiting();
      const t0 = Date.now();
      await h.engine.compose.shutdown();
      expect(Date.now() - t0).toBeLessThan(500);
      await quiet(1300);
      expect(opened).toHaveLength(0);
    });

    it('when the account is removed', async () => {
      await waiting();
      await call('accounts.remove', { accountId });
      await quiet(1300);
      expect(opened).toHaveLength(0);
    });

    it('when the network goes; the sync after that finds the mail', async () => {
      await waiting();
      await h.engine.sessions.setOnline(false);
      await quiet(1300);
      expect(opened).toHaveLength(0);
      keepCopy();
      await h.engine.sessions.setOnline(true);
      await waitFor('in Sent', () => inSent().length > 0, 8000);
      expect(inSent()).toEqual(['One']);
    });
  });
});

describe('a mail that was just sent opens at once', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const withParts = (raw: string) =>
    raw.replace(
      /Content-Type: (?:text|multipart)[\s\S]*$/i,
      [
        'Bcc: Hidden <hidden@example.com>', 'Content-Type: multipart/mixed; boundary="M"', '',
        '--M', 'Content-Type: multipart/related; boundary="R"', '',
        '--R', 'Content-Type: text/html; charset=utf-8', '', '<p>Look:</p><img src="cid:pic1">',
        '--R', 'Content-Type: image/png; name="p.png"', 'Content-Transfer-Encoding: base64', 'Content-ID: <pic1>', 'Content-Disposition: inline; filename="p.png"', '', PNG,
        '--R--', '--M', 'Content-Type: application/pdf; name="r.pdf"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="r.pdf"', '', 'JVBERi0=',
        '--M--', '',
      ].join('\r\n'),
    );
  const openIt = async () => {
    const id = h.folderMessages(SENT_ID())[0]!.id;
    await waitFor('downloaded', () => h.engine.ctx.messages.row(id)!.body_state === 'cached', 5000);
    await quiet(100);
    const commands: string[] = [];
    imap.raw.commandChecks.push((_c, p) => void commands.push(p.command ?? ''));
    const body = await call<MessageBody>('messages.get', { messageId: id });
    expect(commands).toEqual([]);
    return body;
  };

  it('Gmail keeps the copy: the open asks the server for nothing; parts, inline picture and Bcc are there', async () => {
    await boot(false, { harness: { prefetchStartDelayMs: 0 } });
    await send('One');
    await sentOut();
    imap.deliver('Sent', { raw: withParts(smtp.mails[0]!.raw.toString()), flags: ['\\Seen'] });
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    const body = await openIt();
    expect(body.html).toContain('Look:');
    expect(body.bcc).toMatchObject([{ address: 'hidden@example.com' }]);
    expect(body.attachments.map((a) => [a.filename, a.inline])).toEqual([['p.png', true], ['r.pdf', false]]);
    const pic = body.attachments.find((a) => a.inline)!;
    const row = h.engine.ctx.messages.attachmentRow(pic.id)!;
    // (a path anywhere else is not believed, and the file would be fetched again every time)
    expect(dirname(row.cached_path!)).toBe(attachmentDir(h.engine.ctx, h.engine.ctx.messages.row(row.message_pk)!.account_id, row.message_pk));
  });

  it('our own copy, on a server that keeps none', async () => {
    await boot(false, { gmail: false, harness: { prefetchStartDelayMs: 0 } });
    await call('compose.send', await write('One', { bcc: [{ address: 'hidden@example.com' }] }));
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    const body = await openIt();
    expect(body.bcc).toMatchObject([{ address: 'hidden@example.com' }]);
  });
});

describe('a server that keeps no copy', () => {
  it('ours is shown at once, and no further look is needed', async () => {
    await boot(false, { gmail: false });
    await send('One');
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    await quiet(800);
    expect(inSent()).toEqual(['One']);
    expect(opened.length).toBeLessThanOrEqual(1);
    expect(sentCount()).toBe(1);
  });

  it('but it did keep one of an unclear message: that one is shown', async () => {
    await boot(true, { gmail: false });
    smtp.nextData('acceptThenDrop');
    await send('One');
    await sentOut();
    await waitFor('in Sent', () => inSent().length > 0, 5000);
    expect(inSent()).toEqual(['One']);
  });
});
