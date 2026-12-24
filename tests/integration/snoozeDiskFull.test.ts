// Snoozed mail that was read comes back as unread, here and on the server, also when the disk is full on the way.
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { SnoozeClearRes } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { fullDiskFrom } from '../fakes/fullDisk';

let server: FakeImapServer;
let h: Harness;
let id: number;
let room: (() => void) | null = null;
const row = () => h.engine.ctx.messages.row(id)!;
const readThere = () => server.mailbox('INBOX').messages[0]!.flags.includes('\\Seen');
const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
const note = () => h.engine.ctx.db.prepare("SELECT v FROM kv WHERE k = 'snooze.unread'").pluck().get();
/** From write number `from` on the disk is full, until `room` is called. */
function full(from: number): { count: number } {
  const seen = fullDiskFrom(h.engine.ctx.db, from);
  room = () => {
    seen.room();
    room = null;
  };
  return seen;
}

beforeEach(async () => {
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }), flags: ['\\Seen'] }] });
  h = await createHarness(server);
  h.engine.ctx.snoozeRetryMs = 40;
  const acc = await h.addAccount();
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('quiet', () => h.engine.sessions.statuses()[0]?.state === 'online');
  id = h.inboxMessages(acc.id)[0]!.id;
  expect(row().flag_seen).toBe(1);
});
afterEach(async () => {
  room?.();
  await h.cleanup();
  await server.close();
});

const snooze = (ms = 3_600_000) => h.engine.handle('snooze.set', { messageIds: [id], until: Date.now() + ms });
async function readAgain(): Promise<void> {
  await h.engine.handle('messages.apply', { messageIds: [id], action: { type: 'markRead', read: true } });
  await h.engine.actions.drain();
  expect(readThere()).toBe(true);
}

it.each(['Unsnooze', 'its time has come'])('%s, the disk is full from any write on: it is unread when there is room', { timeout: 60_000 }, async (how) => {
  let half = 0;
  for (let from = 1; ; from++) {
    await snooze(how === 'Unsnooze' ? undefined : 30);
    if (how !== 'Unsnooze') h.engine.light.snooze.stop(); // (its timer: the test wakes it)
    const seen = full(from);
    if (how === 'Unsnooze') {
      await h.engine.handle('snooze.clear', { messageIds: [id] }).catch(() => undefined);
    } else {
      await quiet(40);
      (h.engine.light.snooze as unknown as { stopped: boolean }).stopped = false;
      await h.engine.light.snooze.recheck();
    }
    const all = seen.count < from;
    if (row().snoozed_until === null && row().flag_seen === 1) half++;
    room!();
    if (row().snoozed_until !== null) {
      // Refused as a whole. Again, with room.
      if (how === 'Unsnooze') await h.engine.handle('snooze.clear', { messageIds: [id] });
      else await h.engine.light.snooze.recheck();
    }
    await waitFor(`unread (${from})`, () => row().flag_seen === 0, 2000);
    await h.engine.actions.drain();
    expect({ from, there: readThere(), snoozed: row().snoozed_until }).toEqual({ from, there: false, snoozed: null });
    await waitFor(`no note left (${from})`, () => note() === undefined, 2000);
    await readAgain();
    if (all) break;
  }
  expect(half).toBeGreaterThan(0);
});

/** The mail is back, and could not be marked as unread. */
async function half(): Promise<SnoozeClearRes> {
  for (let from = 1; from < 30; from++) {
    await snooze();
    full(from);
    const res = await h.engine.handle('snooze.clear', { messageIds: [id] }).catch(() => null);
    if (res && row().flag_seen === 1) return res as SnoozeClearRes;
    room!();
    await h.engine.handle('snooze.clear', { messageIds: [id] }).catch(() => undefined);
    await readAgain();
  }
  throw new Error('no such step');
}

it('Undo, or snoozed again, before there was room: it stays as the user wants it', async () => {
  const { undoToken } = await half();
  room!();
  await h.engine.handle('messages.undo', { undoToken: undoToken! });
  await quiet(120);
  expect(row()).toMatchObject({ flag_seen: 1, snoozed_until: expect.any(Number) });
  await h.engine.handle('snooze.clear', { messageIds: [id] });
  await readAgain();
  await half();
  room!();
  await snooze();
  await quiet(120);
  expect(row()).toMatchObject({ flag_seen: 1, snoozed_until: expect.any(Number) });
  expect(readThere()).toBe(true);
});

it('the app is closed before there was room: the next start does it', async () => {
  await half();
  h.engine.light.snooze.stop();
  room!();
  await quiet(120);
  expect(row().flag_seen).toBe(1);
  (h.engine.light.snooze as unknown as { stopped: boolean }).stopped = false;
  h.engine.light.snooze.start();
  await waitFor('unread', () => row().flag_seen === 0, 2000);
  await h.engine.actions.drain();
  expect(readThere()).toBe(false);
});

it('a note that cannot be read does not keep mail away', async () => {
  for (const v of ['{}', 'null', 'x']) {
    h.engine.ctx.db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('snooze.unread', ?)").run(v);
    await snooze();
    await h.engine.handle('snooze.clear', { messageIds: [id] });
    expect({ v, seen: row().flag_seen, until: row().snoozed_until, note: note() }).toEqual({ v, seen: 0, until: null, note: undefined });
    await readAgain();
  }
});

it('its time has come and the disk is full: it is tried now and then, not all the time', async () => {
  await snooze(30);
  let tries = 0;
  const { log } = h.engine.ctx;
  const warn = log.warn.bind(log);
  log.warn = ((...a: unknown[]) => {
    if (String(a[1]) === 'snooze wake failed') tries++;
    return (warn as (...x: unknown[]) => void)(...a);
  }) as typeof log.warn;
  h.engine.ctx.snoozeRetryMs = 200;
  full(1);
  await quiet(700);
  log.warn = warn;
  expect(tries).toBeGreaterThan(0);
  expect(tries).toBeLessThan(5);
  room!();
  await waitFor('back', () => row().snoozed_until === null && row().flag_seen === 0, 2000);
});
