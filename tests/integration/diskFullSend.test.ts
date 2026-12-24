// The database cannot take a change because the disk is full, at any step of "Send", "Send later" and of a draft
// upload: a message is never left half planned, is never sent twice, and a draft still gets to the server.
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ComposeDraft, OutboxItem, ScheduledItem, SendReq } from '../../src/shared/ipc';
import { DISK_FULL_TEXT } from '../../src/shared/errors';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let imap: FakeImapServer;
let smtp: FakeSmtpServer;
let h: Harness;
let accountId: string;
let back: (() => void) | null = null;
const lost: unknown[] = [];
const note = (e: unknown) => void lost.push(e);
const call = <T = unknown>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;

beforeEach(async () => {
  lost.length = 0;
  process.on('unhandledRejection', note);
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  smtp = await startFakeSmtp();
  h = await createHarness(imap, { smtp, sendRetryDelaysMs: [30], scheduledSpacingMs: 0 });
  Object.assign(h.engine.ctx, { draftPushDelayMs: 0, draftRetryMs: 50 });
  accountId = (await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } })).id;
  await waitForInboxCursors(h, [accountId]);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(accountId, 'drafts') && h.engine.ctx.folders.rowByRole(accountId, 'sent'));
  await h.engine.actions.drain();
});
afterEach(async () => {
  back?.();
  back = null;
  await h.engine.compose.shutdown().catch(() => undefined);
  await h.cleanup();
  await imap.close();
  await smtp.close();
  process.off('unhandledRejection', note);
  expect(lost).toEqual([]);
});

const full = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });

/** From write number `from` on nothing gets into the database. `count` is how many were tried. */
function fullFrom(from: number): { count: number } {
  const { db } = h.engine.ctx;
  const seen = { count: 0 };
  const prepare = db.prepare;
  const block = () => {
    if (++seen.count >= from) throw full();
  };
  db.prepare = ((sql: string) => {
    const s = prepare.call(db, sql);
    if (!/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) return s;
    return new Proxy(s, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if (k === 'run' || k === 'get' || k === 'all') block();
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
  }) as typeof db.prepare;
  back = () => void (db.prepare = prepare);
  return seen;
}

/** Every statement works, but no transaction can be finished (COMMIT, the WAL file). */
function commitFails(): void {
  const { db } = h.engine.ctx;
  const transaction = db.transaction;
  db.transaction = ((fn: (...a: unknown[]) => unknown) => {
    let outer = false; // (the COMMIT comes at the end of the outermost one)
    const run = transaction.call(db, (...a: unknown[]) => {
      const last = outer;
      const res = fn(...a);
      if (last) throw full();
      return res;
    });
    return (...a: unknown[]) => {
      outer = !db.inTransaction;
      return run(...a);
    };
  }) as unknown as typeof db.transaction;
  back = () => void (db.transaction = transaction);
}

const room = () => {
  back?.();
  back = null;
};

async function newMail(subject: string): Promise<SendReq> {
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
  return { draftId: d.draftId, accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject, html: '<p>Hi</p>', attachmentTokens: [] };
}
const onServer = () => imap.mailbox('Drafts').messages.length;
const planned = () => call<ScheduledItem[]>('scheduled.list');
const files = (dir: string) => readdir(join(h.dataDir, dir)).catch(() => [] as string[]);
const plan = (mail: SendReq) => call<ScheduledItem>('scheduled.create', { draftId: mail.draftId, sendAt: Date.now() + 3_600_000, draft: mail });

describe('Send later', () => {
  it('stopped at any write: nothing is planned, the draft is still there, and it is sent once', async () => {
    let steps = 0;
    for (let from = 1; ; from++) {
      const mail = await newMail(`Later ${from}`);
      await call('compose.saveDraft', mail);
      await waitFor('uploaded', () => onServer() === 1);
      await h.engine.compose.drain();
      const seen = fullFrom(from);
      const res = await plan(mail).then(() => 'planned', (e: { appError?: { message: string } }) => e.appError?.message ?? String(e));
      room();
      if (seen.count < from) {
        expect(res).toBe('planned');
        break;
      }
      steps++;
      expect({ from, res, planned: (await planned()).length, files: await files('scheduled') }).toEqual({ from, res: DISK_FULL_TEXT, planned: 0, files: [] });
      expect(h.folderMessages(h.folderByRole(accountId, 'drafts').id).map((m) => m.subject)).toEqual([`Later ${from}`]);
      const item = await plan(mail);
      expect(await planned()).toHaveLength(1);
      await call('scheduled.sendNow', { id: item.id });
      await waitFor('sent', () => smtp.mails.length === steps);
      await waitFor('done', async () => (await planned()).length === 0 && (await call<OutboxItem[]>('outbox.list')).length === 0);
      await waitFor('no copy left', () => onServer() === 0);
    }
    expect(steps).toBeGreaterThan(2);
    expect(smtp.mails).toHaveLength(steps);
  });

  it.each(['planned', 'in the Outbox'])('"Cancel send" of a message that is %s, stopped at any write: it stays there or is a draft, never both and never gone', async (where) => {
    const drafts = () => h.folderMessages(h.folderByRole(accountId, 'drafts').id).length;
    let steps = 0;
    for (let from = 1; ; from++) {
      const item = await plan(await newMail(`Cancel ${from}`));
      const outbox = () => call<OutboxItem[]>('outbox.list');
      if (where !== 'planned') {
        smtp.failNextData(10);
        await call('scheduled.sendNow', { id: item.id });
        await waitFor('failed', async () => (await outbox())[0]?.state === 'failed');
        await waitFor('only there', async () => (await planned()).length === 0);
      }
      const waiting = async () => (where === 'planned' ? await planned() : await outbox());
      const cancel = async () => {
        const [m] = await waiting();
        return where === 'planned' ? call('scheduled.cancel', { id: m!.id }) : call('outbox.cancel', { outboxId: m!.id });
      };
      const seen = fullFrom(from);
      const res = await cancel().then(() => 'draft', () => 'planned');
      room();
      expect({ from, planned: (await waiting()).length, drafts: drafts() }).toEqual({ from, planned: res === 'planned' ? 1 : 0, drafts: res === 'planned' ? 0 : 1 });
      if (seen.count < from) break;
      steps++;
      if (res === 'planned') await cancel();
      expect([(await waiting()).length, drafts()]).toEqual([0, 1]);
      await h.engine.compose.drain();
      await call('compose.discard', { draftId: item.draftId });
      await waitFor('gone', () => onServer() === 0);
    }
    expect(steps).toBeGreaterThan(2);
  });

  it.each(['planned', 'queued in the Outbox'])('"Cancel send" of a message that is %s, when nothing can be committed: nothing is lost, and it is sent once', async (where) => {
    const mail = await newMail('Commit');
    const item = await plan(mail);
    const outbox = () => call<OutboxItem[]>('outbox.list');
    if (where !== 'planned') {
      h.engine.ctx.sendRetryDelaysMs = [60_000];
      smtp.failNextData(1, 451);
      await call('scheduled.sendNow', { id: item.id });
      await waitFor('waits for the next try', async () => (await outbox())[0]?.state === 'queued' && (await outbox())[0]!.lastError !== null);
      await h.engine.compose.drain();
      expect(h.engine.ctx.db.prepare('SELECT status FROM scheduled_send').pluck().get()).toBe('sending');
    }
    const kept = () => files('scheduled');
    const [file] = await kept();
    commitFails();
    const cancel = where === 'planned' ? call('scheduled.cancel', { id: item.id }) : call('outbox.cancel', { outboxId: (await outbox())[0]!.id });
    await expect(cancel).rejects.toMatchObject({ appError: { message: DISK_FULL_TEXT } });
    room();
    await new Promise((r) => setTimeout(r, 50));
    expect(await kept()).toEqual([file]);
    expect((h.engine.scheduled as unknown as { active: Set<number> }).active.has(item.id)).toBe(where !== 'planned');
    if (where === 'planned') await call('scheduled.sendNow', { id: item.id });
    else await call('outbox.retry', { outboxId: (await outbox())[0]!.id });
    await waitFor('sent', () => smtp.mails.length === 1);
    await waitFor('done', async () => (await planned()).length === 0 && (await outbox()).length === 0);
    await waitFor('no file', async () => (await kept()).length === 0);
    expect(smtp.mails).toHaveLength(1);
  });

  it.each(['Send', 'Send later'])('%s when nothing can be committed: no row and no file, and the draft and its copy stay', async (what) => {
    const mail = await newMail('Commit');
    await call('compose.saveDraft', mail);
    await waitFor('uploaded', () => onServer() === 1);
    await h.engine.compose.drain();
    commitFails();
    await expect(what === 'Send' ? call('compose.send', mail) : plan(mail)).rejects.toMatchObject({ appError: { message: DISK_FULL_TEXT } });
    room();
    expect([await planned(), await call('outbox.list'), await files('scheduled'), await files('outbox')]).toEqual([[], [], [], []]);
    await new Promise((r) => setTimeout(r, 100));
    expect(onServer()).toBe(1);
    expect(h.folderMessages(h.folderByRole(accountId, 'drafts').id)).toHaveLength(1);
  });
});

describe('a planned message that went to the server when nothing can be committed any more', () => {
  const active = () => (h.engine.scheduled as unknown as { active: Set<number> }).active;
  const outbox = () => call<OutboxItem[]>('outbox.list');
  const later = () => new Promise((r) => setTimeout(r, 150));
  beforeEach(() => h.engine.scheduled.start());
  afterEach(() => h.engine.scheduled.stop());

  /** Longer than 5 minutes on its way: the schedule looks whether an old version left it behind. */
  async function longAfter(): Promise<void> {
    h.engine.ctx.db.prepare('UPDATE scheduled_send SET sending_since = sending_since - 3600000').run();
    await h.engine.scheduled.recheck();
  }

  it.each(['sent', 'not confirmed', 'failed', 'damaged'])('%s: the plan and its file stay until that is written down, and nothing is sent twice', async (how) => {
    Object.assign(h.engine.ctx, { outboxRetryMs: 40, sentCheckDelaysMs: [], sendRetryDelaysMs: [] });
    const failed = () => h.eventsOfType('scheduled:failed').length;
    const item = await plan(await newMail('Commit'));
    const [file] = await files('scheduled');
    if (how === 'not confirmed') smtp.nextData('acceptThenDrop');
    const { compose } = h.engine;
    if (how === 'damaged' || how === 'failed') {
      // Between the Outbox row and the first try.
      const dropped = compose as unknown as { schedule(id: number, at: number): void };
      const schedule = dropped.schedule.bind(compose);
      dropped.schedule = (id, at) => {
        dropped.schedule = schedule;
        const { db } = h.engine.ctx;
        if (how === 'damaged') db.prepare("UPDATE outbox SET meta_json = json_object('scheduledId', ?) WHERE id = ?").run(item.id, id);
        else db.prepare("UPDATE outbox SET raw_path = 'gone.eml' WHERE id = ?").run(id);
        commitFails();
        schedule(id, at);
      };
    } else {
      h.engine.ctx.sendCheckpoint = (p) => {
        if (p !== (how === 'sent' ? 'accepted' : 'handedOver')) return;
        h.engine.ctx.sendCheckpoint = undefined;
        commitFails();
      };
    }
    await call('scheduled.sendNow', { id: item.id });
    await waitFor('full', () => back !== null);
    await later();
    await longAfter();
    await later();
    expect({ files: await files('scheduled'), active: active().has(item.id), plan: (await planned()).map((p) => p.status), failed: failed() }).toEqual({
      files: [file],
      active: true,
      plan: ['sending'],
      failed: 0,
    });
    room();
    await waitFor('the plan is over', async () => (await planned()).length === 0);
    await waitFor('no file', async () => (await files('scheduled')).length === 0);
    expect(active().size).toBe(0);
    if (how === 'sent') await waitFor('done', async () => (await outbox()).length === 0);
    else expect((await outbox()).map((o) => [o.state, o.maybeSent ?? false])).toEqual([['failed', how === 'not confirmed']]);
    expect(failed()).toBe(how === 'failed' || how === 'damaged' ? 1 : 0);
    expect(smtp.mails).toHaveLength(how === 'sent' || how === 'not confirmed' ? 1 : 0);
  });

  it('one that a version before 0.7 may have sent, stopped at any write: it never waits in the Outbox to be sent', async () => {
    Object.assign(h.engine.ctx, { sentCheckDelaysMs: [] });
    const item = await plan(await newMail('Old'));
    const { db } = h.engine.ctx;
    db.prepare("UPDATE scheduled_send SET status = 'sending', sending_since = 1").run();
    let steps = 0;
    for (let from = 1; ; from++) {
      const seen = fullFrom(from);
      await h.engine.scheduled.recheck();
      room();
      const now = await outbox();
      expect({ from, waits: now.filter((o) => o.maybeSent !== true) }).toEqual({ from, waits: [] });
      if (now.length === 1) break;
      expect(seen.count).toBeGreaterThanOrEqual(from);
      expect((await planned()).map((p) => p.id)).toEqual([item.id]);
      db.prepare("UPDATE scheduled_send SET status = 'sending', sending_since = 1").run();
      steps++;
    }
    expect(steps).toBeGreaterThan(2);
    await later();
    expect(smtp.mails).toHaveLength(0);
  });

  it('a draft that was sent: it stays a draft until that is written down, and its copy on the server too', async () => {
    Object.assign(h.engine.ctx, { outboxRetryMs: 40 });
    const removed = () => h.eventsOfType('messages:changed').flatMap((e) => e.removed);
    const mail = await newMail('Draft');
    await call('compose.saveDraft', mail);
    await waitFor('uploaded', () => onServer() === 1);
    await h.engine.compose.drain();
    const [row] = h.folderMessages(h.folderByRole(accountId, 'drafts').id);
    h.engine.ctx.sendCheckpoint = (p) => void (p === 'accepted' && commitFails());
    await call('compose.send', mail);
    await waitFor('full', () => back !== null);
    await later();
    expect([onServer(), h.folderMessages(h.folderByRole(accountId, 'drafts').id).length]).toEqual([1, 1]);
    await new Promise((r) => setTimeout(r, 300)); // (events are collected for a moment)
    expect(removed()).not.toContain(row!.id);
    expect(await call<unknown[]>('contacts.suggest', { query: 'x@example', limit: 5 })).toEqual([]);
    h.engine.ctx.sendCheckpoint = undefined;
    room();
    await waitFor('done', async () => onServer() === 0 && (await outbox()).length === 0);
    expect(h.folderMessages(h.folderByRole(accountId, 'drafts').id)).toHaveLength(0);
    await waitFor('told', () => removed().includes(row!.id));
    expect(smtp.mails).toHaveLength(1);
  });
});

describe('removing an account', () => {
  it('that cannot be written down: its planned and waiting messages keep their files; later all of them go', async () => {
    const dir = join(h.dataDir, 'picked');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.txt'), 'A');
    const token = async () => (await call<{ tokenId: string }[]>('attachments.register', { files: [{ path: join(dir, 'a.txt'), filename: 'a.txt', contentType: '' }] }))[0]!.tokenId;
    await plan({ ...(await newMail('Planned')), attachmentTokens: [await token()] });
    smtp.failNextData(10, 550);
    await call('compose.send', await newMail('Refused'));
    await waitFor('failed', async () => (await call<OutboxItem[]>('outbox.list'))[0]?.state === 'failed');
    await h.engine.compose.drain();
    const picked = () => h.engine.ctx.db.prepare('SELECT count(*) FROM compose_file').pluck().get();
    const all = async () => [(await files('scheduled')).length, (await files('outbox')).length, picked()];
    expect(await all()).toEqual([1, 1, 1]);
    commitFails();
    await expect(call('accounts.remove', { accountId })).rejects.toThrow();
    room();
    expect([...(await all()), (await planned()).length]).toEqual([1, 1, 1, 1]);
    await call('accounts.remove', { accountId });
    expect([...(await all()), (await planned()).length]).toEqual([0, 0, 0, 0]);
  });

  it('that is refused: the account goes on by itself, and its planned message leaves', async () => {
    let going = 0;
    h.engine.ctx.onAccountRemoved = () => void going++; // (the backups are made new: the note that it goes is wrong)
    const item = await plan(await newMail('Still here'));
    commitFails();
    await expect(call('accounts.remove', { accountId })).rejects.toMatchObject({ appError: { message: DISK_FULL_TEXT } });
    room();
    expect(going).toBe(1);
    await waitFor('online again', () => h.engine.sessions.statuses()[0]?.state === 'online', 4000);
    await call('scheduled.sendNow', { id: item.id });
    await waitFor('sent', () => smtp.mails.length === 1);
    await waitFor('done', async () => (await call<OutboxItem[]>('outbox.list')).length === 0);
  });

  it('stopped at any write: it is refused and nothing is gone, or it is gone and nobody is told of a full disk', async () => {
    const dir = join(h.dataDir, 'picked');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.txt'), 'A');
    const { db } = h.engine.ctx;
    const left = () => db.prepare("SELECT (SELECT count(*) FROM message WHERE account_id = ?) + (SELECT count(*) FROM message_fts)").pluck().get(accountId) as number;
    let gone = 0;
    let refused = 0;
    for (let from = 1; from < 40; from++) {
      if (!h.engine.ctx.accounts.get(accountId)) {
        accountId = (await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } })).id;
        await waitForInboxCursors(h, [accountId]);
        await waitFor('drafts', () => h.engine.ctx.folders.rowByRole(accountId, 'drafts'));
        await h.engine.actions.drain();
      }
      const [file] = await call<{ tokenId: string }[]>('attachments.register', { files: [{ path: join(dir, 'a.txt'), filename: 'a.txt', contentType: '' }] });
      if ((await planned()).length === 0) await plan({ ...(await newMail('Planned')), attachmentTokens: [file!.tokenId] });
      const mails = left();
      expect(mails).toBeGreaterThan(0);
      h.events.length = 0;
      const seen = fullFrom(from);
      const res = await call('accounts.remove', { accountId }).then(() => 'gone', (e: { appError?: { message: string } }) => e.appError?.message ?? String(e));
      room();
      const there = h.engine.ctx.accounts.get(accountId) !== null;
      expect({ from, res, plans: (await planned()).length, told: h.eventsOfType('accounts:changed').length }).toEqual(
        there ? { from, res: DISK_FULL_TEXT, plans: 1, told: 0 } : { from, res: 'gone', plans: 0, told: 1 },
      );
      expect((await files('scheduled')).length).toBe(there ? 1 : 0);
      if (there) {
        refused++;
        await waitFor('online again', () => h.engine.sessions.statuses()[0]?.state === 'online', 4000);
        expect(left()).toBeGreaterThanOrEqual(mails);
      } else {
        gone++;
        expect(left()).toBe(0);
        if (seen.count < from) break;
      }
    }
    expect(refused).toBeGreaterThan(2);
    expect(gone).toBeGreaterThan(1);
  }, 60_000);
});

describe('the upload of a draft', () => {
  it('stopped at any write: it is tried again when there is room, and the server has one copy of the newest text', async () => {
    const mail = await newMail('Draft');
    let steps = 0;
    for (let from = 1; ; from++) {
      h.engine.ctx.draftPushDelayMs = 40;
      await call('compose.saveDraft', { ...mail, subject: `Draft ${from}` });
      const seen = fullFrom(from);
      await new Promise((r) => setTimeout(r, 250)); // (the first try, and some more)
      const reached = seen.count >= from;
      room();
      const text = () => imap.mailbox('Drafts').messages.map((m) => /^Subject: (.*)$/m.exec(m.raw.toString())?.[1]?.trim());
      await waitFor(`the copy after a stop at write ${from}`, () => text().length === 1 && text()[0] === `Draft ${from}`, 4000);
      await waitFor('clean', () => h.engine.ctx.db.prepare('SELECT server_dirty FROM draft_state').pluck().get() === 0, 4000);
      if (!reached) break;
      steps++;
    }
    expect(steps).toBeGreaterThan(3);
  });
});

it('a reply that was sent, when nothing can be committed: "answered" waits in the queue once, and only when it is written down', async () => {
  Object.assign(h.engine.ctx, { outboxRetryMs: 40 });
  const [one] = h.folderMessages(h.folderByRole(accountId, 'inbox').id);
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'reply', sourceMessageId: one!.id });
  const compose = h.engine.compose as unknown as { settle(...a: unknown[]): void };
  const settle = compose.settle.bind(h.engine.compose);
  const seen: unknown[] = [];
  compose.settle = (...a) => {
    if (seen.length < 2) commitFails();
    try {
      settle(...a);
    } finally {
      room();
      seen.push([h.engine.actions.count(accountId), h.engine.ctx.db.prepare('SELECT COUNT(*) FROM pending_op').pluck().get()]);
    }
  };
  await call('compose.send', { draftId: d.draftId, accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject: 'Re: One', html: '<p>Hi</p>', attachmentTokens: [] });
  await waitFor('written down', () => seen.length === 3);
  expect(seen).toEqual([[0, 0], [0, 0], [1, 1]]);
  await waitFor('on the server', () => imap.mailbox('INBOX').messages[0]!.flags.includes('\\Answered'));
  expect(smtp.mails).toHaveLength(1);
});
