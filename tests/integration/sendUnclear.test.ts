// The connection breaks after the whole message was given to the server: Letterdock never tries again by
// itself. It looks into the Sent folder and else asks the user. (Crashes: sendCrash.test.ts.)
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ComposeDraft, OutboxItem, ScheduledItem, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
  await imap?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  imap = smtp = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const call = <T>(h: Harness, ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const outbox = (h: Harness) => call<OutboxItem[]>(h, 'outbox.list');
const quiet = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const midOf = (raw: unknown) => /^Message-ID:\s*(<[^>]+>)/im.exec(String(raw))![1]!;

async function boot(o: { settings?: Record<string, unknown>; connTimings?: HarnessOptions['connTimings'] } = {}) {
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'Hello', messageId: '<hello@x>' }) }] });
  smtp = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'letterdock-unclear-'));
  dirs.push(dir);
  const extra = { dbFile: join(dir, 'mail.db'), dataDir: dir, secrets: new Map<string, string>() };
  const h = await createHarness(imap, { smtp, settings: o.settings, connTimings: o.connTimings, ...extra });
  harnesses.push(h);
  h.engine.ctx.draftPushDelayMs = 0;
  h.engine.ctx.sentCheckDelaysMs = [0, 150, 150, 150];
  const acc = await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } });
  await waitFor('synced', () => h.inboxMessages(acc.id).length === 1);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(acc.id, 'sent'));
  await waitFor('online', () => h.engine.sessions.statuses()[0]?.state === 'online');
  return { h, acc, extra };
}

async function newReq(h: Harness, accountId: string, subject = 'Once'): Promise<SendReq> {
  const d = await call<ComposeDraft>(h, 'compose.prepare', { mode: 'new', accountId });
  return { draftId: d.draftId, accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject, html: '<p>t</p>', attachmentTokens: [] };
}

describe('no answer after the whole message', () => {
  it('is not sent again; the Outbox asks; "Send again" keeps the Message-ID', async () => {
    const { h, acc } = await boot();
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    const item = await waitFor('asks', async () => (await outbox(h)).find((o) => o.maybeSent));
    expect(item).toMatchObject({ state: 'failed', lastError: expect.stringContaining('before it confirmed') });
    const events = h.eventsOfType('send:result');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ ok: false, maybeSent: true });
    await quiet(700); // the retry delays of the test engine are 30 ms: a blind retry would show here
    expect(smtp!.mails).toHaveLength(1);
    h.engine.compose.onOnline();
    await quiet();
    expect(smtp!.mails).toHaveLength(1);

    await call(h, 'outbox.retry', { outboxId: item.id });
    await waitFor('sent by the user', () => smtp!.mails.length === 2);
    expect(midOf(smtp!.mails[1]!.raw)).toBe(midOf(smtp!.mails[0]!.raw));
    await waitFor('outbox empty', async () => (await outbox(h)).length === 0);
  });

  it('a copy that shows up in Sent later answers the question by itself', async () => {
    const { h, acc } = await boot();
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('asks', async () => (await outbox(h)).some((o) => o.maybeSent));
    imap!.deliver('Sent', { raw: smtp!.mails[0]!.raw.toString('utf8') });
    await waitFor('settled', async () => (await outbox(h)).length === 0);
    expect(h.eventsOfType('send:result').at(-1)).toMatchObject({ ok: true });
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
    expect(imap!.mailbox('Sent').messages).toHaveLength(1);
  });

  it('"Send again" looks into Sent one last time and does not send what is there', async () => {
    const { h, acc } = await boot();
    h.engine.ctx.sentCheckDelaysMs = [0];
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    const item = await waitFor('asks', async () => (await outbox(h)).find((o) => o.maybeSent));
    await quiet(); // the automatic look is over
    imap!.deliver('Sent', { raw: smtp!.mails[0]!.raw.toString('utf8') });
    await call(h, 'outbox.retry', { outboxId: item.id });
    await waitFor('settled', async () => (await outbox(h)).length === 0);
    expect(smtp!.mails).toHaveLength(1);
  });

  it('a Sent folder that cannot be searched is not taken for "not there"', async () => {
    const { h, acc } = await boot();
    imap!.rejectCommands(['UID SEARCH']);
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('asks', async () => (await outbox(h)).some((o) => o.maybeSent));
    await quiet(700);
    expect(smtp!.mails).toHaveLength(1);
    expect((await outbox(h))[0]!.maybeSent).toBe(true);
  });

  it('a look that could not be done is repeated soon and does not use up a try', async () => {
    const { h, acc } = await boot();
    h.engine.ctx.sentCheckDelaysMs = [0]; // one try
    h.engine.ctx.sentLookRetryMs = [50, 50, 50];
    smtp!.onMail = (m) => void imap!.deliver('Sent', { raw: m.raw.toString('utf8') });
    imap!.rejectNext(['UID SEARCH'], { times: 2, text: 'Server busy, try again later' });
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('settled', async () => smtp!.mails.length > 0 && (await outbox(h)).length === 0, 3000);
    expect(h.eventsOfType('send:result').at(-1)).toMatchObject({ ok: true });
    expect(smtp!.mails).toHaveLength(1);
    expect(imap!.mailbox('Sent').messages).toHaveLength(1);
  });

  it('the account goes offline during the only look: the question is answered after the reconnect', async () => {
    const { h, acc } = await boot();
    h.engine.ctx.sentCheckDelaysMs = [0];
    h.engine.ctx.sentLookRetryMs = [50, 50, 50];
    smtp!.onMail = (m) => void imap!.deliver('Sent', { raw: m.raw.toString('utf8') });
    const held = imap!.holdCommands(['UID SEARCH']);
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('the look is on its way', () => held.held() === 1);
    await call(h, 'system.networkChanged', { online: false });
    await quiet(500);
    expect((await outbox(h))[0]).toMatchObject({ state: 'failed', maybeSent: true });
    held.release();
    await call(h, 'system.networkChanged', { online: true });
    await waitFor('settled', async () => (await outbox(h)).length === 0, 10_000);
    expect(smtp!.mails).toHaveLength(1);
    expect(imap!.mailbox('Sent').messages).toHaveLength(1);
  });

  it('looks that never work come to an end; the message stays and is not sent again', async () => {
    const { h, acc } = await boot();
    h.engine.ctx.sentCheckDelaysMs = [0, 50];
    h.engine.ctx.sentLookRetryMs = [20, 20];
    let looks = 0;
    imap!.raw.commandChecks.push((_c, p) => void (/SEARCH/i.test(p.command ?? '') && looks++));
    imap!.rejectCommands(['UID SEARCH']);
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('all looks', () => looks >= 6);
    await quiet(500);
    expect(looks).toBe(6); // two tries, each repeated twice
    expect(smtp!.mails).toHaveLength(1);
    expect((await outbox(h))[0]!.maybeSent).toBe(true);
  });

  it('"Send again" when Sent cannot be searched: not sent, the Outbox says why; the second time it is sent', async () => {
    const { h, acc } = await boot();
    h.engine.ctx.sentCheckDelaysMs = [0];
    h.engine.ctx.sentLookRetryMs = [];
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    const item = await waitFor('asks', async () => (await outbox(h)).find((o) => o.maybeSent));
    await quiet();
    imap!.rejectCommands(['UID SEARCH']);
    expect(h.eventsOfType('send:result').at(-1)).not.toHaveProperty('notLooked');
    await call(h, 'outbox.retry', { outboxId: item.id });
    await waitFor('asks again', async () => (await outbox(h)).some((o) => o.maybeSent && /could not look into your Sent folder/.test(o.lastError ?? '')));
    expect(h.eventsOfType('send:result').at(-1)).toMatchObject({ ok: false, maybeSent: true, notLooked: true });
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
    // The user knows it now. A passing problem in between does not ask a third time.
    let once = true;
    const real = h.engine.ctx.secrets.getCredential;
    h.engine.ctx.secrets.getCredential = async (id, f) => {
      if (once) {
        once = false;
        throw Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });
      }
      return real(id, f);
    };
    await call(h, 'outbox.retry', { outboxId: item.id });
    await waitFor('sent', () => smtp!.mails.length === 2);
    expect(once).toBe(false);
    expect(midOf(smtp!.mails[1]!.raw)).toBe(midOf(smtp!.mails[0]!.raw));
    await waitFor('outbox empty', async () => (await outbox(h)).length === 0);
  });

  it('logins are held back for a long time: the looks start again after that, and none costs a login', async () => {
    const { h, acc } = await boot({ connTimings: { busyDelaysMs: [3000], busyGapMs: { auto: 100, user: 100 } } });
    h.engine.ctx.sentCheckDelaysMs = [0]; // one try
    h.engine.ctx.sentLookRetryMs = [20, 20];
    smtp!.onMail = (m) => void imap!.deliver('Sent', { raw: m.raw.toString('utf8') });
    // The main connection stays up; a new work connection is refused.
    const session = h.engine.sessions.get(acc.id) as unknown as {
      pool: { dropIdle(): void; active: number };
      needBootstrap: boolean;
      hold: unknown;
      run(p: 'user', f: (c: { noop(): Promise<void> }) => Promise<void>): Promise<void>;
    };
    await quiet();
    await waitFor('first sync over', () => !session.needBootstrap && session.pool.active === 0);
    imap!.onLogin(() => ({ code: 'ALERT', text: 'Too many simultaneous connections. (Failure)' }));
    session.pool.dropIdle();
    await session.run('user', (c) => c.noop()).catch(() => undefined);
    expect(session.hold).not.toBeNull();
    const before = imap!.loginCount();
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('asks', async () => (await outbox(h)).some((o) => o.maybeSent));
    await quiet(800);
    expect(h.engine.sessions.statuses()[0]!.state).toBe('online');
    expect(imap!.loginCount()).toBe(before);
    imap!.onLogin(() => null);
    // The next login that the account planned by itself works.
    await waitFor('settled', async () => (await outbox(h)).length === 0, 8000);
    expect(imap!.loginCount()).toBe(before + 1);
    expect(smtp!.mails).toHaveLength(1);
  });

  it('a scheduled message ends in the same state, and Delete really ends it', async () => {
    const { h, acc } = await boot();
    const draft = await newReq(h, acc.id, 'Planned');
    const s = await call<ScheduledItem>(h, 'scheduled.create', { draftId: draft.draftId, sendAt: Date.now() + 60_000, draft });
    smtp!.nextData('acceptThenDrop');
    await call(h, 'scheduled.sendNow', { id: s.id });
    const item = await waitFor('asks', async () => (await outbox(h)).find((o) => o.maybeSent));
    expect(await call(h, 'scheduled.list', {})).toEqual([]);
    expect(h.eventsOfType('scheduled:failed')).toHaveLength(0);
    await quiet();
    const r = await call<{ draftId: string | null }>(h, 'outbox.cancel', { outboxId: item.id });
    await call(h, 'compose.discard', { draftId: r.draftId });
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
    expect(await outbox(h)).toEqual([]);
  });

  it('writing the message again from its draft gives it a new Message-ID', async () => {
    const { h, acc } = await boot();
    const req = await newReq(h, acc.id);
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', req);
    await waitFor('asks', async () => (await outbox(h)).some((o) => o.maybeSent));
    await call(h, 'compose.send', { ...req, subject: 'Once, corrected' });
    await waitFor('second mail', () => smtp!.mails.length === 2);
    expect(midOf(smtp!.mails[1]!.raw)).not.toBe(midOf(smtp!.mails[0]!.raw));
  });
});

describe('trouble after the server said yes', () => {
  it('no connection for the copy in Sent: the message is not sent again, the copy follows when online', async () => {
    const { h, acc } = await boot();
    await call(h, 'system.networkChanged', { online: false });
    await waitFor('offline', () => h.engine.sessions.statuses()[0]?.state === 'offline');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('sent', () => h.eventsOfType('send:result').some((e) => e.ok));
    expect(await outbox(h)).toEqual([]);
    expect(imap!.mailbox('Sent').messages).toHaveLength(0);
    await quiet();
    await call(h, 'system.networkChanged', { online: true });
    await waitFor('copy in Sent', () => imap!.mailbox('Sent').messages.length === 1);
    await quiet();
    expect(imap!.mailbox('Sent').messages).toHaveLength(1);
    expect(smtp!.mails).toHaveLength(1);
  });

  it('the server refuses the copy: sent once, nothing left behind', async () => {
    const { h, acc } = await boot();
    imap!.rejectCommands(['APPEND'], 'No more space');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('sent', () => h.eventsOfType('send:result').some((e) => e.ok));
    await waitFor('row gone', () => (h.engine.ctx.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n === 0);
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
  });

  it('a database error in the follow-up work never sends again; the work is done at the next start', async () => {
    const { h, acc, extra } = await boot();
    const settle = h.engine.ctx.messages.deleteById.bind(h.engine.ctx.messages);
    const req = await newReq(h, acc.id);
    await call(h, 'compose.saveDraft', req);
    await waitFor('server draft', () => imap!.mailbox('Drafts').messages.length === 1);
    h.engine.ctx.messages.deleteById = () => {
      throw new Error('database is locked');
    };
    await call(h, 'compose.send', req);
    await waitFor('told', () => h.eventsOfType('send:result').some((e) => e.ok));
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
    h.engine.ctx.messages.deleteById = settle;
    await h.engine.shutdown();
    harnesses.length = 0;
    const h2 = await createHarness(imap!, { smtp: smtp!, ...extra });
    harnesses.push(h2);
    h2.engine.start();
    await waitFor('draft gone', () => imap!.mailbox('Drafts').messages.length === 0);
    await waitFor('copy in Sent', () => imap!.mailbox('Sent').messages.length === 1);
    expect(smtp!.mails).toHaveLength(1);
  });
});

describe('the disk is full in the middle of a send (R8)', () => {
  /** The next `times` writes of an Outbox row that match fail like a full disk. */
  function full(h: Harness, times: number, when: (p: Record<string, unknown>) => boolean): void {
    const repo = (h.engine.compose as unknown as { repo: { updateOutbox(id: number, p: Record<string, unknown>): void } }).repo;
    const real = repo.updateOutbox.bind(repo);
    repo.updateOutbox = (id, p) => {
      if (times > 0 && when(p)) {
        times--;
        throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      }
      real(id, p);
    };
    (h.engine.ctx as { outboxRetryMs?: number }).outboxRetryMs = 150;
  }

  it('the server refused it for now, and that cannot be written down: tried again, sent once', async () => {
    const { h, acc } = await boot();
    full(h, 1, (p) => p['state'] === 'queued');
    smtp!.dropConnections();
    h.engine.ctx.secrets.getCredential = (() => {
      const real = h.engine.ctx.secrets.getCredential.bind(h.engine.ctx.secrets);
      let first = true;
      return async (id: string, f?: boolean) => {
        if (first) {
          first = false;
          throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
        }
        return real(id, f);
      };
    })();
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('sent', () => smtp!.mails.length === 1);
    await waitFor('outbox empty', async () => (await outbox(h)).length === 0);
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
  });

  it('no answer from the server, and that cannot be written down: the user is asked a moment later', async () => {
    const { h, acc } = await boot();
    full(h, 1, (p) => p['maybe_sent'] === 1);
    smtp!.nextData('acceptThenDrop');
    await call(h, 'compose.send', await newReq(h, acc.id));
    await waitFor('asks', async () => (await outbox(h)).some((o) => o.maybeSent));
    await quiet();
    expect(smtp!.mails).toHaveLength(1);
  });
});

describe('damaged Outbox rows', () => {
  it('are set aside, visible, deletable, and do not stop the others', async () => {
    const { h, acc } = await boot({ settings: { undoSendDelayMs: 1500 } });
    const a = await call<{ outboxId: number }>(h, 'compose.send', await newReq(h, acc.id, 'broken'));
    await call(h, 'compose.send', await newReq(h, acc.id, 'fine'));
    h.engine.ctx.db.prepare(`UPDATE outbox SET meta_json = '{"req":{"to":5}}' WHERE id = ?`).run(a.outboxId);
    await waitFor('the good one left', () => smtp!.mails.length === 1);
    expect(smtp!.mails[0]!.parsed.subject).toBe('fine');
    const item = await waitFor('set aside', async () => (await outbox(h)).find((o) => o.id === a.outboxId && o.state === 'failed'));
    expect(item).toMatchObject({ damaged: true, lastError: expect.stringContaining('damaged') });
    await expect(call(h, 'outbox.retry', { outboxId: a.outboxId })).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
    await call(h, 'outbox.cancel', { outboxId: a.outboxId });
    expect((await outbox(h)).some((o) => o.id === a.outboxId)).toBe(false);
  });

  it('a missing or empty message file is a clear failure, not an empty mail', async () => {
    const { h, acc } = await boot({ settings: { undoSendDelayMs: 800 } });
    const a = await call<{ outboxId: number }>(h, 'compose.send', await newReq(h, acc.id, 'gone'));
    const { raw_path } = h.engine.ctx.db.prepare('SELECT raw_path FROM outbox WHERE id = ?').get(a.outboxId) as { raw_path: string };
    await writeFile(raw_path, '');
    const item = await waitFor('failed', async () => (await outbox(h)).find((o) => o.state === 'failed'));
    expect(item.lastError).toMatch(/file is missing/);
    expect(smtp!.mails).toHaveLength(0);
  });

  it('a failed scheduled message can still be edited: its text comes back as a draft', async () => {
    const { h, acc } = await boot();
    const draft = await newReq(h, acc.id, 'Refused');
    const s = await call<ScheduledItem>(h, 'scheduled.create', { draftId: draft.draftId, sendAt: Date.now() + 60_000, draft });
    smtp!.failNextData(9, 554);
    await call(h, 'scheduled.sendNow', { id: s.id });
    const item = await waitFor('failed', async () => (await outbox(h)).find((o) => o.state === 'failed'));
    const r = await call<{ draftId: string | null }>(h, 'outbox.cancel', { outboxId: item.id });
    const d = await call<ComposeDraft>(h, 'compose.prepare', { mode: 'new', draftId: r.draftId! });
    expect(d.subject).toBe('Refused');
  });
});
