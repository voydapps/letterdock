// The check for mail that is on the server and not here (imap/gapCheck.ts), and the one question it shares with
// the check for rows that are here and not on the server (imap/rowCheck.ts).
import { describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { gapCheckDue, gapStep, newGapWork, type GapAnswer, type GapWork } from '../../src/engine/imap/gapCheck';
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
    expect(await s.check()).toMatchObject({ how: 'done', fetched: 60 }); // as after a restart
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
    const { fetchedToHeader } = await import('../../src/engine/imap/parse');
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
    const { fetchedToHeader } = await import('../../src/engine/imap/parse');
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
      const { fetchedToHeader } = await import('../../src/engine/imap/parse');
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
