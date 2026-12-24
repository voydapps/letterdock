// The work pool: a job the user waits for does not wait for a dead connection or behind background work.
import type { ImapFlow } from 'imapflow';
import { describe, expect, it } from 'vitest';
import { jobStartOf, Semaphore, WorkPool } from '../../src/engine/imap/connectionPool';

const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Fake { name: number; usable: boolean; noops: number; dead: boolean; closed: boolean }

function setup(rest = { afterMs: 50, checkMs: 100, graceMs: 200 }, close = { ms: 60_000, keepMs: 0 }) {
  const made: Fake[] = [];
  let silent = 0;
  const pool = new WorkPool(
    async () => {
      const f: Fake & Record<string, unknown> = {
        name: made.length + 1, usable: true, noops: 0, dead: false, closed: false,
        noop: () => { f.noops++; return f.dead ? new Promise(() => undefined) : Promise.resolve(); },
        close: () => { f.closed = true; f.usable = false; },
        logout: async () => { f.closed = true; f.usable = false; },
      };
      made.push(f);
      return f as unknown as ImapFlow;
    },
    () => 2, new Semaphore(12), () => close.ms, () => void silent++, rest, close.keepMs,
  );
  const nameOf = async (c: ImapFlow) => (c as unknown as Fake).name;
  return { pool, made, nameOf, silent: () => silent };
}

describe('a connection that rested', () => {
  it('is dead: the job of a user gets a new one soon', async () => {
    const s = setup();
    await s.pool.run('user', s.nameOf);
    s.made[0]!.dead = true;
    await quiet(80);
    const t0 = performance.now();
    expect(await s.pool.run('user', s.nameOf)).toBe(2);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(s.made[0]!.closed).toBe(true);
    expect(s.silent()).toBe(1); // the main connection is asked too
    await s.pool.close();
  });

  it('answers: it is used, after one question', async () => {
    const s = setup();
    await s.pool.run('user', s.nameOf);
    await quiet(80);
    expect(await s.pool.run('user', s.nameOf)).toBe(1);
    expect(s.made[0]!.noops).toBe(1);
    await s.pool.close();
  });

  it('is not asked right after it was used; after a rest it is asked for a sync or background job too', async () => {
    const s = setup();
    await s.pool.run('user', s.nameOf);
    await s.pool.run('user', s.nameOf);
    expect(s.made[0]!.noops).toBe(0);
    await quiet(80);
    await s.pool.run('sync', s.nameOf);
    await quiet(80);
    await s.pool.run('background', s.nameOf);
    expect(s.made).toHaveLength(1);
    expect(s.made[0]!.noops).toBe(2);
    await s.pool.close();
  });

  it('is dead: a sync gets a new one after the last chance of the old one, never both at once', async () => {
    const s = setup();
    await s.pool.run('user', s.nameOf);
    s.made[0]!.dead = true;
    await quiet(80);
    const job = s.pool.run('sync', s.nameOf);
    await quiet(200); // later than checkMs: a job of a user would have opened a second one by now
    expect(s.made).toHaveLength(1);
    expect(await job).toBe(2);
    expect(s.made[0]!.closed).toBe(true);
    expect(s.silent()).toBe(1);
    await s.pool.close();
  });

  it('is asked for a sync while everything is dropped: that ends at once', async () => {
    const s = setup({ afterMs: 0, checkMs: 2000, graceMs: 2000 });
    await s.pool.run('user', s.nameOf);
    s.made[0]!.dead = true;
    const job = s.pool.run('sync', s.nameOf).catch((e: Error) => e.message);
    await quiet(20);
    s.pool.dropAll();
    expect(await Promise.race([job, quiet(500).then(() => 'still waiting')])).toBe('pool closed');
    expect(s.made).toHaveLength(1);
    await s.pool.close();
  });

  it('is asked while the pool closes: that does not hang, and no new one is opened', async () => {
    const s = setup({ afterMs: 0, checkMs: 200, graceMs: 200 });
    await s.pool.run('user', s.nameOf);
    s.made[0]!.dead = true;
    const job = s.pool.run('user', s.nameOf).catch((e: Error) => e.message);
    await quiet(20);
    await s.pool.close();
    expect(await job).toBe('pool closed');
    expect(s.made).toHaveLength(1);
  });
});

describe('a rested connection that does not answer in time', () => {
  type Hand = { client: ImapFlow; closed: boolean; loggedOut: boolean; answer(): void };
  /** Every login after the first ones, and every NOOP, waits until the test settles it. */
  async function start(o: { first?: number; max?: number } = {}) {
    const made: Hand[] = [];
    const logins: { ok(): void; refuse(): void }[] = [];
    let direct = o.first ?? 1;
    let silent = 0;
    const make = (): Hand => {
      const wait: { yes(): void; no(e: Error): void }[] = [];
      const c = {
        usable: true,
        noop: () => new Promise<void>((yes, no) => void wait.push({ yes, no })),
        // (As the real one: closing ends the command that waits.)
        close: () => { h.closed = true; c.usable = false; wait.splice(0).forEach((w) => w.no(new Error('closed'))); },
        logout: async () => { h.loggedOut = true; c.usable = false; },
      };
      const h: Hand = { client: c as unknown as ImapFlow, closed: false, loggedOut: false, answer: () => wait.splice(0).forEach((w) => w.yes()) };
      made.push(h);
      return h;
    };
    const pool = new WorkPool(
      () => direct-- > 0
        ? Promise.resolve(make().client)
        : new Promise((yes, no) => logins.push({ ok: () => yes(make().client), refuse: () => no(new Error('Too many simultaneous connections')) })),
      () => o.max ?? 2, new Semaphore(12), () => 60_000, () => void silent++, { afterMs: 20, checkMs: 40, graceMs: 300 },
    );
    const used = async (c: ImapFlow) => made.findIndex((m) => m.client === c) + 1;
    await Promise.all(Array.from({ length: o.first ?? 1 }, () => pool.run('sync', () => quiet(5))));
    await quiet(40);
    const open = () => pool.run('user', used).catch((e: Error) => e.message);
    const inPool = () => pool as unknown as { active: number; idle: unknown[]; busy: Set<unknown> };
    /** The slots are all free again: as many jobs as allowed run side by side, no more. */
    const slotsRight = async () => {
      expect(inPool().active).toBe(0);
      expect(inPool().busy.size).toBe(0);
      expect(inPool().idle.length).toBeLessThanOrEqual(o.max ?? 2);
    };
    return { pool, made, logins, open, inPool, slotsRight, silent: () => silent };
  }

  it('a late answer: the old one is used and nobody is told it is dead; the new one rests', async () => {
    const s = await start();
    const job = s.open();
    await quiet(80);
    expect(s.logins).toHaveLength(1);
    expect(s.made[0]!.closed).toBe(false);
    s.made[0]!.answer();
    expect(await job).toBe(1);
    s.logins[0]!.ok();
    await quiet(5);
    expect(s.made[1]).toMatchObject({ closed: false, loggedOut: false });
    expect(s.inPool().idle).toHaveLength(2);
    expect(s.silent()).toBe(0);
    await s.slotsRight();
    await s.pool.close();
  });

  it('a late answer with no place left: the new one signs out', async () => {
    const s = await start({ max: 1 });
    const job = s.open();
    await quiet(80);
    s.made[0]!.answer();
    expect(await job).toBe(1);
    s.logins[0]!.ok();
    await quiet(5);
    expect(s.made[1]!.loggedOut).toBe(true);
    expect(s.made[0]!.closed).toBe(false);
    await s.slotsRight();
    await s.pool.close();
  });

  it('the new login is refused: the late answer still counts, whichever comes first', async () => {
    for (const refusedFirst of [true, false]) {
      const s = await start();
      const job = s.open();
      await quiet(80);
      if (refusedFirst) s.logins[0]!.refuse();
      else s.made[0]!.answer();
      await quiet(20);
      if (refusedFirst) s.made[0]!.answer();
      else s.logins[0]!.refuse();
      expect(await job).toBe(1);
      expect(s.logins).toHaveLength(1);
      expect(s.silent()).toBe(0);
      expect(s.made[0]!.closed).toBe(false);
      await s.slotsRight();
      await s.pool.close();
    }
  });

  it('the new login is refused and the old one never answers: the reason of the login is told, after one try', async () => {
    const s = await start();
    const job = s.open();
    await quiet(80);
    s.logins[0]!.refuse();
    await quiet(20);
    s.made[0]!.client.close();
    expect(await job).toBe('Too many simultaneous connections');
    expect(s.logins).toHaveLength(1);
    await s.slotsRight();
    await s.pool.close();
  });

  it('the new login is refused and the old one stays silent: it gets a last chance, not the whole silence limit', async () => {
    const s = await start({ first: 2 });
    const job = s.open();
    await quiet(80);
    const t0 = performance.now();
    s.logins[0]!.refuse();
    await quiet(150);
    expect(s.made.map((m) => m.closed)).toEqual([false, false]); // it may still answer
    expect(await Promise.race([job, quiet(2000).then(() => 'still waiting')])).toBe('Too many simultaneous connections');
    expect(performance.now() - t0).toBeGreaterThan(250);
    expect(s.made.map((m) => m.closed)).toEqual([true, true]);
    expect(s.silent()).toBe(1);
    expect(s.logins).toHaveLength(1);
    await s.slotsRight();
    await s.pool.close();
  });

  it('really dead: the new one is used; only then the other resting ones go too', async () => {
    const s = await start({ first: 2 });
    const job = s.open();
    await quiet(80);
    expect(s.made.map((m) => m.closed)).toEqual([false, false]);
    expect(s.silent()).toBe(0);
    s.logins[0]!.ok();
    expect(await job).toBe(3);
    expect(s.made.map((m) => m.closed)).toEqual([true, true, false]);
    expect(s.silent()).toBe(1);
    await s.slotsRight();
    await s.pool.close();
  });

  it('the server closed it: a new one is opened, the other resting ones stay', async () => {
    const s = await start({ first: 2 });
    const job = s.open();
    const asked = [...s.inPool().busy];
    await quiet(5);
    (([...s.inPool().busy][0] ?? asked[0]) as ImapFlow).close();
    await quiet(5);
    s.logins[0]!.ok();
    expect(await job).toBe(3);
    expect(s.made.filter((m) => m.closed)).toHaveLength(1);
    expect(s.silent()).toBe(0);
    await s.pool.close();
  });

  it('both come at the same moment: none is lost', async () => {
    for (const oldFirst of [true, false]) {
      const s = await start({ max: 1 });
      const job = s.open();
      await quiet(80);
      if (oldFirst) s.made[0]!.answer();
      s.logins[0]!.ok();
      if (!oldFirst) s.made[0]!.answer();
      const used = (await job) as number;
      await quiet(5);
      const other = s.made[used === 1 ? 1 : 0]!;
      expect(other.closed || other.loggedOut).toBe(true);
      expect(s.inPool().idle).toHaveLength(1);
      await s.slotsRight();
      await s.pool.close();
    }
  });

  it('close() or dropAll() in the middle ends both at once', async () => {
    for (const end of ['close', 'dropAll'] as const) {
      const s = await start();
      const job = s.open();
      await quiet(80);
      const t0 = performance.now();
      await s.pool[end]();
      expect(await job).toBe('pool closed');
      expect(performance.now() - t0).toBeLessThan(500);
      expect(s.made[0]!.closed).toBe(true);
      s.logins[0]!.ok(); // comes too late
      await quiet(5);
      expect(s.made[1]!.closed).toBe(true);
      expect(s.silent()).toBe(0);
      await s.slotsRight();
      await s.pool.close();
    }
  });

  it('dropAll() while the new one is still on its way and the old one works: the new one goes as well', async () => {
    const s = await start();
    const job = s.open();
    await quiet(80);
    s.made[0]!.answer();
    expect(await job).toBe(1);
    s.pool.dropAll();
    s.logins[0]!.ok();
    await quiet(5);
    expect(s.made.map((m) => m.closed)).toEqual([true, true]);
    await s.pool.close();
  });

  it('two opens at once: one extra connection at a time, and one refused login for both', async () => {
    const s = await start({ first: 2 });
    const jobs = [s.open(), s.open()];
    await quiet(80);
    expect(s.logins).toHaveLength(1);
    s.logins[0]!.refuse();
    await quiet(20);
    expect(s.logins).toHaveLength(1);
    s.made.forEach((m) => m.answer());
    expect((await Promise.all(jobs)).sort()).toEqual([1, 2]);
    expect(s.silent()).toBe(0);
    await s.slotsRight();
    await s.pool.close();
  });
});

it('tells how a job got its connection', async () => {
  const s = setup();
  const start = async (c: ImapFlow) => jobStartOf(c)!;
  expect((await s.pool.run('user', start)).newConnection).toBe(true);
  const busy = [1, 2].map(() => s.pool.run('sync', () => quiet(150)));
  const waited = await s.pool.run('user', start);
  expect(waited.newConnection).toBe(false);
  expect(waited.queueMs).toBeGreaterThan(80);
  await Promise.all(busy);
  await s.pool.close();
});

it('after the user opened something one connection stays open longer; after other jobs none does', async () => {
  const s = setup({ afterMs: 10_000, checkMs: 100, graceMs: 200 }, { ms: 100, keepMs: 1000 });
  const open = () => s.made.filter((m) => !m.closed).length;
  // Also jobs that go first, but that nobody clicked (a draft upload, a look into Sent, the folder list).
  for (const lane of ['sync', 'user'] as const) {
    await Promise.all([1, 2].map(() => s.pool.run(lane, () => quiet(5))));
    await quiet(300);
    expect(open()).toBe(0);
  }
  s.pool.keepForUser();
  await Promise.all([1, 2].map(() => s.pool.run('user', () => quiet(5))));
  expect(open()).toBe(2);
  await quiet(400);
  expect(open()).toBe(1);
  s.pool.keepForUser();
  await s.pool.run('user', s.nameOf);
  expect(s.made).toHaveLength(6); // no new login
  await quiet(700);
  expect(open()).toBe(1); // the time counts from the last open
  await quiet(700);
  expect(open()).toBe(0);
  await s.pool.close();
});

it('background work leaves one connection free, a sync may take it, and the limit stays', async () => {
  const s = setup();
  let now = 0;
  let most = 0;
  const work = async () => {
    most = Math.max(most, ++now);
    await quiet(400);
    now--;
  };
  const jobs = [1, 2, 3].map(() => s.pool.run('background', work));
  const t0 = performance.now();
  await s.pool.run('user', s.nameOf);
  expect(performance.now() - t0).toBeLessThan(200);
  expect(most).toBe(1);
  jobs.push(s.pool.run('sync', work));
  await Promise.all(jobs);
  expect(most).toBe(2);
  expect(s.made).toHaveLength(2);
  await s.pool.close();
});

describe('while background work waits, the free connection is open already', () => {
  function slowLogin(o: { ms: number; failFrom?: number; closeMs?: number }) {
    let logins = 0;
    const pool = new WorkPool(
      async () => {
        const n = ++logins;
        await quiet(o.ms);
        if (n >= (o.failFrom ?? Infinity)) throw new Error('refused');
        const c = { usable: true, noop: async () => undefined, close: () => void (c.usable = false), logout: async () => void (c.usable = false) };
        return c as unknown as ImapFlow;
      },
      () => 2, new Semaphore(12), () => o.closeMs ?? 60_000,
    );
    return { pool, logins: () => logins };
  }

  it('a click needs no new login, and there are no more logins than with two background jobs side by side', async () => {
    const s = slowLogin({ ms: 500 });
    const jobs = [1, 2].map(() => s.pool.run('background', () => quiet(1000)));
    await quiet(800);
    const t0 = performance.now();
    await s.pool.run('user', async () => undefined);
    expect(performance.now() - t0).toBeLessThan(300);
    await Promise.all(jobs);
    expect(s.logins()).toBe(2);
    await s.pool.close();
  });

  it('it is not closed and opened again and again while the background work goes on', async () => {
    const s = slowLogin({ ms: 5, closeMs: 50 });
    await Promise.all(Array.from({ length: 10 }, () => s.pool.run('background', () => quiet(40))));
    expect(s.logins()).toBe(2);
    await s.pool.close();
  });

  it('it cannot be opened: no more tries than background jobs, and those go on', async () => {
    const s = slowLogin({ ms: 5, failFrom: 2 });
    const done = await Promise.all([1, 2, 3, 4].map(() => s.pool.run('background', () => quiet(40).then(() => 'done'))));
    expect(done).toEqual(['done', 'done', 'done', 'done']);
    expect(s.logins()).toBeLessThanOrEqual(4);
    await s.pool.close();
  });
});

it('a background job that takes long does not hold up the other background work', async () => {
  const pool = new WorkPool(
    async () => ({ usable: true, close: () => undefined, logout: async () => undefined }) as unknown as ImapFlow,
    () => 2, new Semaphore(12), undefined, undefined, undefined, undefined, 100,
  );
  let free = () => {};
  const stuck = pool.run('background', () => new Promise<void>((res) => (free = res)));
  const t0 = performance.now();
  const next = pool.run('background', async () => performance.now() - t0);
  expect(await next).toBeGreaterThan(80); // nothing else happens in the pool meanwhile
  expect(await pool.run('background', async () => performance.now() - t0)).toBeLessThan(400);
  free();
  await stuck;
  await pool.close();
});

it('with only one connection allowed, background work still runs', async () => {
  const one = new WorkPool(async () => ({ usable: true, close: () => undefined, logout: async () => undefined }) as unknown as ImapFlow, () => 1, new Semaphore(12));
  expect(await one.run('background', async () => 'done')).toBe('done');
  await one.close();
});

it('the limit over all accounts holds, also when a new job comes at the moment a place gets free', async () => {
  const sem = new Semaphore(1);
  let now = 0;
  let most = 0;
  const job = (r: () => void) => {
    most = Math.max(most, ++now);
    return quiet(5).then(() => (now--, r()));
  };
  const first = await sem.acquire();
  const waiting = sem.acquire().then(job);
  first();
  const late = sem.acquire().then(job);
  await Promise.all([waiting, late]);
  expect(most).toBe(1);
  (await sem.acquire())(); // no place got lost
});

it('the limit over all accounts: other jobs leave the last places to the user', async () => {
  const sem = new Semaphore(4, 2);
  let others = 0;
  const free: (() => void)[] = [];
  for (let i = 0; i < 5; i++) void sem.acquire().then((r) => (others++, free.push(r)));
  await quiet(5);
  expect(others).toBe(2);
  const got = await Promise.race([Promise.all([sem.acquire(true), sem.acquire(true)]), quiet(50).then(() => null)]);
  expect(got).not.toBeNull();
  got!.forEach((r) => r());
  await quiet(5);
  expect(others).toBe(2); // the places of the user stay free
  free.shift()!();
  await quiet(5);
  expect(others).toBe(3);
});

it('other accounts use all places for hanging jobs, and syncs of this one wait for a place: a click goes first', async () => {
  const sem = new Semaphore(3, 1);
  const others = [await sem.acquire(), await sem.acquire()];
  const pool = new WorkPool(async () => ({ usable: true, close: () => undefined, logout: async () => undefined }) as unknown as ImapFlow, () => 2, sem);
  const done: string[] = [];
  const syncs = ['sync 1', 'sync 2'].map((n) => pool.run('sync', async () => void done.push(n)));
  await quiet(5);
  const clicks = ['click 1', 'click 2'].map((n) => pool.run('user', async () => void done.push(n)));
  await Promise.race([Promise.all(clicks), quiet(200)]);
  expect(done).toEqual(['click 1', 'click 2']);
  others.forEach((r) => r());
  await Promise.all(syncs); // they had to wait, and are not lost
  expect(done.slice(2)).toEqual(['sync 1', 'sync 2']);
  await pool.close();
});

it('the limit over all accounts: a job of a user goes before the ones that waited longer', async () => {
  const sem = new Semaphore(1);
  const release = await sem.acquire();
  const order: string[] = [];
  const take = (name: string, urgent: boolean) => sem.acquire(urgent).then((r) => { order.push(name); r(); });
  const all = [take('sync 1', false), take('sync 2', false), take('user 1', true), take('user 2', true)];
  release();
  await Promise.all(all);
  expect(order).toEqual(['user 1', 'user 2', 'sync 1', 'sync 2']);
});

describe('a click has no place because other jobs are silent', () => {
  const END = 200;
  /** Connections that answer after the time that is asked for; `Infinity`: never. A closed one ends its command. */
  function slowServer(size = 2) {
    let logins = 0;
    type C = { usable: boolean; got: number; cut: Set<() => void> };
    const pool = new WorkPool(
      async () => {
        logins++;
        const c: C & Record<string, unknown> = { usable: true, got: 0, cut: new Set(), stats: () => ({ sent: 0, received: c.got }) };
        c.noop = async () => undefined;
        c.close = () => {
          c.usable = false;
          for (const cut of c.cut) cut();
        };
        c.logout = async () => (c.close as () => void)();
        return c as unknown as ImapFlow;
      },
      () => size, new Semaphore(12), () => 60_000, undefined, { afterMs: 60_000, checkMs: 100, graceMs: 200 }, 0, END / 4,
      { ms: END / 4, endMs: END, ask: () => undefined },
    );
    const command = (client: ImapFlow, ms: number) =>
      new Promise<void>((res, rej) => {
        const c = client as unknown as C;
        const cut = () => rej(new Error('connection closed'));
        c.cut.add(cut);
        if (ms < Infinity) setTimeout(() => c.usable && (c.got++, c.cut.delete(cut), res()), ms);
      });
    const click = async () => {
      const t0 = performance.now();
      await pool.run('user', (c) => command(c, 5));
      return performance.now() - t0;
    };
    return { pool, command, click, logins: () => logins };
  }

  it('two syncs that hang: one of them gives its place back, and is done again', async () => {
    const s = slowServer();
    const runs = [0, 0];
    const jobs = runs.map((_, i) => s.pool.run('sync', (c) => s.command(c, runs[i]!++ === 0 && runs[0]! > 0 ? Infinity : 5)));
    void jobs[1]!.catch(() => undefined);
    const took = await s.click();
    expect(took).toBeGreaterThan(END * 0.8);
    expect(took).toBeLessThan(END * 2.5);
    await jobs[0];
    expect(runs).toEqual([2, 1]); // one job for one click
    expect(s.logins()).toBe(3);
    await s.pool.close();
  });

  it('a job whose command just ends when its connection is closed (without an error) is done again too', async () => {
    const s = slowServer(1);
    let runs = 0;
    const job = s.pool.run('sync', (c) => s.command(c, runs++ === 0 ? Infinity : 5).then(() => 'answer', () => 'nothing'));
    await s.click();
    expect(await job).toBe('answer');
    expect(runs).toBe(2);
    await s.pool.close();
  });

  it('a background job goes before a sync', async () => {
    const s = slowServer();
    const ended: string[] = [];
    for (const lane of ['sync', 'background'] as const) {
      let runs = 0;
      void s.pool.run(lane, (c) => s.command(c, runs++ === 0 ? Infinity : 5).catch((e) => (ended.push(lane), Promise.reject(e)))).catch(() => undefined);
    }
    await s.click();
    expect(ended).toEqual(['background']);
    await s.pool.close();
  });

  it('jobs that are only slow get through, however often the user clicks', async () => {
    const s = slowServer(1);
    for (const lane of ['background', 'sync'] as const) {
      let runs = 0;
      let done = false;
      const job = s.pool.run(lane, (c) => (runs++, s.command(c, END * 1.25))).then(() => (done = true));
      const clicks: Promise<number>[] = [];
      while (!done && clicks.length < 100) {
        clicks.push(s.click());
        await quiet(END / 5);
      }
      await job;
      expect(runs).toBe(lane === 'background' ? 2 : 1); // the second one gets the time at once
      await Promise.all(clicks);
    }
    await s.pool.close();
  });

  it('a server that answers late is remembered for a while; one that never answered is not', async () => {
    const s = slowServer(1);
    /** How often a job runs that needs `ms`, with a click behind it. `Infinity`: only the first time. */
    const runsOf = async (ms: number) => {
      let runs = 0;
      const job = s.pool.run('sync', (c) => s.command(c, runs++ === 0 || ms < Infinity ? ms : 5));
      await Promise.all([job, s.click()]);
      return runs;
    };
    expect(await runsOf(Infinity)).toBe(2);
    expect(await runsOf(END * 1.25)).toBe(2); // (the one before proves nothing about the server)
    expect(await runsOf(END * 1.25)).toBe(1);
    expect(await runsOf(END * 1.25)).toBe(1);
    const mind = (s.pool as unknown as { slowest: { at: number } }).slowest;
    mind.at -= 31 * 60_000;
    expect(await runsOf(END * 1.25)).toBe(2);
    await s.pool.close();
  });

  it('one answer after a very long time (the PC slept): a click behind a job that hangs still gets its turn', async () => {
    const s = slowServer(1);
    await Promise.all([s.pool.run('sync', (c) => s.command(c, END * 1.25)), s.click()]);
    (s.pool as unknown as { slowest: { ms: number } }).slowest.ms = END * 1000;
    let runs = 0;
    const job = s.pool.run('sync', (c) => s.command(c, runs++ === 0 ? Infinity : 5));
    expect(await Promise.race([s.click(), new Promise((r) => setTimeout(() => r(Infinity), END * 12))])).toBeLessThan(END * 10);
    await job;
    await s.pool.close();
  });

  it('random jobs and clicks: every one is done, none is ended more than three times', async () => {
    let seed = 7;
    const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const s = slowServer();
    let going = true;
    const waits: Promise<number>[] = [];
    const clicking = (async () => {
      while (going) {
        waits.push(s.click());
        await quiet(rand() * END * 0.6);
      }
    })();
    let most = 0;
    await Promise.all(
      Array.from({ length: 14 }, async () => {
        await quiet(rand() * END * 8);
        const parts = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => END * (rand() < 0.4 ? 1 + rand() * 3 : rand() * 0.5));
        let runs = 0;
        await s.pool.run(rand() < 0.5 ? 'sync' : 'background', async (c) => {
          most = Math.max(most, ++runs);
          for (const ms of parts) await s.command(c, ms);
        });
      }),
    );
    going = false;
    await clicking;
    expect(Math.max(...(await Promise.all(waits)))).toBeLessThan(END * 12);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
    await s.pool.close();
  }, 60_000);

  it('the pool closes: a job that was ended for a click is not done again', async () => {
    const s = slowServer(1);
    const job = s.pool.run('sync', (c) => s.command(c, Infinity)).catch((e: Error) => e.message);
    const click = s.click().catch(() => 0);
    await quiet(END * 1.1);
    await s.pool.close();
    expect(await job).toMatch(/closed/);
    await click;
  });
});
