// New mail that the server refuses for a while, and new mail that was stored by a sync that then broke off: it
// stays "new" (rules and one notification), and nothing else waits for it.
import { beforeEach, describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { gapCheckDue, gapStep, newGapWork } from '../../src/engine/imap/gapCheck';
import { activeWaits, askAgainIn, deliverNews } from '../../src/engine/imap/newMail';
import { fetchHeaders, loadOlder, upsertFetched } from '../../src/engine/imap/syncFolder';
import { widenFolder } from '../../src/engine/imap/history';
import { setupSync } from '../fakes/fakeImapClient';
import { random } from '../fakes/random';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const T0 = 1_700_000_000_000;
const NOW = 0; // "days ago" of a mail that comes in now

let s: ReturnType<typeof setupSync>;
let now = T0;
let ruled: string[] = [];
const at = (ms: number) => (now = T0 + ms);
const subject = (id: number) => s.ctx.messages.row(id)!.subject;
const told = () => s.events.flatMap((e) => (e.type === 'notify:newMail' ? e.messages.map((m) => m.subject) : []));
const client = () => s.fake as unknown as ImapFlow;
const rulesDone = (uid: number) => s.ctx.messages.row(s.ctx.messages.idAt(s.folder().id, uid)!)!.rules_done;
/** A sync as the session runs it: whatever it stored is handed over, also after an error. */
async function sync(): Promise<unknown> {
  try {
    return await s.run();
  } catch (e) {
    return e;
  } finally {
    await deliverNews(s.ctx, s.folder().id);
  }
}
async function gapCheck(): Promise<void> {
  const work = newGapWork();
  try {
    while ((await gapStep(s.ctx, client(), s.folder().id, () => 90, work)) === 'more');
  } finally {
    await deliverNews(s.ctx, s.folder().id);
  }
}

beforeEach(async () => {
  s = setupSync();
  now = T0;
  ruled = [];
  s.ctx.now = () => now;
  s.ctx.rules = {
    // (As the real ones: each mail once, and the note is made first.)
    onNewMail: async (_f, res) => {
      for (const id of res.added) {
        if (s.ctx.messages.row(id)?.rules_done !== 0) continue;
        s.db.prepare('UPDATE message SET rules_done = 1 WHERE id = ?').run(id);
        ruled.push(subject(id));
      }
    },
    hasRulesFor: () => true,
    afterAccountRemoved: () => undefined,
  };
  s.fake.add(1);
  await s.run();
  s.db.prepare("INSERT INTO kv (k, v) VALUES ('notify_since:acc-1', '1')").run();
  await gapCheck();
});

describe('a new mail that the server refuses', () => {
  it('the others come in at once and are announced; it comes in and is announced as soon as the server gives it', async () => {
    for (const u of [2, 3, 4]) s.fake.add(u, NOW);
    s.fake.refuses.add(3);
    await sync();
    expect(s.uids()).toEqual([1, 2, 4]);
    expect(told()).toEqual(['msg 2', 'msg 4']);
    for (const t of [5, 13, 36]) {
      at(t * SEC);
      await sync();
      expect(told()).toHaveLength(2);
    }
    s.fake.refuses.clear();
    at(50 * SEC);
    await sync();
    expect(s.uids()).toEqual([1, 2, 3, 4]);
    expect(told()).toEqual(['msg 2', 'msg 4', 'msg 3']);
    expect(ruled).toEqual(['msg 2', 'msg 4', 'msg 3']);
    await sync();
    expect(told()).toHaveLength(3);
    expect(activeWaits(s.ctx, s.folder().id).size).toBe(0);
  });

  for (const how of ['refuses', 'silent'] as const) {
    it(`the only new mail, in a folder where nothing else happens (${how})`, async () => {
      s.fake.condstore = true;
      await s.run();
      s.fake.add(2, NOW);
      s.fake[how].add(2);
      await sync();
      expect(s.folder().uidnext).toBe(3); // it stops nothing
      at(10 * SEC);
      await sync();
      s.fake[how].clear();
      at(30 * SEC);
      await sync();
      expect(told()).toEqual(['msg 2']);
    });
  }

  it('the time between the tries grows, up to the longest wait; a clock that was set back stops nothing', async () => {
    s.fake.add(2, NOW);
    s.fake.refuses.add(2);
    const waits: number[] = [];
    for (let t = 0; t < 30 * MIN; t += waits.at(-1)!) {
      at(t);
      await sync();
      waits.push(askAgainIn(s.ctx, s.folder().id, 5 * SEC, 5 * MIN) ?? Infinity);
    }
    expect(waits[0]).toBe(5 * SEC);
    expect(waits.filter((w) => w < MIN).length).toBeGreaterThan(4);
    expect(Math.max(...waits)).toBe(5 * MIN);
    expect([...waits].sort((a, b) => a - b)).toEqual(waits);
    at(-40 * 24 * HOUR);
    expect(askAgainIn(s.ctx, s.folder().id, 5 * SEC, 5 * MIN)).toBe(5 * SEC);
    s.fake.refuses.clear();
    await sync();
    expect(s.uids()).toEqual([1, 2]);
  });

  it('many syncs in a short time do not use up its tries, and do not ask every time', async () => {
    s.fake.add(2, NOW);
    s.fake.refuses.add(2);
    for (let i = 0; i < 100; i++) {
      at(i * SEC);
      await sync();
    }
    expect(activeWaits(s.ctx, s.folder().id)).toEqual(new Set([2]));
    expect(s.fake.fetched.filter((r) => r === '2').length).toBeLessThan(45);
  });

  it('after half an hour the check for missing mail takes over; within a day it is still new', async () => {
    s.fake.add(2, NOW);
    s.fake.refuses.add(2);
    for (let t = 0; t <= 31; t += 5) {
      at(t * MIN);
      expect(gapCheckDue(s.ctx, s.folder(), 90)).toBe(false); // (only one of the two asks for it)
      await sync();
    }
    expect(askAgainIn(s.ctx, s.folder().id, 5 * SEC, 5 * MIN)).toBe(null);
    expect(gapCheckDue(s.ctx, s.folder(), 90)).toBe(true);
    await expect(gapCheck()).rejects.toThrow('Command failed');
    s.fake.refuses.clear();
    at(5 * HOUR);
    await gapCheck();
    expect(s.uids()).toEqual([1, 2]);
    expect(told()).toEqual(['msg 2']);
    expect(ruled).toEqual(['msg 2']);
    expect(gapCheckDue(s.ctx, s.folder(), 90)).toBe(false);
  });

  it('after more than a day it comes in quietly, like mail that an old version missed', async () => {
    s.fake.add(2, NOW);
    s.fake.refuses.add(2);
    for (let t = 0; t <= 31; t += 5) {
      at(t * MIN);
      await sync();
    }
    s.fake.refuses.clear();
    at(25 * HOUR);
    await gapCheck();
    expect(s.uids()).toEqual([1, 2]);
    expect(told()).toEqual([]);
    expect(ruled).toEqual([]);
    expect(rulesDone(2)).toBe(1);
  });

  it('listed by a search on the server meanwhile: the same rules and notification', async () => {
    s.fake.add(2, NOW);
    s.fake.refuses.add(2);
    await sync();
    s.fake.refuses.clear();
    at(2 * HOUR);
    upsertFetched(s.ctx, s.folder(), s.folder().uidvalidity!, await fetchHeaders(client(), [1, 2]));
    await sync();
    expect(told()).toEqual(['msg 2']);
    expect(ruled).toEqual(['msg 2']);
  });

  it('deleted on the server, or a folder with new numbers: it is forgotten', async () => {
    s.fake.add(2, NOW);
    s.fake.refuses.add(2);
    await sync();
    expect(activeWaits(s.ctx, s.folder().id).size).toBe(1);
    s.fake.expunge(2);
    await sync();
    expect(activeWaits(s.ctx, s.folder().id).size).toBe(0);
    s.fake.add(3, NOW);
    s.fake.refuses.add(3);
    await sync();
    s.fake.uidValidity = 101n;
    s.fake.refuses.clear();
    await sync();
    expect(activeWaits(s.ctx, s.folder().id).size).toBe(0);
    expect(told()).toEqual([]);
  });

  it('a server that refuses every mail is not asked for each of them, and all of them are new later', async () => {
    for (let u = 2; u <= 91; u++) {
      s.fake.add(u, NOW);
      s.fake.refuses.add(u);
    }
    s.fake.fetched.length = 0;
    await sync();
    expect(s.fake.fetched.length).toBeLessThan(20);
    s.fake.refuses.clear();
    at(10 * SEC);
    await sync();
    expect(told()).toHaveLength(90);
  });

  /** Syncs as often as the session does until `end`; the number of refused commands of each sync. */
  async function refusedPerSync(from: number, end: number): Promise<number[]> {
    const out: number[] = [];
    let n = 0;
    const fetchAll = s.fake.fetchAll.bind(s.fake);
    s.fake.fetchAll = (...a) => fetchAll(...a).catch((e) => {
      n++;
      throw e;
    });
    for (let t = from; t < end; ) {
      at(t);
      n = 0;
      await sync();
      out.push(n);
      const next = askAgainIn(s.ctx, s.folder().id, 5 * SEC, 5 * MIN);
      if (next === null) break;
      t += next;
    }
    s.fake.fetchAll = fetchAll;
    return out;
  }
  const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);

  for (const many of [60, 200]) {
    it(`${many} new mails refused: a few commands per try, and fewer and fewer tries`, async () => {
      for (let u = 2; u <= many + 1; u++) {
        s.fake.add(u, NOW);
        s.fake.refuses.add(u);
      }
      const early = await refusedPerSync(0, 20 * SEC);
      const upTo5 = await refusedPerSync(20 * SEC, 5 * MIN);
      const upTo30 = await refusedPerSync(5 * MIN, 30 * MIN);
      const counts = `${many}: ${sum(early)} in 20 s, ${sum(early) + sum(upTo5)} in 5 min, ${sum(upTo30)} until 30 min`;
      expect(early[0], counts).toBeLessThanOrEqual(13); // (it looks for one bad mail among good ones)
      expect(Math.max(...early.slice(1), ...upTo5, ...upTo30), counts).toBeLessThanOrEqual(3);
      expect(sum(early) + sum(upTo5), counts).toBeLessThan(50);
      expect(sum(upTo30), counts).toBeLessThan(40);
      // After half an hour the check for missing mail takes over, for all of them.
      await refusedPerSync(30 * MIN, 40 * MIN);
      expect(activeWaits(s.ctx, s.folder().id).size).toBe(0);
      s.fake.refuses.clear();
      at(60 * MIN);
      await gapCheck();
      expect(told()).toHaveLength(many);
    });
  }

  it('the server works again, but not for the first mails: all others come in soon', async () => {
    for (let u = 2; u <= 61; u++) {
      s.fake.add(u, NOW);
      s.fake.refuses.add(u);
    }
    await refusedPerSync(0, 2 * MIN);
    for (let u = 12; u <= 61; u++) s.fake.refuses.delete(u);
    await refusedPerSync(2 * MIN, 15 * MIN);
    expect(told()).toHaveLength(50);
    expect(activeWaits(s.ctx, s.folder().id).size).toBe(10);
  });

  it('new mail that comes in shows that the server works: the refused mail is asked for at once', async () => {
    for (let u = 2; u <= 61; u++) {
      s.fake.add(u, NOW);
      s.fake.refuses.add(u);
    }
    await refusedPerSync(0, 10 * MIN);
    s.fake.refuses.clear();
    s.fake.add(62, NOW);
    at(12 * MIN);
    await sync();
    expect(told()).toHaveLength(61);
  });

  it('a mail that is refused next to an older bad one is asked for after 5 seconds', async () => {
    s.fake.add(2, NOW);
    s.fake.refuses.add(2);
    await refusedPerSync(0, 20 * MIN);
    s.fake.add(3, NOW);
    s.fake.refuses.add(3);
    at(21 * MIN);
    await sync();
    expect(askAgainIn(s.ctx, s.folder().id, 5 * SEC, 5 * MIN)).toBe(5 * SEC);
    s.fake.refuses.delete(3);
    at(21 * MIN + 5 * SEC);
    await sync();
    expect(told()).toEqual(['msg 3']);
  });

  it('the same with very much mail: the folder keeps its place, and no mail is lost', async () => {
    for (let u = 2; u <= 400; u++) {
      s.fake.add(u, NOW);
      s.fake.refuses.add(u);
    }
    expect(await sync()).toBeInstanceOf(Error);
    expect(s.folder().uidnext).toBe(2);
    s.fake.refuses.clear();
    at(10 * SEC);
    await sync();
    expect(told()).toHaveLength(399);
  });

  it('several bad mails between many good ones', async () => {
    const bad = [2, 3, 50, 90, 91, 200];
    for (let u = 2; u <= 200; u++) s.fake.add(u, NOW);
    bad.forEach((u) => s.fake.refuses.add(u));
    await sync();
    expect(s.uids()).toHaveLength(200 - bad.length);
    expect([...activeWaits(s.ctx, s.folder().id)].sort((a, b) => a - b)).toEqual(bad);
  });
});

describe('a sync that breaks off after it stored new mail', () => {
  it('the mail is announced once, and shown at once', async () => {
    s.fake.add(2, NOW);
    s.fake.before['fetch-flags'] = () => {
      throw new Error('connection lost');
    };
    expect(await sync()).toBeInstanceOf(Error);
    s.ctx.hub.flush();
    expect(s.events.filter((e) => e.type === 'messages:changed')).toHaveLength(1);
    expect(s.folder().unread_count).toBe(2);
    expect(told()).toEqual(['msg 2']);
    s.fake.before = {};
    await sync();
    await sync();
    expect(told()).toEqual(['msg 2']);
    expect(ruled).toEqual(['msg 2']);
  });

  it('the app stopped before it was announced: the next start does it, once', async () => {
    s.fake.add(2, NOW);
    await s.run(); // (and nothing after it)
    at(3 * HOUR);
    s.fake.condstore = true;
    await sync();
    await sync();
    expect(told()).toEqual(['msg 2']);
    expect(ruled).toEqual(['msg 2']);
  });

  it('two that hand over at the same time announce it once', async () => {
    s.fake.add(2, NOW);
    await s.run();
    await Promise.all([deliverNews(s.ctx, s.folder().id), deliverNews(s.ctx, s.folder().id)]);
    expect(told()).toEqual(['msg 2']);
  });

  it('good mail 2 and refused mail 3', async () => {
    s.fake.add(2, NOW);
    s.fake.add(3, NOW);
    s.fake.refuses.add(3);
    await sync();
    expect(told()).toEqual(['msg 2']);
    expect(ruled).toEqual(['msg 2']);
  });
});

it('at random: refused, left out, broken off, read, deleted: every new mail is announced once, and none is lost', async () => {
  for (let seed = 1; seed <= 80; seed++) {
    const r = random(seed);
    s = setupSync();
    now = T0;
    s.ctx.now = () => now;
    s.fake.condstore = r() < 0.5;
    s.fake.add(1);
    await s.run();
    s.db.prepare("INSERT INTO kv (k, v) VALUES ('notify_since:acc-1', '1')").run();
    const gone = new Set<string>();
    for (let i = 0; i < 25; i++) {
      now += r() * 10 * MIN;
      const fresh: number[] = [];
      for (let n = Math.floor(r() * 4); n > 0; n--) {
        s.fake.add(s.fake.top + 1, NOW);
        s.fake.msgs.at(-1)!.internalDate = new Date(now);
        fresh.push(s.fake.top);
      }
      for (const u of fresh) if (r() < 0.4) (r() < 0.7 ? s.fake.refuses : s.fake.silent).add(u);
      if (r() < 0.3) (r() < 0.5 ? s.fake.refuses : s.fake.silent).clear();
      if (r() < 0.2) {
        const m = s.fake.msgs[1 + Math.floor(r() * (s.fake.msgs.length - 1))];
        if (m) gone.add(m.subject);
        if (m) s.fake.expunge(m.uid, r() < 0.5);
      }
      if (r() < 0.2) s.fake.before[r() < 0.5 ? 'search' : 'fetch-flags'] = () => { throw new Error('connection lost'); };
      if (r() < 0.8) await sync();
      else await s.run().catch(() => undefined); // the app stopped here
      s.fake.before = {};
      if (r() < 0.3) await gapCheck().catch(() => undefined);
    }
    s.fake.refuses.clear();
    s.fake.silent.clear();
    now += 5 * MIN;
    await sync();
    await gapCheck();
    const names = told();
    expect(s.uids(), `seed ${seed}`).toEqual(s.fake.msgs.map((m) => m.uid));
    expect(new Set(names).size, `seed ${seed}: twice`).toBe(names.length);
    const missed = s.fake.msgs.slice(1).map((m) => m.subject).filter((n) => !names.includes(n) && !gone.has(n));
    expect(missed, `seed ${seed}: not announced`).toEqual([]);
    s.ctx.hub.flush();
    s.db.close();
  }
});

it('the notes about a folder go with it: the next folder can get its number', async () => {
  const names = ['bad_mail:gap', 'bad_mail:older', 'new_mail', 'gap_check', 'rows_checked'];
  const notes = () => s.db.prepare("SELECT k FROM kv WHERE k LIKE '%:%' AND k NOT LIKE 'notify%' ORDER BY k").pluck().all() as string[];
  const put = (id: number) => names.forEach((n) => s.db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(`${n}:${id}`, '1'));
  const inbox = { path: 'INBOX', name: 'INBOX', delimiter: '/', role: 'inbox' as const, subscribed: true, selectable: true };
  const other = (path: string) => ({ ...inbox, path, name: path, role: null });
  const idOf = (path: string) => s.ctx.folders.rowsForAccount('acc-1').find((f) => f.path === path)!.id;
  s.ctx.folders.syncListed('acc-1', [inbox, ...Array.from({ length: 11 }, (_, i) => other(`F${i}`))]);
  put(idOf('INBOX')); // 1
  put(idOf('F9')); // 11
  put(idOf('F10'));
  s.ctx.folders.delete(idOf('F10'));
  expect(notes()).toHaveLength(10);
  s.ctx.folders.syncListed('acc-1', [inbox, other('F1')]);
  expect(notes()).toEqual(names.map((n) => `${n}:${s.folder().id}`).sort());
  s.ctx.accounts.remove('acc-1');
  expect(notes()).toEqual([]);
});

describe('older mail that the server refuses', () => {
  it('"load older" gets the others at once; the check for missing mail asks for it again, also outside the window', async () => {
    s = setupSync();
    for (let u = 1; u <= 8; u++) s.fake.add(u, 300);
    s.fake.add(9, 1);
    await s.run();
    await gapCheck();
    s.fake.refuses.add(4);
    await loadOlder(s.ctx, client(), s.folder().id);
    s.ctx.folders.saveSyncState(s.folder().id, { historyComplete: false }); // (as if there were even older mail)
    expect(s.uids()).toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
    expect(gapCheckDue(s.ctx, s.folder(), 90)).toBe(true);
    s.fake.refuses.clear();
    await gapCheck();
    expect(s.uids()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(told()).toEqual([]);
  });

  it('when nothing comes in it fails until the third try and half an hour, each kind with its own count', async () => {
    s = setupSync();
    s.ctx.now = () => now;
    s.fake.add(1, 200);
    s.fake.add(2, 1);
    await s.run();
    s.fake.refuses.add(1);
    const older = () => loadOlder(s.ctx, client(), s.folder().id);
    for (const t of [0, 1, 2, 3, 29]) {
      at(t * MIN);
      await expect(older()).rejects.toThrow('Command failed');
    }
    at(31 * MIN);
    await expect(widenFolder(s.ctx, client(), s.folder(), 365)).rejects.toThrow('Command failed');
    expect(await older()).toMatchObject({ fetched: 0, reachedStart: true });
  });

  it('failures of long ago do not count', async () => {
    s = setupSync();
    s.ctx.now = () => now;
    s.fake.add(1, 200);
    s.fake.add(2, 1);
    await s.run();
    s.fake.refuses.add(1);
    for (const t of [0, 1, 2, 24 * 60]) {
      at(t * MIN);
      await expect(loadOlder(s.ctx, client(), s.folder().id)).rejects.toThrow('Command failed');
    }
  });
});
