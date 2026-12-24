// The app stopped while messages were on their way, and the next start happens on a full disk: every one goes on
// when there is room. It is sent once, or the user is told that it may have been sent; it never hangs as "sending".
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ComposeDraft, OutboxItem, ScheduledItem, SendReq } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

const DAY = 86_400_000;
let imap: FakeImapServer;
let smtp: FakeSmtpServer;
let h: Harness;
let accountId: string;
let back: (() => void) | null = null;
const lost: unknown[] = [];
const note = (e: unknown) => void lost.push(e);
const call = <T = unknown>(ch: string, req?: unknown) => h.engine.handle(ch, req) as Promise<T>;
const outbox = () => call<OutboxItem[]>('outbox.list');
const planned = () => call<ScheduledItem[]>('scheduled.list');
const quiet = (ms = 120) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  lost.length = 0;
  process.on('unhandledRejection', note);
  imap = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  smtp = await startFakeSmtp();
  h = await createHarness(imap, { smtp, sendRetryDelaysMs: [], scheduledSpacingMs: 0 });
  Object.assign(h.engine.ctx, { draftPushDelayMs: 0, draftRetryMs: 40, outboxRetryMs: 40, sentCheckDelaysMs: [] });
  accountId = (await h.addAccount({ smtp: { host: smtp.host, port: smtp.port, security: smtp.security } })).id;
  await waitForInboxCursors(h, [accountId]);
  await waitFor('folders', () => h.engine.ctx.folders.rowByRole(accountId, 'drafts') && h.engine.ctx.folders.rowByRole(accountId, 'sent'));
  await h.engine.actions.drain();
});
afterEach(async () => {
  back?.();
  back = null;
  h.engine.scheduled.stop();
  await h.engine.compose.shutdown().catch(() => undefined);
  await h.cleanup();
  await imap.close();
  await smtp.close();
  process.off('unhandledRejection', note);
  expect(lost).toEqual([]);
});

/** From write number `from` on nothing gets into the database. `count` is how many were tried. */
function fullFrom(from: number): { count: number } {
  const { db } = h.engine.ctx;
  const seen = { count: 0 };
  const prepare = db.prepare;
  db.prepare = ((sql: string) => {
    const s = prepare.call(db, sql);
    if (!/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) return s;
    return new Proxy(s, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if ((k === 'run' || k === 'get' || k === 'all') && ++seen.count >= from) {
            throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
          }
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
  }) as typeof db.prepare;
  back = () => void (db.prepare = prepare);
  return seen;
}

/** A message in the Outbox that nobody works on: the app stopped right there. */
async function leftBehind(subject: string, isPlanned: boolean, state: string, dataAt: number | null, late: number): Promise<void> {
  const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
  const mail: SendReq = { draftId: d.draftId, accountId, to: [{ address: 'x@example.com' }], cc: [], bcc: [], subject, html: '<p>Hi</p>', attachmentTokens: [] };
  const { compose, scheduled, ctx } = h.engine;
  const inner = compose as unknown as { schedule(id: number, at: number): void };
  const schedule = inner.schedule;
  inner.schedule = () => undefined;
  if (isPlanned) {
    const item = await call<ScheduledItem>('scheduled.create', { draftId: d.draftId, sendAt: Date.now() + 3_600_000, draft: mail });
    await call('scheduled.sendNow', { id: item.id });
  } else await call('compose.send', mail);
  inner.schedule = schedule;
  scheduled.stop();
  (scheduled as unknown as { active: Set<number> }).active.clear();
  ctx.db.prepare('UPDATE outbox SET state = ?, data_at = ?').run(state, dataAt);
  ctx.db.prepare('UPDATE scheduled_send SET send_at = ?').run(Date.now() - late);
}

const SENT = { mails: 1, outbox: [], plans: [] };
const MAYBE = { mails: 0, outbox: [['failed', true]], plans: [] };
it.each([
  ['sent by the user, not handed over', false, 'sending', null, 0, SENT],
  ['sent by the user, handed over', false, 'sending', 1, 0, MAYBE],
  ['planned, not handed over', true, 'sending', null, 0, SENT],
  ['planned, handed over', true, 'sending', 1, 0, MAYBE],
  ['planned, not handed over, a day late', true, 'sending', null, 2 * DAY, { mails: 0, outbox: [], plans: ['held'] }],
  ['planned, waiting for its next try, a day late', true, 'queued', null, 2 * DAY, { mails: 0, outbox: [], plans: ['held'] }],
  ['planned, delivered', true, 'sent', 1, 0, { mails: 0, outbox: [], plans: [] }],
  ['planned, refused', true, 'failed', null, 0, { mails: 0, outbox: [['failed', false]], plans: [] }],
])('%s: the disk is full from any write of the start on', { timeout: 60_000 }, async (_, isPlanned, state, dataAt, late, end) => {
  const { db } = h.engine.ctx;
  let blocked = 0;
  for (let from = 1; from < 30; from++) {
    await leftBehind(`Left ${from}`, isPlanned, state, dataAt, late);
    const before = smtp.mails.length;
    const seen = fullFrom(from);
    h.engine.start();
    const all = seen.count < from;
    if (!all) blocked++;
    await quiet();
    // Longer than 5 minutes on its way: the schedule looks whether an old version left it behind.
    room();
    db.prepare('UPDATE scheduled_send SET sending_since = 1').run();
    await h.engine.scheduled.recheck();
    const now = async () => ({
      mails: smtp.mails.length - before,
      outbox: (await outbox()).map((o) => [o.state, o.maybeSent ?? false]),
      plans: (await planned()).map((p) => p.status),
    });
    const until = Date.now() + 3000;
    while (Date.now() < until && JSON.stringify(await now()) !== JSON.stringify(end)) await quiet(20);
    await quiet(60);
    expect({ from, ...(await now()) }).toEqual({ from, ...end });
    db.prepare('DELETE FROM outbox').run();
    db.prepare('DELETE FROM scheduled_send').run();
    if (all) break;
  }
  expect(blocked).toBeGreaterThan(0);
});

it('a draft that is not on the server yet: it still gets there, once', { timeout: 60_000 }, async () => {
  const inner = h.engine.compose as unknown as { schedulePush(id: string, delay: number): void };
  const { schedulePush } = inner;
  const subjects = () => imap.mailbox('Drafts').messages.map((m) => /^Subject: (.*)$/im.exec(String(m.raw))?.[1]?.trim()).sort();
  const want: string[] = [];
  for (let from = 1; from < 30; from++) {
    const d = await call<ComposeDraft>('compose.prepare', { mode: 'new', accountId });
    inner.schedulePush = () => undefined;
    want.push(`Draft ${from}`);
    await call('compose.saveDraft', { draftId: d.draftId, accountId, to: [], cc: [], bcc: [], subject: `Draft ${from}`, html: '<p>Hi</p>', attachmentTokens: [] });
    inner.schedulePush = schedulePush;
    const seen = fullFrom(from);
    h.engine.start();
    const all = seen.count < from;
    await quiet();
    room();
    await waitFor(`draft ${from}`, () => subjects().length === want.length, 3000);
    if (all) break;
  }
  expect(want.length).toBeGreaterThan(1);
  await quiet();
  expect(subjects()).toEqual(want.sort());
});

function room(): void {
  back?.();
  back = null;
}
