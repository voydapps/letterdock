// No message goes out without one of its files unnoticed. What Forward (or opening a draft) could not attach is named in the
// compose window and stays with the draft; the first "Send" is refused with the names, and the same order again goes.
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MessageService } from '../../src/engine/messages/messageService';
import type { AttachmentInfo, ComposeDraft, MessageBody, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

const part = (name: string, text: string, type = 'application/pdf', more: string[] = []) =>
  ['--B', `Content-Type: ${type}; name="${name}"`, 'Content-Transfer-Encoding: base64', ...more, `Content-Disposition: attachment; filename="${name}"`, '', Buffer.from(text).toString('base64').replace(/(.{76})/g, '$1\r\n')].join('\r\n');
const mail = (subject: string, parts: string[], text = ['Content-Type: text/plain', '', 'See the files.']) =>
  ['From: Me <me@example.com>', 'To: Bob <bob@example.com>', `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${subject}@fake.test>`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="B"', '', '--B', ...text, ...parts, '--B--', ''].join('\r\n');
const TWO = [part('one.pdf', 'file one'), part('two.pdf', 'the file two')];

let imap: FakeImapServer;
let smtp: FakeSmtpServer;
let h: Harness;
let accountId: string;
let messageId: number;
let clock = 0;

beforeEach(async () => {
  clock = 0;
  imap = await startFakeImap({ inbox: [{ raw: mail('files', TWO) }] });
  smtp = await startFakeSmtp();
  h = await createHarness(imap, { smtp, now: () => Date.now() + clock });
  h.engine.ctx.draftPushDelayMs = 0;
  accountId = (await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } })).id;
  await waitFor('inbox', () => h.inboxMessages(accountId).length === 1);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(accountId, 'drafts') && h.engine.ctx.folders.rowByRole(accountId, 'sent'));
  messageId = h.inboxMessages(accountId)[0]!.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.engine.compose.shutdown().catch(() => undefined);
  await h.cleanup();
  await imap.close().catch(() => undefined);
  await smtp.close().catch(() => undefined);
});

const call = <T>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const forward = () => call<ComposeDraft>('compose.prepare', { mode: 'forward', sourceMessageId: messageId });
const reopen = (d: { draftId: string }) => call<ComposeDraft>('compose.prepare', { mode: 'new', draftId: d.draftId });
const request = (d: ComposeDraft, over: Partial<SendReq> = {}): SendReq => ({
  draftId: d.draftId, accountId: d.accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject: d.subject, html: d.html,
  attachmentTokens: d.attachments.map((a) => a.tokenId), ...over,
});
const send = (r: SendReq) => call('compose.send', r).then(() => 'sent', (e: { appError?: { message: string } }) => e.appError?.message ?? String(e));
const names = (d: ComposeDraft) => d.attachments.map((a) => a.filename);
const add = (filename: string) => call<{ tokenId: string }>('compose.attachData', { filename, contentType: 'application/pdf', data: new Uint8Array(Buffer.from('again')) });
/** The second file is not in the mail any more (its row stands for another one). */
async function lose(id = messageId): Promise<void> {
  await call('messages.get', { messageId: id });
  h.engine.ctx.db.prepare("UPDATE attachment SET filename = 'lost.pdf', size = 99, cached_path = NULL WHERE message_pk = ? AND part_id = '1'").run(id);
}
const LOST = 'Not attached: "lost.pdf" (no longer available). Add what you need, or send again to leave it out.';

it('Forward: a file that cannot be attached is named; Send is refused once, then the message goes', async () => {
  await lose();
  const d = await forward();
  expect(names(d)).toEqual(['one.pdf']);
  expect(d.missingAttachments).toEqual([{ filename: 'lost.pdf', reason: 'gone' }]);
  expect(await send(request(d))).toBe(LOST);
  clock += 300;
  expect(await send(request(d))).toBe(LOST); // the second half of a double click
  expect(smtp.mails).toHaveLength(0);
  clock += 5000;
  expect(await send(request(d))).toBe('sent');
  await waitFor('sent', () => smtp.mails.length === 1);
  expect(smtp.mails[0]!.parsed.attachments.map((a) => a.filename)).toEqual(['one.pdf']);
});

it('Send later is refused once too', async () => {
  await lose();
  const d = await forward();
  const plan = () => call('scheduled.create', { draftId: d.draftId, sendAt: Date.now() + clock + 3_600_000, draft: request(d) });
  await expect(plan()).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT', message: LOST } });
  clock += 5000;
  await plan();
});

it('the user adds the file: Send asks nothing. Another file, or one of that name that was there already, does not count', async () => {
  await lose();
  const d = await forward();
  const other = await add('other.pdf');
  expect(await send(request(d, { attachmentTokens: [...d.attachments.map((a) => a.tokenId), other.tokenId] }))).toBe(LOST);
  const again = await forward();
  h.engine.ctx.db.prepare("UPDATE attachment SET filename = 'one.pdf' WHERE filename = 'lost.pdf'").run();
  const same = await forward(); // two files with one name, one of them is missing
  expect([names(same), same.missingAttachments]).toEqual([['one.pdf'], [{ filename: 'one.pdf', reason: 'gone' }]]);
  expect(await send(request(same))).toContain('Not attached: "one.pdf"');
  const lost = await add('lost.pdf');
  expect(await send(request(again, { attachmentTokens: [...again.attachments.map((a) => a.tokenId), lost.tokenId] }))).toBe('sent');
});

it('saved, closed and opened again: it is still said', async () => {
  await lose();
  const d = await forward();
  await call('compose.saveDraft', request(d));
  expect((await reopen(d)).missingAttachments).toEqual([{ filename: 'lost.pdf', reason: 'gone' }]);
  expect(await send(request(d))).toBe(LOST);
  clock += 5000;
  await reopen(d); // a new window: it asks again
  expect(await send(request(d))).toBe(LOST);
  const lost = await add('lost.pdf');
  await call('compose.saveDraft', request(d, { attachmentTokens: [...d.attachments.map((a) => a.tokenId), lost.tokenId] }));
  expect((await reopen(d)).missingAttachments).toBeUndefined();
});

it('a saved draft whose file is gone from the disk, or from the list of files (and it is not on the server yet)', async () => {
  h.engine.ctx.draftPushDelayMs = 60_000;
  const d = await forward();
  expect([names(d), d.missingAttachments]).toEqual([['one.pdf', 'two.pdf'], undefined]);
  await call('compose.saveDraft', request(d));
  const file = (n: number) => h.engine.ctx.db.prepare('SELECT token, path FROM compose_file WHERE token = ?').get(d.attachments[n]!.tokenId) as { token: string; path: string };
  await rm(dirname(file(1).path), { recursive: true });
  expect(await send(request(d))).toBe('"two.pdf" is no longer available. Remove it and add it again.'); // the open window still lists it
  const again = await reopen(d);
  expect([names(again), again.missingAttachments]).toEqual([['one.pdf'], [{ filename: 'two.pdf', reason: 'gone' }]]);
  expect(await send(request(again))).toContain('Not attached: "two.pdf" (no longer available).');
  h.engine.ctx.db.prepare('DELETE FROM compose_file WHERE token = ?').run(file(0).token);
  await call('compose.saveDraft', request(again));
  await call('compose.saveDraft', request(again));
  expect((await reopen(d)).missingAttachments).toEqual([{ filename: 'two.pdf', reason: 'gone' }, { filename: null, reason: 'gone' }]);
});

it('the mail is stored again just when Forward copies the file: it is found by its place in the mail', async () => {
  await call('messages.get', { messageId });
  const real = MessageService.prototype.withAttachment;
  let once = true;
  vi.spyOn(MessageService.prototype, 'withAttachment').mockImplementation(function (this: MessageService, ...a) {
    if (once) h.engine.ctx.db.prepare('UPDATE attachment SET id = id + 5000 WHERE message_pk = ?').run(messageId);
    once = false;
    return real.apply(this, a) as never;
  });
  const d = await forward();
  expect([names(d), d.missingAttachments]).toEqual([['one.pdf', 'two.pdf'], undefined]);
  await send(request(d));
  await waitFor('sent', () => smtp.mails.length === 1);
  expect(smtp.mails[0]!.parsed.attachments.map((a) => a.content.toString())).toEqual(['file one', 'the file two']);
});

it('offline, and the mail is not on this PC any more: both files are named', async () => {
  await call('messages.get', { messageId });
  h.engine.ctx.db.prepare('UPDATE body SET raw_z = NULL').run();
  await imap.close();
  const d = await forward();
  expect(d.missingAttachments).toEqual([{ filename: 'one.pdf', reason: 'offline' }, { filename: 'two.pdf', reason: 'offline' }]);
  expect(await send(request(d))).toBe('Not attached: "one.pdf" (could not be downloaded), "two.pdf" (could not be downloaded). Add what you need, or send again to leave it out.');
}, 60_000);

it('a mail that could not be read, or is too large to show: its files are not known, and that is said', async () => {
  const real = MessageService.prototype.get;
  const as = (over: Partial<MessageBody>) =>
    vi.spyOn(MessageService.prototype, 'get').mockImplementationOnce(async function (this: MessageService, ...a) {
      return { ...(await real.apply(this, a)), attachments: [] as AttachmentInfo[], ...over };
    });
  as({ notice: 'incomplete' });
  const d = await forward();
  expect(d.missingAttachments).toEqual([{ filename: null, original: true, reason: 'unreadable' }]);
  expect(await send(request(d))).toBe('Not attached: the attachments of the original message (could not be read). Add what you need, or send again to leave it out.');
  as({ truncated: true });
  expect((await forward()).missingAttachments).toEqual([{ filename: null, original: true, reason: 'tooLarge' }]);
  as({}); // (a mail that simply has none)
  expect((await forward()).missingAttachments).toBeUndefined();
});

it('Forward leaves out the pictures in the text; another file that the text points at goes along', async () => {
  const html = ['Content-Type: text/html', '', '<p>Hi <img src="cid:logo"> <a href="cid:plan">plan</a></p>'];
  imap.deliver('INBOX', { raw: mail('inline', [part('logo.png', 'png', 'image/png', ['Content-ID: <logo>']), part('plan.pdf', 'the plan', 'application/pdf', ['Content-ID: <plan>'])], html) });
  const row = await waitFor('second mail', () => h.inboxMessages(accountId).find((m) => m.subject === 'inline'), 10_000);
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'forward', sourceMessageId: row.id });
  expect([names(d), d.missingAttachments]).toEqual([['plan.pdf'], undefined]);
});

it('a draft from another program with a file that cannot be attached: saving never replaces the copy that has the file', async () => {
  imap.deliver('Drafts', { raw: mail('elsewhere', TWO), flags: ['\\Draft', '\\Seen'] });
  const drafts = h.folderByRole(accountId, 'drafts').id;
  await h.engine.sessions.get(accountId).syncFolderById(drafts);
  const id = (await waitFor('listed', () => h.folderMessages(drafts)[0])).id;
  await lose(id);
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: id });
  await call('compose.saveDraft', request(d, { html: '<p>CHANGED</p>' }));
  const box = () => imap.mailbox('Drafts').messages.map((m) => String(m.raw));
  await waitFor('uploaded', () => box().some((r) => r.includes('CHANGED')));
  await h.engine.compose.drain();
  expect(box().filter((r) => r.includes('two.pdf'))).toHaveLength(1);
  expect(d.missingAttachments).toEqual([{ filename: 'lost.pdf', reason: 'gone' }]);
}, 30_000);

// ---------- a draft written here: its row has the text, and only the draft data (or the server) knows the files ----------

const offer = () => call<{ tokenId: string }>('compose.attachData', { filename: 'offer.pdf', contentType: 'application/pdf', data: new Uint8Array(Buffer.from('the offer')) });
const box = (path = 'Drafts') => imap.mailbox(path).messages.map((m) => String(m.raw));
const folder = (role: 'drafts' | 'trash') => h.folderByRole(accountId, role);
const forwardOf = (id: number) => call<ComposeDraft>('compose.prepare', { mode: 'forward', sourceMessageId: id });
const edit = (id: number) => call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: id });
const FILES = [{ filename: null, original: true, reason: 'offline' }];

async function ownDraft(upload = true): Promise<{ id: number; req: SendReq }> {
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
  const req = request(d, { subject: 'mine', html: '<p>hi</p>', attachmentTokens: [(await offer()).tokenId] });
  if (!upload) h.engine.ctx.draftPushDelayMs = 60_000;
  await call('compose.saveDraft', req);
  if (upload) {
    await waitFor('uploaded', () => box().length === 1);
    await h.engine.compose.drain();
  }
  return { id: h.folderMessages(folder('drafts').id)[0]!.id, req };
}
async function move(id: number, to: 'drafts' | 'trash'): Promise<void> {
  await call('messages.apply', { messageIds: [id], action: { type: 'move', destFolderId: folder(to).id } });
  await waitFor('moved', () => box(folder(to).path).length === 1);
  await h.engine.sessions.get(accountId).syncFolderById(folder(to).id);
  expect(h.folderMessages(folder(to).id).map((m) => m.id)).toEqual([id]);
}
/** In Trash for 8 days (the draft data is dropped), then back in Drafts. */
async function backFromTrash(): Promise<number> {
  const { id } = await ownDraft();
  await move(id, 'trash');
  clock = 8 * 24 * 3600_000;
  await h.engine.compose.flush(accountId);
  expect(h.engine.compose.draftIdOfRow(id)).toBeNull();
  await move(id, 'drafts');
  return id;
}

it('Forward of an own draft takes its files along: uploaded or not, in Trash, and without a download', async () => {
  const load = vi.spyOn(MessageService.prototype as unknown as { fetchSource: () => Promise<Buffer> }, 'fetchSource');
  const { id, req } = await ownDraft(false);
  expect(names(await forwardOf(id))).toEqual(['offer.pdf']); // not on the server yet
  h.engine.ctx.draftPushDelayMs = 0;
  await call('compose.saveDraft', req);
  await waitFor('uploaded', () => box().length === 1);
  await h.engine.compose.drain();
  const d = await forwardOf(id);
  expect([names(d), d.missingAttachments]).toEqual([['offer.pdf'], undefined]);
  await move(id, 'trash');
  expect(names(await forwardOf(id))).toEqual(['offer.pdf']);
  expect(load).not.toHaveBeenCalled();
  await call('compose.discard', { draftId: req.draftId }); // the copy does not need the draft it came from
  expect(await send(request(d))).toBe('sent');
  await waitFor('sent', () => smtp.mails.length === 1);
  expect(smtp.mails[0]!.parsed.attachments.map((a) => a.content.toString())).toEqual(['the offer']);
}, 30_000);

/** The file is not on this PC any more; the copy of the draft on the server has it. */
async function loseLocal(req: SendReq): Promise<void> {
  const { path } = h.engine.ctx.db.prepare('SELECT path FROM compose_file WHERE token = ?').get(req.attachmentTokens[0]) as { path: string };
  await rm(dirname(path), { recursive: true });
}
type WithSource = { fetchSource: (...a: unknown[]) => Promise<Buffer> };
const source = () => vi.spyOn(MessageService.prototype as unknown as WithSource, 'fetchSource');
/** The line is open and brings nothing until the returned function is called. */
function silentLine(): () => void {
  const real = (MessageService.prototype as unknown as WithSource).fetchSource;
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  source().mockImplementation(async function (this: WithSource, ...a) {
    await gate;
    return real.apply(this, a);
  });
  return go;
}
/** After the upload, a sync of Drafts and all other work: [has the new text, has the file] of each copy on the server. */
async function copies(): Promise<boolean[][]> {
  await waitFor('uploaded', () => box().some((r) => r.includes('CHANGED')));
  await h.engine.compose.drain();
  await h.engine.compose.flush(accountId);
  await h.engine.sessions.get(accountId).syncFolderById(folder('drafts').id);
  await h.engine.compose.drain();
  return box().map((r) => [r.includes('CHANGED'), r.includes('offer.pdf')]).sort();
}

it('the file of an own draft is gone from this PC: it comes back from the copy on the server', async () => {
  const { id, req } = await ownDraft();
  await loseLocal(req);
  const f = await forwardOf(id);
  expect([names(f), f.missingAttachments]).toEqual([['offer.pdf'], undefined]);
  await loseLocal(req);
  const d = await edit(id);
  expect([d.draftId, names(d), d.missingAttachments]).toEqual([req.draftId, ['offer.pdf'], undefined]);
  await call('compose.saveDraft', request(d, { html: '<p>CHANGED</p>' }));
  expect(await copies()).toEqual([[true, true]]);
  expect(await send(request(d))).toBe('sent');
  await waitFor('sent', () => smtp.mails.length === 1);
  expect(smtp.mails[0]!.parsed.attachments.map((a) => a.content.toString())).toEqual(['the offer']);
}, 30_000);

it('the same without a connection, or on a silent line: the file is named, and saving leaves the copy on the server alone', async () => {
  const { id, req } = await ownDraft();
  await loseLocal(req);
  const down = source().mockRejectedValue(new Error('no connection'));
  const d = await edit(id);
  expect([d.html, names(d), d.missingAttachments]).toEqual(['<p>hi</p>', [], [{ filename: 'offer.pdf', reason: 'gone' }]]);
  await call('compose.saveDraft', request(d, { html: '<p>CHANGED</p>' }));
  expect(await copies()).toEqual([[false, true], [true, false]]);
  expect(await send(request(d))).toContain('Not attached: "offer.pdf" (no longer available).');
  down.mockRestore();
  expect(names(await edit(id))).toEqual(['offer.pdf']); // the old draft is still there, and now it can be read
  await loseLocal(req);
  h.engine.ctx.filesWaitMs = { open: 20, compose: 60 };
  const go = silentLine();
  expect((await edit(id)).missingAttachments).toEqual([{ filename: 'offer.pdf', reason: 'gone' }]);
  go();
}, 30_000);

it('the copy on the server never had the lost file: the draft stays one draft', async () => {
  const { id, req } = await ownDraft();
  await call('compose.saveDraft', { ...req, attachmentTokens: [] });
  await waitFor('uploaded', () => box().length === 1 && !box()[0]!.includes('offer.pdf'));
  await h.engine.compose.drain();
  h.engine.ctx.draftPushDelayMs = 60_000;
  const added = { ...req, attachmentTokens: [(await offer()).tokenId], html: '<p>newer</p>' };
  await call('compose.saveDraft', added);
  await loseLocal(added);
  const d = await edit(id);
  expect([d.draftId, d.html, d.missingAttachments]).toEqual([req.draftId, '<p>newer</p>', [{ filename: 'offer.pdf', reason: 'gone' }]]);
});

it('a silent line: the text that is here is shown soon, and the files when they come; Edit names them', async () => {
  const id = await backFromTrash();
  h.engine.ctx.filesWaitMs = { open: 20, compose: 60 };
  const go = silentLine();
  const get = () => call<MessageBody>('messages.get', { messageId: id });
  const first = await get();
  expect([first.html, first.attachments, first.filesUnknown]).toEqual([expect.stringContaining('hi'), [], true]);
  expect((await edit(id)).missingAttachments).toEqual(FILES);
  expect((await forwardOf(id)).missingAttachments).toEqual(FILES);
  h.engine.ctx.hub.flush();
  const told = vi.spyOn(h.engine.ctx.hub, 'changed');
  go();
  await waitFor('told', () => told.mock.calls.some(([c]) => c.updated?.includes(id)));
  const then = await get();
  expect([then.attachments.map((a) => a.filename), then.filesUnknown]).toEqual([['offer.pdf'], undefined]);
  expect(names(await forwardOf(id))).toEqual(['offer.pdf']);
}, 30_000);

it('Forward of an own draft that lost a file: it is named', async () => {
  const { id, req } = await ownDraft();
  await loseLocal(req);
  source().mockRejectedValue(new Error('no connection'));
  const d = await forwardOf(id);
  expect([names(d), d.missingAttachments]).toEqual([[], [{ filename: 'offer.pdf', reason: 'gone' }]]);
  expect(await send(request(d))).toContain('Not attached: "offer.pdf" (no longer available).');
});

it('an own draft back from Trash after a week: opened and edited, it still has its file', async () => {
  const id = await backFromTrash();
  expect((await call<MessageBody>('messages.get', { messageId: id })).attachments.map((a) => a.filename)).toEqual(['offer.pdf']);
  expect(names(await forwardOf(id))).toEqual(['offer.pdf']);
  const d = await edit(id);
  expect([names(d), d.missingAttachments]).toEqual([['offer.pdf'], undefined]);
  await call('compose.saveDraft', request(d, { html: '<p>CHANGED</p>' }));
  await waitFor('uploaded', () => box().some((r) => r.includes('CHANGED')));
  await h.engine.compose.drain();
  expect(box().map((r) => [r.includes('CHANGED'), r.includes('offer.pdf')])).toEqual([[true, true]]);
}, 30_000);

it('the same when the mail cannot be downloaded: the text is shown, the files are said to be missing, and the copy that has them stays', async () => {
  const id = await backFromTrash();
  const size = (n: number | null) => h.engine.ctx.db.prepare('UPDATE message SET size = ? WHERE id = ?').run(n, id);
  size(30 * 1024 * 1024); // too large to show: the text that is here stays
  const large = await edit(id);
  expect([large.html, large.missingAttachments]).toEqual([expect.stringContaining('hi'), FILES]);
  size(null);
  const down = vi.spyOn(MessageService.prototype as unknown as { fetchSource: () => Promise<Buffer> }, 'fetchSource').mockRejectedValue(new Error('no connection'));
  expect((await call<MessageBody>('messages.get', { messageId: id })).html).toContain('hi');
  expect((await forwardOf(id)).missingAttachments).toEqual(FILES);
  const d = await edit(id);
  expect([d.html, names(d), d.missingAttachments]).toEqual([expect.stringContaining('hi'), [], FILES]);
  await call('compose.saveDraft', request(d, { html: '<p>CHANGED</p>' }));
  await waitFor('uploaded', () => box().some((r) => r.includes('CHANGED')));
  await h.engine.compose.drain();
  expect(box().map((r) => [r.includes('CHANGED'), r.includes('offer.pdf')]).sort()).toEqual([[false, true], [true, false]]);
  expect(await send(request(d))).toContain('Not attached: the attachments of the original message (could not be downloaded).');
  down.mockRestore(); // (later it can)
  expect(names(await forwardOf(id))).toEqual(['offer.pdf']);
}, 30_000);

it('a draft that is still written here is never replaced by its older copy from the server; one without files is not downloaded', async () => {
  const { id, req } = await ownDraft();
  h.engine.ctx.draftPushDelayMs = 60_000;
  await call('compose.saveDraft', { ...req, html: '<p>newer text</p>' });
  const load = vi.spyOn(MessageService.prototype as unknown as { fetchSource: () => Promise<Buffer> }, 'fetchSource');
  const now = await call<MessageBody>('messages.get', { messageId: id });
  expect([now.html, now.filesUnknown]).toEqual([expect.stringContaining('newer text'), undefined]); // (no window waits for a download)
  expect((await forwardOf(id)).html).toContain('newer text');
  await call('compose.saveDraft', { ...req, attachmentTokens: [] });
  h.engine.ctx.db.prepare('DELETE FROM draft_state').run();
  expect((await forwardOf(id)).missingAttachments).toBeUndefined();
  expect(load).not.toHaveBeenCalled();
});

it('Send later, cancelled: Forward of the draft that comes back has the file', async () => {
  const { req } = await ownDraft();
  const { id: plan } = await call<{ id: number }>('scheduled.create', { draftId: req.draftId, sendAt: Date.now() + 3_600_000, draft: req });
  await call('scheduled.cancel', { id: plan });
  const row = await waitFor('back', () => h.folderMessages(folder('drafts').id)[0]);
  expect(names(await forwardOf(row.id))).toEqual(['offer.pdf']);
}, 30_000);

it('.eml file: what cannot be attached is said in the window that opens', async () => {
  const token = 'file-token-0001';
  await call('eml.open', { token, data: new Uint8Array(Buffer.from(mail('big', [part('big.pdf', 'x'.repeat(25 * 1024 * 1024 + 1)), TWO[0]!]))), fileName: 'a.eml', filePath: 'C:\\x\\a.eml', mtimeMs: 1 });
  const { draftId } = await call<{ draftId: string }>('eml.compose', { token, mode: 'forward' });
  const d = await reopen({ draftId });
  expect([names(d), d.missingAttachments]).toEqual([['one.pdf'], [{ filename: 'big.pdf', reason: 'tooLarge' }]]);
  expect(await send(request(d))).toContain('Not attached: "big.pdf" (larger than 25 MB).');
}, 60_000);
