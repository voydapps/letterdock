// The check for mail that is on the server and not here (imap/gapCheck.ts), and the one question it shares with
// the check for rows that are here and not on the server (imap/rowCheck.ts).
import { describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { gapCheckDue, gapStep, newGapWork, type GapAnswer, type GapWork } from '../../src/engine/imap/gapCheck';
import { GapRunner } from '../../src/engine/imap/gapRunner';
import { pruneToWindow } from '../../src/engine/imap/history';
import { fetchedToHeader } from '../../src/engine/imap/parse';
import { setupSync } from '../fakes/fakeImapClient';

const MIN = 60_000;
const DAY = 86_400_000;

function setup(role: 'inbox' | 'drafts' | null = 'inbox') {
  const s = setupSync(role);
  let days = 90;
  let pending = 0;
  s.ctx.pendingOps = {
    count: () => pending,
    flush: async () => undefined,
    barrier: async () => undefined,
    messageIdsWithFlagOps: () => new Set<number>(),
    forgetAccount: () => undefined,
  };
  const step = (work: GapWork) => gapStep(s.ctx, s.fake as unknown as ImapFlow, s.folder().id, () => days, work);
  return {
    ...s,
    step,
    setDays: (n: number) => (days = n),
    setPending: (n: number) => (pending = n),
    due: () => gapCheckDue(s.ctx, s.folder(), days),
    /** Lose rows without a trace, as the old sync did. */
    lose: (...uids: number[]) => s.ctx.messages.deleteByUids(s.folder().id, uids),
    row: (uid: number) => s.ctx.messages.row(s.ctx.messages.idAt(s.folder().id, uid)!)!,
    async check(work = newGapWork()): Promise<GapWork & { how: GapAnswer }> {
      let how: GapAnswer;
      do how = await step(work);
      while (how === 'more');
      return { ...work, how };
    },
  };
}

describe('mail that is missing here', () => {
  it('is downloaded with its own date and read state, once, without rules or a notification', async () => {
    const s = setup();
    s.fake.add(1, 40);
    s.fake.add(2, 30, ['\\Seen']);
    s.fake.add(3, 20);
    s.fake.add(4, 1);
    s.fake.add(5, 300); // the folder is not read completely
    await s.run();
    s.lose(2, 3);
    s.ctx.folders.recomputeCounts(s.folder().id);
    expect(s.due()).toBe(true);
    s.events.length = 0;
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 2, found: 2 });
    expect(s.uids()).toEqual([1, 2, 3, 4]);
    expect(s.row(2)).toMatchObject({ flag_seen: 1, rules_done: 1, internal_ms: s.ctx.now() - 30 * DAY });
    expect(s.row(3)).toMatchObject({ flag_seen: 0, rules_done: 1 });
    expect(s.folder()).toMatchObject({ total_count: 4, unread_count: 3 });
    expect(s.events.map((e) => e.type)).not.toContain('notify:newMail');
    expect(s.due()).toBe(false);
  });

  it('a mail that is older than the window stays out, and is looked at only once', async () => {
    const s = setup();
    s.fake.add(1, 80);
    s.fake.add(2, 300);
    s.fake.add(3, 1);
    await s.run();
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 0 });
    expect(s.uids()).toEqual([1, 3]);
    // The numbers differ for good. Later syncs do not start a check again, whatever changes.
    for (let uid = 4; uid < 8; uid++) {
      s.fake.add(uid);
      s.fake.asked.length = 0;
      await s.run();
      expect(s.due()).toBe(false);
      expect(s.fake.asked).toEqual([]); // (without CONDSTORE the flags tell the UIDs)
    }
  });

  it('SINCE means a whole day: what the window left out by minutes stays out', async () => {
    const s = setup();
    const now = s.ctx.now();
    s.fake.add(1, 89);
    s.fake.add(2, 89);
    s.fake.add(3, 1);
    s.fake.add(4, 300);
    await s.run();
    s.lose(2);
    s.fake.msgs[1]!.internalDate = new Date(now - 90 * DAY - MIN);
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 0 });
    expect(s.due()).toBe(false);
  });

  it('a folder that was read completely is compared from its first mail, whatever the date', async () => {
    const s = setup();
    for (const [uid, age] of [[1, 400], [2, 300], [3, 200], [4, 1]] as const) s.fake.add(uid, age);
    await s.run();
    s.ctx.folders.saveSyncState(s.folder().id, { oldestSyncedUid: 3, historyComplete: true });
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 3, found: 3 });
    expect(s.uids()).toEqual([1, 2, 3, 4]);
    expect(s.folder().oldest_synced_uid).toBe(1); // so that later syncs follow these rows too
  });

  it('a wider window brings in what was left out before, without a message about it', async () => {
    const s = setup();
    s.fake.add(1, 80);
    s.fake.add(2, 120);
    s.fake.add(3, 500);
    s.fake.add(4, 1);
    await s.run();
    await s.check();
    s.setDays(365);
    expect(s.due()).toBe(true);
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 1, found: 0 });
    expect(s.uids()).toEqual([1, 2, 4]);
  });

  it('a second copy of a mail we have, and mail marked as deleted, are not counted for the message', async () => {
    const s = setup();
    s.fake.add(1);
    s.fake.add(2);
    s.fake.add(3);
    await s.run();
    s.lose(1, 2);
    s.fake.setFlags(2, ['\\Deleted']);
    s.db.prepare("UPDATE message SET message_id = '<1@x>' WHERE uid = 3").run();
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 2, found: 0 });
  });
});

describe('it never says "nothing is missing" without knowing it', () => {
  it('a refused question, or a connection that broke, is not an answer', async () => {
    const s = setup();
    s.fake.add(1);
    s.fake.add(2);
    await s.run();
    s.lose(1);
    const search = s.fake.search.bind(s.fake);
    s.fake.search = async () => false as never;
    await expect(s.check()).rejects.toThrow();
    s.fake.search = search;
    s.fake.after.fetch = () => (s.fake.usable = false);
    await expect(s.check()).rejects.toThrow();
    expect(s.due()).toBe(true);
    s.fake.usable = true;
    s.fake.after = {};
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 1 });
  });

  it('goes on where it stopped', async () => {
    const s = setup();
    for (let u = 1; u <= 120; u++) s.fake.add(u);
    await s.run();
    s.lose(...Array.from({ length: 110 }, (_, i) => i + 1));
    expect(await s.step(newGapWork())).toBe('more');
    expect(s.uids()).toHaveLength(60); // the newest first
    expect(s.uids()[0]).toBe(61);
    expect(s.due()).toBe(true);
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 110 }); // as after a restart: the whole sum
    expect(s.uids()).toHaveLength(120);
  });

  it('mail that the server lists and never sends is left alone after three tries', async () => {
    const s = setup();
    s.fake.add(1);
    s.fake.add(2);
    await s.run();
    s.lose(1);
    const fetchAll = s.fake.fetchAll.bind(s.fake);
    s.fake.fetchAll = async (range, query, opts) => (await fetchAll(range, query, opts)).filter((m) => m.uid !== 1);
    await expect(s.check()).rejects.toThrow('did not send');
    await expect(s.check()).rejects.toThrow('did not send');
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 0 });
    expect(s.due()).toBe(false);
  });
});

describe('what was moved, deleted or thrown away here does not come back', () => {
  it('nothing is checked while a change waits for the server', async () => {
    const s = setup();
    s.fake.add(1);
    s.fake.add(2);
    await s.run();
    s.lose(1); // moved here; the server has it still
    s.setPending(1);
    expect(await s.check()).toMatchObject({ how: 'later' });
    s.setPending(0);
    // The change is made and sent while the check runs.
    s.fake.after.fetch = () => s.setPending(1);
    expect(await s.check()).toMatchObject({ how: 'later' });
    expect(s.uids()).toEqual([2]);
    expect(s.due()).toBe(true);
  });

  it('moved and already sent while the server answered', async () => {
    const s = setup();
    s.fake.add(1);
    s.fake.add(2);
    await s.run();
    s.fake.after.search = () => {
      s.lose(1); // the answer still names it
      s.fake.after = {};
    };
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 0 });
    expect(s.uids()).toEqual([2]);
  });

  it('a draft that is not shown on purpose is not asked for again and again', async () => {
    const s = setup('drafts');
    s.fake.add(1);
    s.fake.add(2);
    await s.run();
    s.lose(1);
    s.ctx.drafts = {
      queuedCount: () => 0,
      flush: async () => undefined,
      hasSavedText: () => false,
      isLocalDraft: () => false,
      discardRow: async () => undefined,
      reconcile: (_f, ids) => {
        s.ctx.messages.deleteMany(ids);
        return ids;
      },
    };
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 0, found: 0 });
    expect(s.due()).toBe(false);
  });

  it('nothing is done with a folder that the server numbered again', async () => {
    const s = setup();
    s.fake.add(1);
    s.fake.add(2);
    await s.run();
    s.lose(1);
    s.fake.uidValidity = 101n;
    expect(await s.check()).toMatchObject({ how: 'later' });
    expect(s.uids()).toEqual([2]);
  });
});

describe('the permanent comparison', () => {
  for (const condstore of [true, false]) {
    it(`a sync that sees a UID we do not have asks for a check (${condstore ? 'with' : 'without'} CONDSTORE)`, async () => {
      const s = setup();
      s.fake.condstore = condstore;
      s.fake.add(1);
      s.fake.add(2);
      await s.run();
      await s.check();
      s.lose(1);
      s.fake.add(3);
      await s.run();
      expect(s.due()).toBe(true);
      expect(await s.check()).toMatchObject({ fetched: 1, found: 1 });
      expect(s.uids()).toEqual([1, 2, 3]);
    });
  }

  it('once a week also a folder in which nothing happens', async () => {
    const s = setup();
    s.fake.add(1);
    await s.run();
    await s.check();
    const now = s.ctx.now();
    s.ctx.now = () => now + 6 * DAY;
    expect(s.due()).toBe(false);
    s.ctx.now = () => now + 8 * DAY;
    expect(s.due()).toBe(true);
  });

  it('an older mail that a search lists while the sync waits for its answer is not removed', async () => {
    const s = setup();
    s.fake.condstore = true;
    s.fake.add(1, 300);
    s.fake.add(10, 5);
    await s.run();
    const [old] = await s.fake.fetchAll('1:1', { envelope: true }, {});
    s.fake.after.search = () =>
      s.ctx.messages.upsertHeaders([fetchedToHeader('acc-1', s.folder().id, old as never)]);
    s.fake.add(11);
    await s.run();
    expect(s.uids()).toEqual([1, 10, 11]);
  });

  it('very many older rows: a wide question does not count mail that is outside the window as missing', async () => {
    const s = setup();
    s.fake.condstore = true;
    for (let u = 1; u <= 3000; u++) s.fake.add(u, 300);
    s.fake.add(3001, 5);
    await s.run();
    const old = (await s.fake.fetchAll('1:3000', { envelope: true }, {})).filter((m) => m.uid % 3 === 0);
    s.ctx.messages.upsertHeaders(old.map((m) => fetchedToHeader('acc-1', s.folder().id, m as never)));
    await s.check();
    s.fake.expunge(6);
    await s.run();
    expect(s.fake.asked.at(-1)).toBe('search 3:*');
    expect(s.uids()).toHaveLength(1000);
    expect(s.due()).toBe(false);
  });

  for (const condstore of [true, false]) {
    it(`both directions share one question, also for a pinned mail below the range (${condstore ? 'with' : 'without'} CONDSTORE)`, async () => {
      const s = setup();
      s.fake.condstore = condstore;
      for (const uid of [1, 2]) s.fake.add(uid, 300);
      for (const uid of [10, 11, 12]) s.fake.add(uid, 5);
      await s.run();
      expect(s.uids()).toEqual([10, 11, 12]);
      // Found by a search on the server.
      const old = await s.fake.fetchAll('1:2', { envelope: true }, {});
      s.ctx.messages.upsertHeaders(old.map((m) => fetchedToHeader('acc-1', s.folder().id, m as never)));
      await s.check();
      s.fake.calls.length = s.fake.asked.length = 0;
      s.fake.setFlags(1, ['\\Seen', '\\Flagged']);
      s.fake.expunge(2);
      s.fake.expunge(11);
      await s.run();
      expect(s.fake.calls).toEqual(condstore ? ['open', 'fetch-changedsince', 'search'] : ['open', 'fetch-flags']);
      if (condstore) expect(s.fake.asked).toEqual(['search 1:2,10:*']);
      expect(s.uids()).toEqual([1, 10, 12]);
      expect(s.row(1)).toMatchObject({ flag_seen: 1, flag_flagged: 1 });
      expect(s.due()).toBe(false);
    });
  }
});

describe('very much is missing', () => {
  /** Mail that a search on the server found, below the downloaded range. */
  async function list(s: ReturnType<typeof setup>, range: string): Promise<void> {
    const got = await s.fake.fetchAll(range, { envelope: true }, {});
    s.ctx.messages.upsertHeaders(got.map((m) => fetchedToHeader('acc-1', s.folder().id, m as never)));
  }

  it('a smaller window does not count mail as missing that was never downloaded', async () => {
    const s = setup();
    s.fake.add(1, 200);
    for (let u = 2; u <= 700; u++) s.fake.add(u, 5);
    await s.run();
    expect(s.folder().oldest_synced_uid).toBe(201);
    await list(s, '1,10');
    await pruneToWindow(s.ctx, 'acc-1', 90);
    expect(s.folder().oldest_synced_uid).toBe(201);
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 0 });
    expect(s.uids()).toHaveLength(501);
  });

  it('the start moves up when the oldest mail goes, and to the end when nothing is left', async () => {
    const s = setup();
    for (let u = 1; u <= 5; u++) s.fake.add(u, 80 - u * 10);
    await s.run();
    await pruneToWindow(s.ctx, 'acc-1', 45);
    expect(s.folder()).toMatchObject({ oldest_synced_uid: 4, history_complete: 0 });
    await pruneToWindow(s.ctx, 'acc-1', 1);
    expect(s.folder().oldest_synced_uid).toBe(6);
  });

  it('the server is asked a few times, not once per step', async () => {
    const s = setup();
    for (let u = 1; u <= 400; u++) s.fake.add(u, u % 2 ? 5 : 200);
    await s.run();
    s.lose(...Array.from({ length: 199 }, (_, i) => i * 2 + 1));
    s.ctx.folders.saveSyncState(s.folder().id, { oldestSyncedUid: 1, historyComplete: false });
    s.fake.asked.length = 0;
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 199 });
    expect(s.fake.asked).toEqual(['search 1:400', 'search 1:400 since', 'search 1:400']);
  });

  /** A runner whose times are short: 1 = 15 seconds. */
  function runner(s: ReturnType<typeof setup>, step = (fn: () => Promise<GapAnswer>) => fn()) {
    s.ctx.gapCheckDelayMs = 1;
    s.ctx.gapPauseMs = 0;
    s.ctx.now = () => Date.now();
    const runs: number[] = [];
    const r = new GapRunner(s.ctx, {
      folders: () => [s.folder()],
      days: () => 100_000,
      ready: () => true,
      step: (_id, fn) => {
        runs.push(Date.now());
        return step(() => fn(s.fake as unknown as ImapFlow));
      },
    });
    return { r, runs };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function untilTrue(f: () => boolean): Promise<void> {
    for (let i = 0; !f(); i++) {
      if (i > 1000) throw new Error('took too long');
      await wait(5);
    }
  }

  it('one check downloads at most 500 mails and goes on later; the app does not call that "missing"', async () => {
    const s = setup();
    for (let u = 1; u <= 1130; u++) s.fake.add(u);
    await s.run();
    s.ctx.folders.saveSyncState(s.folder().id, { oldestSyncedUid: 1, historyComplete: true });
    const { r, runs } = runner(s);
    s.ctx.gapCheckDelayMs = 20;
    r.start();
    await untilTrue(() => !s.due());
    r.stop();
    expect(s.uids()).toHaveLength(1130);
    // 630 were missing: ten steps, a long pause, and the rest.
    expect(runs[10]! - runs[9]!).toBeGreaterThan(100);
    await wait(60);
    expect(s.events.filter((e) => e.type === 'mail:found')).toEqual([]);
  });

  /** All lines "found N mails", after it was quiet for a while. */
  const lines = (s: ReturnType<typeof setup>) => s.events.flatMap((e) => (e.type === 'mail:found' ? [e.count] : []));

  it('put off in the middle, also with a restart: one line with the whole sum, and the whole sum in the log', async () => {
    const s = setup();
    for (let u = 1; u <= 64; u++) s.fake.add(u);
    await s.run();
    s.lose(...Array.from({ length: 63 }, (_, i) => i + 1));
    const logged: unknown[] = [];
    s.ctx.log.info = ((o: { fetched?: number }, msg: string) => {
      if (msg === 'checked a folder for missing mail') logged.push(o.fetched);
    }) as never;
    let steps = 0;
    const step = async (fn: () => Promise<GapAnswer>) => (++steps === 2 ? 'later' : fn()); // new mail comes in: a sync has the folder
    const first = runner(s, step);
    s.ctx.gapCheckDelayMs = 20;
    first.r.start();
    await untilTrue(() => steps === 2);
    await wait(5);
    expect(s.uids()).toHaveLength(51);
    expect(lines(s)).toEqual([]);
    first.r.stop();
    const second = runner(s, step);
    second.r.start();
    await untilTrue(() => !s.due());
    await wait(40);
    second.r.synced(s.folder().id);
    await wait(20);
    second.r.stop();
    expect(lines(s)).toEqual([63]);
    expect(logged).toEqual([63]);
  });

  it('a check that is put off again and again holds back the line for an hour at most', async () => {
    const s = setup();
    for (let u = 1; u <= 64; u++) s.fake.add(u);
    await s.run();
    s.lose(...Array.from({ length: 63 }, (_, i) => i + 1));
    let steps = 0;
    const { r, runs } = runner(s, async (fn) => (++steps > 1 ? 'later' : fn()));
    r.start();
    await untilTrue(() => lines(s).length > 0);
    r.stop();
    expect(lines(s)).toEqual([50]);
    expect(runs.at(-1)! - runs[0]!).toBeGreaterThanOrEqual(230);
  });

  it('a check that fails does not hold back the line about what was found', async () => {
    const s = setup();
    for (let u = 1; u <= 64; u++) s.fake.add(u);
    await s.run();
    s.lose(...Array.from({ length: 63 }, (_, i) => i + 1));
    let steps = 0;
    const { r } = runner(s, async (fn) => {
      if (++steps === 2) throw new Error('refused');
      return fn();
    });
    r.start();
    await untilTrue(() => lines(s).length > 0);
    expect(lines(s)).toEqual([50]);
    await untilTrue(() => lines(s).length > 1);
    r.stop();
    expect(lines(s)).toEqual([50, 13]);
  });

  it('the clock is set back by months: no check runs again and again, and none waits for months', async () => {
    const s = setup();
    s.fake.add(1);
    await s.run();
    s.lose(1);
    let back = 0;
    let looks = 0;
    const row = s.ctx.folders.row.bind(s.ctx.folders);
    const { r, runs } = runner(s, async () => {
      throw new Error('refused');
    });
    s.ctx.folders.row = (id) => {
      looks++;
      return row(id);
    };
    s.ctx.now = () => Date.now() - back;
    r.start();
    await untilTrue(() => runs.length === 1);
    back = 60 * DAY;
    r.synced(s.folder().id);
    await wait(400); // (longer than the first pause)
    r.stop();
    expect(looks).toBeLessThan(20);
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.length).toBeLessThan(4);
  });

  it('after many breaks the pause is long; it ends when the connection was good for a while', async () => {
    const s = setup();
    s.fake.add(1);
    await s.run();
    s.lose(1);
    let bad = true;
    const { r, runs } = runner(s, async (fn) => {
      if (bad) {
        s.fake.usable = false;
        await fn().catch(() => undefined);
        throw new Error('connection lost');
      }
      return fn();
    });
    let skip = 0;
    s.ctx.now = () => Date.now() + skip;
    for (let i = 0; i < 9; i++) {
      r.start();
      const n = runs.length;
      await untilTrue(() => runs.length > n);
      await wait(2);
      r.stop();
      skip += 24 * 240; // (the pause is over)
    }
    skip -= 24 * 240 - 10; // the last pause is not
    bad = false;
    s.fake.usable = true;
    r.start();
    const n = runs.length;
    await wait(60);
    expect(runs).toHaveLength(n);
    skip += 2 * 240;
    r.synced(s.folder().id);
    await wait(150);
    r.stop();
    expect(s.due()).toBe(false);
    expect(s.uids()).toEqual([1]);
  });

  it('a connection that comes and goes does not repeat a failed check; the tries slow down', async () => {
    const s = setup();
    s.fake.add(1);
    await s.run();
    s.lose(1);
    const { r, runs } = runner(s, async () => {
      throw new Error('refused');
    });
    for (let i = 0; i < 10; i++) {
      r.start();
      await wait(8);
      r.stop();
    }
    expect(runs).toHaveLength(1);
    r.start();
    await untilTrue(() => runs.length === 3);
    r.stop();
    expect(runs[1]! - runs[0]!).toBeGreaterThanOrEqual(235);
    expect(runs[2]! - runs[1]!).toBeGreaterThanOrEqual(470);
  });
});
