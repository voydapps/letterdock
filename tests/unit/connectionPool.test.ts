// The work pool: a job the user waits for does not wait for a dead connection or behind background work.
import type { ImapFlow } from 'imapflow';
import { describe, expect, it } from 'vitest';
import { jobStartOf, Semaphore, WorkPool } from '../../src/engine/imap/connectionPool';

const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Fake { name: number; usable: boolean; noops: number; dead: boolean; closed: boolean }

function setup(rest = { afterMs: 50, checkMs: 100 }) {
  const made: Fake[] = [];
  let silent = 0;
  const pool = new WorkPool(
    async () => {
      const f: Fake & Record<string, unknown> = {
        name: made.length + 1, usable: true, noops: 0, dead: false, closed: false,
        noop: () => { f.noops++; return f.dead ? new Promise(() => undefined) : Promise.resolve(); },
        close: () => { f.closed = true; f.usable = false; },
        logout: async () => undefined,
      };
      made.push(f);
      return f as unknown as ImapFlow;
    },
    () => 2, new Semaphore(12), () => 60_000, () => void silent++, rest,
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

  it('is not asked right after it was used, nor for a sync or background job', async () => {
    const s = setup();
    await s.pool.run('user', s.nameOf);
    await s.pool.run('user', s.nameOf);
    await quiet(80);
    await s.pool.run('sync', s.nameOf);
    await quiet(80);
    await s.pool.run('background', s.nameOf);
    expect(s.made).toHaveLength(1);
    expect(s.made[0]!.noops).toBe(0);
    await s.pool.close();
  });

  it('is asked while the pool closes: that does not hang, and no new one is opened', async () => {
    const s = setup({ afterMs: 0, checkMs: 200 });
    await s.pool.run('user', s.nameOf);
    s.made[0]!.dead = true;
    const job = s.pool.run('user', s.nameOf).catch((e: Error) => e.message);
    await quiet(20);
    await s.pool.close();
    expect(await job).toBe('pool closed');
    expect(s.made).toHaveLength(1);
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
