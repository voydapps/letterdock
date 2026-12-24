// Two orders for one draft (two windows show it, or a double click): it is sent or planned once, and a save that
// comes after "Send later" does not bring the draft back next to the plan.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ComposeDraft, OutboxItem, ScheduledItem, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer;
let smtp: FakeSmtpServer;
let h: Harness;
let accountId: string;
const call = <T = unknown>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;

beforeEach(async () => {
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  smtp = await startFakeSmtp();
  h = await createHarness(imap, { smtp, sendRetryDelaysMs: [], scheduledSpacingMs: 0 });
  Object.assign(h.engine.ctx, { draftPushDelayMs: 0, sentCheckDelaysMs: [] });
  accountId = (await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } })).id;
  await waitForInboxCursors(h, [accountId]);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(accountId, 'drafts') && h.engine.ctx.folders.rowByRole(accountId, 'sent'));
  await h.engine.actions.drain();
});
afterEach(async () => {
  await h.engine.compose.shutdown().catch(() => undefined);
  await h.cleanup();
  await imap.close();
  await smtp.close();
});

const HOUR = 3_600_000;
/** Not planned yet: that can still fail. */
const PLANNING = 'This message is being scheduled right now. Try again in a moment.';
async function newMail(subject: string): Promise<SendReq> {
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
  return { draftId: d.draftId, accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject, html: '<p>Hi</p>', attachmentTokens: [] };
}
const send = (mail: SendReq) => call('compose.send', mail);
const plan = (mail: SendReq, sendAt = Date.now() + HOUR) => call<ScheduledItem>('scheduled.create', { draftId: mail.draftId, sendAt, draft: mail });
const save = (mail: SendReq) => call('compose.saveDraft', mail);
const planned = () => call<ScheduledItem[]>('scheduled.list');
const outbox = () => call<OutboxItem[]>('outbox.list');
const onServer = () => imap.mailbox('Drafts').messages.length;
const drafts = () => h.folderMessages(h.folderByRole(accountId, 'drafts').id).length;
const later = (ms = 150) => new Promise((r) => setTimeout(r, ms));

const BEING_SENT = 'This message is already being sent. You can find it in the Outbox.';
const PLANNED = 'This message is already scheduled. To change it, choose Cancel send in Scheduled first.';
const answer = (p: Promise<unknown>) => p.then(() => 'ok', (e: { appError?: { message: string } }) => e.appError?.message ?? String(e));

/** Everything that was ordered goes out, and nothing else stays anywhere. */
async function allOut(): Promise<number> {
  for (const p of await planned()) await call('scheduled.sendNow', { id: p.id });
  await waitFor('out', async () => (await planned()).length === 0 && (await outbox()).length === 0);
  await h.engine.compose.drain();
  await waitFor('no draft left', () => onServer() === 0 && drafts() === 0);
  return smtp.mails.length;
}

describe('two orders for one draft at the same moment', () => {
  it.each([
    ['Send', 'Send', ['ok', 'ok']],
    ['Send later', 'Send later', ['ok', 'ok']],
    ['Send', 'Send later', ['ok', BEING_SENT]],
    ['Send later', 'Send', ['ok', PLANNING]],
  ])('%s and %s: one mail', async (a, b, answers) => {
    const mail = await newMail('At once');
    await save(mail);
    await waitFor('uploaded', () => onServer() === 1);
    const at = Date.now() + HOUR;
    const order = (what: string) => (what === 'Send' ? send(mail) : plan(mail, at));
    expect(await Promise.all([answer(order(a)), answer(order(b))])).toEqual(answers);
    expect((await planned()).length).toBe(a === 'Send later' ? 1 : 0);
    expect(await allOut()).toBe(1);
  });

  it('with another text: the second one is refused, so its window keeps the text', async () => {
    const mail = await newMail('First');
    expect(await Promise.all([answer(send(mail)), answer(send({ ...mail, subject: 'Second' }))])).toEqual(['ok', BEING_SENT]);
    expect(await allOut()).toBe(1);
    expect(smtp.mails[0]!.parsed.subject).toBe('First');
  });

  it('the first one did not work: the second one is taken', async () => {
    const mail = await newMail('Again');
    expect(await answer(send({ ...mail, to: [] }))).toMatch(/recipient/);
    expect(await answer(send(mail))).toBe('ok');
    expect(await allOut()).toBe(1);
  });
});

describe('a later order for the same draft', () => {
  it('is refused while the message waits in the Outbox, and taken after "Undo"', async () => {
    h.settings.undoSendDelayMs = 30_000;
    const mail = await newMail('Undo');
    const { outboxId } = (await send(mail)) as { outboxId: number };
    expect(await answer(send(mail))).toBe(BEING_SENT);
    expect(await answer(plan(mail))).toBe(BEING_SENT);
    await call('outbox.cancel', { outboxId });
    h.settings.undoSendDelayMs = 0;
    expect(await answer(send(mail))).toBe('ok');
    expect(await allOut()).toBe(1);
  });

  it('is refused while the message is scheduled, and taken after "Cancel send"', async () => {
    const mail = await newMail('Plan');
    const { id } = await plan(mail);
    expect(await answer(send(mail))).toBe(PLANNED);
    expect(await answer(plan(mail))).toBe(PLANNED);
    await call('scheduled.cancel', { id });
    expect(await answer(plan(mail))).toBe('ok');
    expect(await planned()).toHaveLength(1);
    expect(await allOut()).toBe(1);
  });

  it('is taken when the message could not be sent', async () => {
    smtp.failNextData(1, 550);
    const mail = await newMail('Refused');
    await send(mail);
    await waitFor('failed', async () => (await outbox())[0]?.state === 'failed');
    expect(await answer(send(mail))).toBe('ok');
    await waitFor('sent', () => smtp.mails.length === 1);
  });
});

describe('a draft of another program that is opened twice', () => {
  it.each(['with', 'without'])('%s a Message-ID: both times it is the same draft, and it is sent once', async (id) => {
    const raw = rawMessage({ subject: 'Elsewhere', text: 'Hello' }).toString();
    imap.deliver('Drafts', { raw: id === 'with' ? raw : raw.replace(/^Message-ID:.*\r?\n/im, ''), flags: ['\\Draft'] });
    const folder = h.folderByRole(accountId, 'drafts').id;
    await h.engine.sessions.get(accountId).syncFolderById(folder, 'user');
    const [row] = await waitFor('listed', () => (h.folderMessages(folder).length === 1 ? h.folderMessages(folder) : null));
    const open = () => call<ComposeDraft>('compose.prepare', { mode: 'new', draftMessageId: row!.id });
    const [first, second] = [await open(), await open()];
    expect(second.draftId).toBe(first.draftId);
    const mail: SendReq = { ...(await newMail('Elsewhere')), draftId: first.draftId, html: '<p>Mine</p>' };
    await save(mail);
    expect((await open()).html).toBe('<p>Mine</p>');
    await waitFor('replaced', () => onServer() === 1);
    expect(await Promise.all([answer(send(mail)), answer(send({ ...mail, html: '<p>x</p>' }))])).toEqual(['ok', BEING_SENT]);
    expect(await allOut()).toBe(1);
  });
});

describe('a newer draft next to a message that waits (versions before 0.9 could leave one)', () => {
  const texts = () => h.engine.ctx.db.prepare("SELECT draft_id AS id, json_extract(content_json, '$.html') AS html FROM draft_state ORDER BY html").all();
  const shown = () => h.folderMessages(h.folderByRole(accountId, 'drafts').id).map((m) => m.snippet).sort();
  const files = () => h.engine.ctx.db.prepare('SELECT count(*) FROM compose_file').pluck().get();

  it.each(['scheduled', 'in the Outbox'])('"Cancel send" of the one %s: both texts are drafts of their own, with their files', async (where) => {
    const { tokenId } = await call<{ tokenId: string }>('compose.attachData', { filename: 'a.txt', contentType: 'text/plain', data: Buffer.from('A') });
    const old = { ...(await newMail('Twice')), html: '<p>1 planned</p>', attachmentTokens: [tokenId] };
    const newer = { ...old, html: '<p>2 newer</p>' };
    const { id } = await plan(old);
    (h.engine.compose as unknown as { saveDraftNow(r: SendReq): void }).saveDraftNow(newer);
    await waitFor('uploaded', () => onServer() === 1);
    await h.engine.compose.drain();
    let draftId: string;
    if (where === 'scheduled') {
      ({ draftId } = await call<{ draftId: string }>('scheduled.cancel', { id }));
    } else {
      smtp.failNextData(1, 451);
      h.engine.ctx.sendRetryDelaysMs = [60_000];
      await call('scheduled.sendNow', { id });
      await waitFor('waits', async () => (await outbox())[0]?.lastError);
      await h.engine.compose.drain();
      ({ draftId } = await call<{ draftId: string }>('outbox.cancel', { outboxId: (await outbox())[0]!.id }));
    }
    expect(draftId).not.toBe(old.draftId);
    expect(texts()).toEqual([{ id: draftId, html: old.html }, { id: old.draftId, html: newer.html }]);
    expect(shown()).toEqual(['1 planned', '2 newer']);
    const again = await call<ComposeDraft>('compose.prepare', { mode: 'new', draftId });
    expect([again.html, again.attachments.length]).toEqual([old.html, 1]);
    await waitFor('both on the server', () => onServer() === 2);
    await h.engine.compose.drain();

    // "Undo" of the cancel: scheduled again, and the newer one stays as it is.
    const p = await call<ScheduledItem>('scheduled.create', { draftId, sendAt: Date.now() + HOUR });
    expect(texts()).toEqual([{ id: old.draftId, html: newer.html }]);
    await call('scheduled.sendNow', { id: p.id });
    await waitFor('out', async () => (await planned()).length === 0 && (await outbox()).length === 0);
    await h.engine.compose.drain();
    expect(files()).toBe(1); // (the newer one still needs it)
    expect(await answer(send(newer))).toBe('ok');
    expect(await allOut()).toBe(2);
    expect(smtp.mails.map((m) => [m.parsed.text?.trim(), m.parsed.attachments.length])).toEqual([['1 planned', 1], ['2 newer', 1]]);
    expect(files()).toBe(0);
  });

  it.each(['refused', 'perhaps sent'])('that came from the schedule and was %s: both texts stay, and each is a message of its own', async (how) => {
    const old = { ...(await newMail('Twice')), html: '<p>1 planned</p>' };
    const newer = { ...old, html: '<p>2 newer</p>' };
    await save(old);
    const mid = () => h.engine.ctx.db.prepare('SELECT message_id FROM draft_state WHERE draft_id = ?').pluck().get(old.draftId);
    const first = mid();
    const { id } = await plan(old);
    // (An old version that stopped between the two steps: the draft still has the Message-ID of the plan.)
    (h.engine.compose as unknown as { saveDraftNow(r: SendReq): void }).saveDraftNow(newer);
    h.engine.ctx.db.prepare('UPDATE draft_state SET message_id = ? WHERE draft_id = ?').run(first, old.draftId);
    if (how === 'refused') smtp.failNextData(1, 550);
    else smtp.nextData('acceptThenDrop');
    await call('scheduled.sendNow', { id });
    await waitFor('failed', async () => (await outbox())[0]?.state === 'failed');
    await h.engine.compose.drain();
    const { draftId } = await call<{ draftId: string }>('outbox.cancel', { outboxId: (await outbox())[0]!.id });
    expect(texts()).toEqual([{ id: draftId, html: old.html }, { id: old.draftId, html: newer.html }]);
    expect(draftId).not.toBe(old.draftId);
    if (how === 'perhaps sent') expect(mid()).not.toBe(first); // (servers drop a second mail with the same one)
    const before = smtp.mails.length;
    expect(await answer(send({ ...old, draftId }))).toBe('ok');
    expect(await answer(send(newer))).toBe('ok');
    await waitFor('both sent', () => smtp.mails.length === before + 2);
    expect(new Set(smtp.mails.map((m) => m.parsed.messageId)).size).toBe(smtp.mails.length);
  });

  it('with the same text: it stays one draft with one copy', async () => {
    const mail = await newMail('Same');
    const { id } = await plan(mail);
    (h.engine.compose as unknown as { saveDraftNow(r: SendReq): void }).saveDraftNow(mail);
    await waitFor('uploaded', () => onServer() === 1);
    await h.engine.compose.drain();
    expect(await call('scheduled.cancel', { id })).toMatchObject({ draftId: mail.draftId });
    await h.engine.compose.drain();
    await later();
    expect([drafts(), onServer()]).toEqual([1, 1]);
  });
});

describe('a save after "Send later"', () => {
  it('of the same text does nothing', async () => {
    const mail = await newMail('Same');
    await save(mail);
    await waitFor('uploaded', () => onServer() === 1);
    expect(await Promise.all([answer(plan(mail)), answer(save(mail))])).toEqual(['ok', 'ok']);
    expect(await answer(save(mail))).toBe('ok');
    await later();
    await waitFor('no copy', () => onServer() === 0);
    expect([drafts(), (await planned()).length]).toEqual([0, 1]);
    expect(await allOut()).toBe(1);
  });

  it('while the message is being built is a real save: when it cannot be scheduled, the text is still there', async () => {
    const mail = await newMail('Kept');
    const nobody = { ...mail, to: [] };
    expect(await Promise.all([answer(plan(nobody)), answer(save(nobody))])).toEqual([expect.stringMatching(/recipient/), 'ok']);
    expect([drafts(), (await planned()).length]).toEqual([1, 0]);
  });

  it('of another text is refused, so its window keeps the text', async () => {
    const mail = await newMail('Other');
    const other = { ...mail, html: '<p>More</p>' };
    expect(await Promise.all([answer(plan(mail)), answer(plan(other)), answer(save(other))])).toEqual(['ok', PLANNING, PLANNING]);
    expect(await answer(save(other))).toBe(PLANNED);
    await later();
    expect([drafts(), onServer(), (await planned()).length]).toEqual([0, 0, 1]);
  });

  it('is a normal save again when the message was cancelled, also out of the Outbox', async () => {
    const mail = await newMail('Back');
    await plan(mail);
    smtp.failNextData(1, 451);
    h.engine.ctx.sendRetryDelaysMs = [60_000];
    await call('scheduled.sendNow', { id: (await planned())[0]!.id });
    await waitFor('waits', async () => (await outbox())[0]?.lastError);
    await h.engine.compose.drain();
    expect(await call('outbox.cancel', { outboxId: (await outbox())[0]!.id })).toEqual({ draftId: mail.draftId });
    expect([drafts(), (await planned()).length]).toEqual([1, 0]);
    expect(await answer(save({ ...mail, subject: 'Back again' }))).toBe('ok');
    await waitFor('on the server', () => onServer() === 1);
    expect(h.folderMessages(h.folderByRole(accountId, 'drafts').id).map((m) => m.subject)).toEqual(['Back again']);
  });
});
