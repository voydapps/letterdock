// The engine side of quitting: mail inside the undo delay leaves now, mail without a connection waits for the
// next start, and closing never takes longer than its limit. (The order of the steps: tests/unit/quitFlow.test.ts.)
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QuitInfo, SendNowResult } from '../../src/shared/internal';
import type { ComposeDraft, OutboxItem, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(async () => {
  smtp?.dropConnections(); // a send that hangs on purpose ends now
  for (const h of harnesses.splice(0)) await h.cleanup();
  await imap?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  imap = smtp = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

const call = <T>(h: Harness, ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const quiet = (ms = 400) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'Hello', messageId: '<hello@x>' }) }] });
  smtp = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'letterdock-quit-'));
  dirs.push(dir);
  const extra = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map<string, string>(), settings: { undoSendDelayMs: 30_000 } };
  const h = await createHarness(imap, { smtp, ...extra });
  harnesses.push(h);
  const acc = await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } });
  await waitFor('synced', () => h.inboxMessages(acc.id).length === 1);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(acc.id, 'sent'));
  await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
  return { h, acc, extra };
}

async function send(h: Harness, accountId: string, subject = 'Bye'): Promise<void> {
  const d = await call<ComposeDraft>(h, 'compose.prepare', { mode: 'new', accountId });
  const req: SendReq = { draftId: d.draftId, accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject, html: '<p>t</p>', attachmentTokens: [] };
  await call(h, 'compose.send', req);
}

/** The app is started again on the same data. */
async function restart(extra: object): Promise<Harness> {
  harnesses.length = 0;
  const h = await createHarness(imap!, { smtp: smtp!, ...extra });
  harnesses.push(h);
  h.engine.start();
  return h;
}

describe('quitting with mail in the undo delay', () => {
  it('online: it leaves now, with its copy in Sent, and nothing is sent at the next start', async () => {
    const { h, acc, extra } = await boot();
    await send(h, acc.id);
    await send(h, acc.id, 'Bye 2');
    expect(await call<QuitInfo>(h, 'quit.info')).toEqual({ scheduled: 0, waiting: 0, ready: 2 });
    expect(smtp!.mails).toHaveLength(0);
    expect(await call<SendNowResult>(h, 'quit.sendNow', { limitMs: 10_000 })).toEqual({ unsent: 0, failed: 0 });
    expect(smtp!.mails).toHaveLength(2);
    expect(imap!.mailbox('Sent').messages).toHaveLength(2);
    await h.engine.shutdown(8000);
    const h2 = await restart(extra);
    await waitFor('online', () => h2.engine.sessions.statuses()[0]?.state === 'online');
    await quiet();
    expect(smtp!.mails).toHaveLength(2);
    expect(await call(h2, 'outbox.list')).toEqual([]);
  });

  it('offline: counted for the question, not tried, and sent once at the next start', async () => {
    const { h, acc, extra } = await boot();
    await call(h, 'system.networkChanged', { online: false });
    await waitFor('offline', () => h.engine.sessions.statuses()[0]?.state === 'offline');
    await send(h, acc.id);
    expect(await call<QuitInfo>(h, 'quit.info')).toEqual({ scheduled: 0, waiting: 1, ready: 0 });
    expect(await call<SendNowResult>(h, 'quit.sendNow', { limitMs: 5000 })).toEqual({ unsent: 1, failed: 0 });
    expect(smtp!.mails).toHaveLength(0);
    await h.engine.shutdown(8000);

    const h2 = await restart(extra);
    const [item] = await call<OutboxItem[]>(h2, 'outbox.list');
    expect(item).toMatchObject({ state: 'queued', attempts: 0 });
    await call(h2, 'outbox.retry', { outboxId: item!.id }); // instead of waiting 30 s for the end of the delay
    await waitFor('sent', () => smtp!.mails.length === 1);
    await waitFor('done', async () => (await call<OutboxItem[]>(h2, 'outbox.list')).length === 0);
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
  });

  it('a scheduled message is counted when it is due within a day', async () => {
    const { h, acc } = await boot();
    const d = await call<ComposeDraft>(h, 'compose.prepare', { mode: 'new', accountId: acc.id });
    const draft: SendReq = { draftId: d.draftId, accountId: acc.id, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject: 'S', html: '', attachmentTokens: [] };
    await call(h, 'scheduled.create', { draftId: d.draftId, sendAt: Date.now() + 3_600_000, draft });
    expect(await call<QuitInfo>(h, 'quit.info')).toEqual({ scheduled: 1, waiting: 0, ready: 0 });
  });

  it('a refused message is reported, so the app can ask before it closes', async () => {
    const { h, acc } = await boot();
    h.engine.ctx.sendRetryDelaysMs = [];
    smtp!.failNextData(1, 554);
    await send(h, acc.id);
    expect(await call<SendNowResult>(h, 'quit.sendNow', { limitMs: 5000 })).toEqual({ unsent: 0, failed: 1 });
  });

  it('a temporary refusal while closing keeps the message in the queue, never "failed"', async () => {
    const { h, acc, extra } = await boot();
    h.engine.ctx.sendRetryDelaysMs = [60_000, 60_000];
    smtp!.failNextData(1, 451);
    await send(h, acc.id);
    expect(await call<SendNowResult>(h, 'quit.sendNow', { limitMs: 5000 })).toEqual({ unsent: 1, failed: 0 });
    await h.engine.shutdown(8000);
    const h2 = await restart(extra);
    expect((await call<OutboxItem[]>(h2, 'outbox.list'))[0]).toMatchObject({ state: 'queued', attempts: 1 });
  });
});

describe('the limit of a shutdown', () => {
  it('nothing pending: well under a second', async () => {
    const { h } = await boot();
    await quiet(200);
    const t0 = performance.now();
    await h.engine.shutdown(8000);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(h.engine.ctx.db.open).toBe(false);
  });

  it('a server that never answers: both limits hold, and the next start asks instead of sending again', async () => {
    const { h, acc, extra } = await boot();
    smtp!.nextData('acceptThenHold');
    await send(h, acc.id);
    let t0 = performance.now();
    expect(await call<SendNowResult>(h, 'quit.sendNow', { limitMs: 600 })).toEqual({ unsent: 1, failed: 0 });
    expect(performance.now() - t0).toBeLessThan(1500);
    t0 = performance.now();
    await h.engine.shutdown(1500);
    expect(performance.now() - t0).toBeLessThan(2500);
    // The process would be ended here. Its data is what the next start finds.
    const h2 = await restart(extra);
    await waitFor('asks', async () => (await call<OutboxItem[]>(h2, 'outbox.list'))[0]?.maybeSent);
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
    smtp!.dropConnections();
    await h.engine.compose.drain();
    h.engine.ctx.db.close();
  });
});
