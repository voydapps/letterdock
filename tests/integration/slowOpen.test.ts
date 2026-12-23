// Opening a message: a dead connection does not keep the user waiting, and a slow open explains itself in the log.
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { MessageBody } from '../../src/shared/ipc';
import type { Logger } from '../../src/engine/logger';
import type { Semaphore } from '../../src/engine/imap/connectionPool';
import { createHarness, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let imap: FakeImapServer;
let h: Harness;
let proxy: net.Server | null = null;
let lines: { data: Record<string, unknown>; text: string }[] = [];

afterEach(async () => {
  await h?.cleanup();
  proxy?.close();
  proxy = null;
  await imap?.close();
});

const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
const open = (id: number) => h.engine.handle('messages.get', { messageId: id }) as Promise<MessageBody>;
const slow = () => lines.filter((l) => l.text === 'opening a message took long');

/** The connections that are open now go silent (nobody is told); new ones work. */
let goSilent: () => void;

async function boot(o: HarnessOptions = {}): Promise<number[]> {
  imap = await startFakeImap({ inbox: ['Secret one', 'Secret two'].map((subject) => ({ raw: rawMessage({ subject, messageId: `<${subject.replace(' ', '')}@x>` }) })) });
  const pipes = new Set<{ silent: boolean }>();
  goSilent = () => pipes.forEach((p) => (p.silent = true));
  proxy = net.createServer((a) => {
    const b = net.connect(imap.port, imap.host);
    const state = { silent: false };
    pipes.add(state);
    for (const [x, y] of [[a, b], [b, a]] as const) {
      x.on('data', (d) => void (!state.silent && y.write(d)));
      x.on('close', () => y.destroy());
      x.on('error', () => undefined);
    }
  });
  await new Promise<void>((r) => proxy!.listen(0, imap.host, () => r()));
  lines = [];
  const keep = (data: Record<string, unknown>, text: string) => void lines.push({ data, text });
  const none = () => undefined;
  const log = { info: keep, debug: none, warn: none, error: none, trace: none, fatal: none } as unknown as Logger;
  h = await createHarness(imap, { log, ...o });
  const acc = await h.addAccount({ imap: { host: imap.host, port: (proxy.address() as net.AddressInfo).port, security: 'ssl' } });
  await waitFor('rows with text', () => h.inboxMessages(acc.id).filter((m) => m.snippet).length === 2);
  await waitForInboxCursors(h, [acc.id]);
  await quiet(300);
  return h.inboxMessages(acc.id).map((m) => m.id);
}

it('a dead connection: a new one is used after a short check', async () => {
  const ids = await boot({ connTimings: { workRest: { afterMs: 0, checkMs: 300, graceMs: 1000 }, workSilenceMs: 6000 } });
  await open(ids[0]!);
  goSilent();
  const t0 = Date.now();
  expect((await open(ids[1]!)).text).toContain('Hello');
  expect(Date.now() - t0).toBeLessThan(4000);
});

/** Real proportions, only shorter: the rest check is far away, so only the silence during the read counts. */
const QUICK = { openSilenceMs: 300, workRest: { afterMs: 10_000, checkMs: 300, graceMs: 1000 }, workSilenceMs: 8000 };

it('the connection died right after it was used: the mail comes over another one', async () => {
  const ids = await boot({ connTimings: QUICK });
  await open(ids[0]!);
  goSilent();
  const t0 = Date.now();
  expect((await open(ids[1]!)).text).toContain('Hello');
  expect(Date.now() - t0).toBeLessThan(4000);
});

it('a download that an open replaced does nothing, and closes no good connection', async () => {
  const ids = await boot({ settings: { maxWorkConnectionsPerAccount: 1 } });
  const session = h.engine.sessions.get(h.engine.sessions.statuses()[0]!.accountId);
  await session.run('user', (c) => c.noop());
  const logins = imap.loginCount();
  const busy = session.run('background', () => quiet(300));
  const download = h.engine.ctx.prefetchMessage!(ids[0]!); // waits for its turn
  const opening = open(ids[0]!); // goes first
  await busy;
  expect((await opening).text).toContain('Hello');
  expect(await download).toEqual({ kind: 'skip' });
  await session.run('user', (c) => c.noop());
  expect(imap.loginCount()).toBe(logins);
});

it('an open keeps a connection for the next one; automatic work does not', async () => {
  const ids = await boot({ connTimings: { workIdleCloseMs: 200, workKeepMs: 1500 } });
  const session = h.engine.sessions.get(h.engine.sessions.statuses()[0]!.accountId);
  await session.run('user', (c) => c.noop()); // as an upload of a draft
  await quiet(800);
  expect(imap.connectionCount()).toBe(1);
  await open(ids[0]!);
  await quiet(800);
  expect(imap.connectionCount()).toBe(2);
});

it('both work connections died: still never more than the limit allows', async () => {
  const ids = await boot({ connTimings: QUICK });
  const session = h.engine.sessions.get(h.engine.sessions.statuses()[0]!.accountId);
  await Promise.all([1, 2].map(() => session.run('user', (c) => c.noop().then(() => quiet(200)))));
  expect(imap.connectionCount()).toBe(3); // the main one and two for work
  goSilent();
  let most = 0;
  const watch = setInterval(() => (most = Math.max(most, imap.connectionCount())), 2);
  const t0 = Date.now();
  expect((await open(ids[1]!)).text).toContain('Hello');
  clearInterval(watch);
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(most).toBe(3);
});

it('the background download of the same mail died: the open does not wait for it', async () => {
  const ids = await boot({ connTimings: QUICK });
  const held = imap.holdCommands(['UID FETCH']);
  const download = h.engine.ctx.prefetchMessage!(ids[0]!);
  await waitFor('downloading', () => held.held() === 1);
  goSilent();
  held.release();
  const t0 = Date.now();
  expect((await open(ids[0]!)).text).toContain('Hello');
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(await download).toMatchObject({ kind: 'ok' });
});

it('a server that is only slow: never more connections than allowed, one login at most, and the first answer counts', async () => {
  for (const refuse of [false, true]) {
    const ids = await boot({ connTimings: QUICK });
    await open(ids[0]!);
    if (refuse) imap.onLogin(() => ({ code: 'ALERT', text: 'Too many simultaneous connections. (Failure)' }));
    const logins = imap.loginCount();
    const held = imap.holdCommands(['UID FETCH']);
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, imap.connectionCount())), 5);
    const opening = open(ids[1]!);
    await waitFor('held', () => held.held() >= 1);
    await quiet(1500); // five times the limit
    held.release();
    expect((await opening).text).toContain('Hello');
    clearInterval(watch);
    expect(imap.loginCount() - logins).toBeLessThanOrEqual(1);
    expect(most).toBeLessThanOrEqual(3); // the main one and two for work
    expect(h.engine.sessions.statuses()[0]).toMatchObject({ state: 'online' });
    if (!refuse) {
      await h.cleanup();
      proxy?.close();
      await imap.close();
    }
  }
});

it('a slow line, and the server takes no more logins: the connection that works is used', async () => {
  const ids = await boot({ connTimings: { workRest: { afterMs: 0, checkMs: 150, graceMs: 3000 } } });
  await open(ids[0]!);
  // Every NOOP is answered after 600 ms.
  const noop = imap.raw.getCommandHandler('NOOP');
  imap.raw.setCommandHandler('NOOP', (c, p, d, cb) => void setTimeout(() => noop && noop(c, p, d, cb), 600));
  let refused = 0;
  imap.onLogin(() => (refused++, { code: 'ALERT', text: 'Too many simultaneous connections. (Failure)' }));
  expect((await open(ids[1]!)).text).toContain('Hello');
  // New logins are held back now: the next ones use the old connection as well, without another try.
  const session = h.engine.sessions.get(h.engine.sessions.statuses()[0]!.accountId);
  const inbox = h.engine.ctx.folders.rowByRole(session.id, 'inbox')!.id;
  for (let i = 0; i < 2; i++) await session.syncFolderById(inbox); // (throws when it fails)
  expect(refused).toBe(1);
  expect(h.engine.sessions.statuses()[0]).toMatchObject({ state: 'online', error: null });
});

it('a slow open is logged with the time per step, without private data; a quick one is not', async () => {
  const ids = await boot();
  await open(ids[0]!);
  expect(slow()).toEqual([]);
  h.engine.ctx.slowOpenMs = 100;
  const held = imap.holdCommands(['UID FETCH']);
  const opening = open(ids[1]!);
  await waitFor('held', () => held.held() === 1);
  await quiet(200);
  held.release();
  await opening;
  expect(slow()).toHaveLength(1);
  const { data } = slow()[0]!;
  expect(Object.keys(data).sort()).toEqual(
    ['accountId', 'beforeMs', 'bytes', 'connectMs', 'fetchMs', 'folder', 'newConnection', 'openFolderMs', 'parseMs', 'queueMs', 'saveMs', 'totalMs'],
  );
  expect(data).toMatchObject({ folder: 'inbox', newConnection: false });
  expect(data.fetchMs).toBeGreaterThan(150);
  expect(JSON.stringify(data)).not.toMatch(/secret|example\.com|@/i);
  await open(ids[1]!); // on this PC now
  expect(slow()).toHaveLength(1);
});

it('an open that fails late is logged too', async () => {
  const ids = await boot();
  h.engine.ctx.slowOpenMs = 100;
  const held = imap.holdCommands(['UID FETCH']);
  const opening = open(ids[0]!).catch(() => 'failed');
  await waitFor('held', () => held.held() === 1);
  await quiet(200);
  imap.dropConnections();
  expect(await opening).toBe('failed');
  expect(slow()[0]!.data.failed).toBeTruthy();
  held.release();
});

describe('a job of the user, and a connection that dies or hangs meanwhile', () => {
  const FAST = { ...QUICK, workRest: { afterMs: 10_000, checkMs: 300, graceMs: 600 }, aliveTimeoutMs: 500, backgroundLongMs: 200, lostRetryMs: 50, workSilenceMs: 20_000 };
  const session = () => h.engine.sessions.get(h.engine.sessions.statuses()[0]!.accountId);
  const inbox = () => h.engine.ctx.folders.rowByRole(session().id, 'inbox')!.id;
  const searches = () => {
    let n = 0;
    imap.raw.commandChecks.push((_c, p) => void (/SEARCH/i.test(p.command ?? '') && n++));
    return () => n;
  };
  const JOBS: Record<string, { run: () => Promise<unknown>; ok: (r: unknown) => void }> = {
    'a search on the server': {
      run: () => h.engine.handle('search.server', { query: 'Secret' }),
      ok: (r) => expect((r as { items: unknown[] }).items).toHaveLength(2),
    },
    'load more': {
      run: () => {
        h.engine.ctx.folders.saveSyncState(inbox(), { oldestSyncedUid: 2, historyComplete: false });
        return session().loadOlderFor(inbox());
      },
      ok: (r) => expect(r).toMatchObject({ reachedStart: true }),
    },
    'a click on a folder': { run: () => session().syncFolderById(inbox()), ok: () => undefined },
  };
  for (const [name, job] of Object.entries(JOBS)) {
    it(`${name}: the line dies in the middle`, async () => {
      await boot({ connTimings: FAST });
      const held = imap.holdCommands(['UID SEARCH', 'SELECT', 'EXAMINE']);
      const t0 = Date.now();
      const running = job.run();
      await waitFor('asked', () => held.held() >= 1);
      goSilent();
      held.release();
      job.ok(await running);
      expect(Date.now() - t0).toBeLessThan(6000);
    });

    it(`${name}: the server closes the connection in the middle`, async () => {
      await boot({ connTimings: FAST });
      const asked: string[] = [];
      imap.raw.commandChecks.push((c, p) => {
        const command = (p.command ?? '').toUpperCase();
        if (!['UID SEARCH', 'SELECT', 'EXAMINE'].includes(command)) return;
        if (asked.push(command) === 1) c.socket?.destroy();
      });
      job.ok(await job.run());
      expect(asked.length).toBeGreaterThan(1); // cut once, then done again
    });
  }

  /** Holds only the first of these commands: that connection is dead, and the others work. */
  const holdFirst = (commands: string[]) => {
    let n = 0;
    return imap.holdCommands(commands, () => n++ === 0);
  };
  for (const [name, job] of Object.entries(JOBS)) {
    it(`${name}: only its own connection is dead: done again over another one`, async () => {
      await boot({ connTimings: { ...FAST, readSilenceMs: 1500 } });
      const held = holdFirst(['UID SEARCH', 'SELECT', 'EXAMINE']);
      const t0 = Date.now();
      job.ok(await job.run());
      expect(Date.now() - t0).toBeGreaterThan(1400);
      expect(Date.now() - t0).toBeLessThan(4000);
      expect(imap.connectionCount()).toBeLessThanOrEqual(3);
      held.release();
    });
  }

  it('a read that was done again may take long', async () => {
    await boot({ connTimings: { ...FAST, readSilenceMs: 1500 } });
    const held = imap.holdCommands(['STATUS']);
    let runs = 0;
    const running = session().read((c) => (runs++, c.status('INBOX', { messages: true })));
    await waitFor('done again', () => runs === 2);
    await quiet(3000); // twice the limit
    held.release();
    expect(await running).toMatchObject({ messages: 2 });
    expect(runs).toBe(2);
  });

  it('an upload without an answer is not cut and not done again', async () => {
    await boot({ connTimings: { ...FAST, readSilenceMs: 800 } });
    const held = imap.holdCommands(['APPEND']);
    let runs = 0;
    const job = session().run('user', async (c) => {
      runs++;
      return c.append('INBOX', 'Subject: x\r\n\r\nx');
    });
    await waitFor('held', () => held.held() === 1);
    await quiet(2500);
    held.release();
    expect(await job).toBeTruthy();
    expect(runs).toBe(1);
  });

  it('a search that only takes long on a live server: asked once, no login, not cut', async () => {
    await boot({ connTimings: FAST });
    await session().run('user', (c) => c.noop());
    const logins = imap.loginCount();
    const n = searches();
    await JOBS['a search on the server']!.run();
    const normal = n();
    const held = imap.holdCommands(['UID SEARCH']);
    const running = JOBS['a search on the server']!.run();
    await waitFor('held', () => held.held() === 1);
    await quiet(3000); // ten times the limit
    held.release();
    JOBS['a search on the server']!.ok(await running);
    expect([n(), imap.loginCount() - logins]).toEqual([2 * normal, 0]);
  });

  it('a write is never repeated', async () => {
    await boot({ connTimings: FAST });
    let runs = 0;
    const job = session().run('user', async (c) => {
      runs++;
      await c.noop();
      goSilent();
      await c.append('INBOX', 'Subject: x\r\n\r\nx');
    });
    await expect(job).rejects.toBeTruthy();
    expect(runs).toBe(1);
  });

  for (const lane of ['background', 'sync'] as const) it(`a click does not wait for ${lane} jobs that hang, also when both connections have one`, async () => {
    const ids = await boot({ connTimings: { ...FAST, readSilenceMs: 500 } });
    const held = imap.holdCommands(['STATUS']); // (the main connection still answers)
    const jobs = [1, 2].map(() => session().run(lane, (c) => c.status('INBOX', { messages: true })).catch(() => undefined));
    await waitFor('both hang', () => held.held() === 2);
    await quiet(600);
    const t0 = Date.now();
    expect((await open(ids[0]!)).text).toContain('Hello');
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(imap.connectionCount()).toBeLessThanOrEqual(3);
    held.release();
    await Promise.all(jobs);
  });

  it('background jobs that still get data are not ended for a click', async () => {
    const ids = await boot({ connTimings: FAST });
    const steps = [0, 0];
    const jobs = steps.map((_, j) =>
      session().run('background', async (c) => {
        for (let i = 0; i < 15; i++) {
          await c.noop();
          if (!c.usable) return;
          steps[j]!++;
          await quiet(100);
        }
      }),
    );
    await waitFor('both run longer than the limit', () => Math.min(...steps) >= 6);
    const click = open(ids[0]!);
    await Promise.all(jobs);
    expect(steps).toEqual([15, 15]);
    expect((await click).text).toContain('Hello');
  });

  it('a click does not wait when jobs of other accounts use every place they can get', async () => {
    const ids = await boot({ connTimings: FAST });
    const all = (h.engine.sessions as unknown as { shared: { semaphore: Semaphore } }).shared.semaphore;
    const others: (() => void)[] = [];
    for (let i = 0; i < 20; i++) void all.acquire().then((r) => others.push(r));
    await quiet(20);
    expect(others.length).toBeGreaterThan(5);
    const jobs = [1, 2].map(() => session().run('sync', (c) => c.noop()));
    const t0 = Date.now();
    expect((await open(ids[0]!)).text).toContain('Hello');
    expect(Date.now() - t0).toBeLessThan(1500);
    while (others.length > 0) {
      others.shift()!();
      await quiet(1);
    }
    await Promise.all(jobs);
  });

  it('a click behind two syncs on a dead line works after the reconnect', async () => {
    const ids = await boot({ connTimings: FAST });
    const held = imap.holdCommands(['NOOP']);
    const over = { n: 0 };
    const jobs = [1, 2].map(() => session().run('sync', (c) => c.noop()).catch(() => undefined).finally(() => over.n++));
    await waitFor('both hang', () => held.held() === 2);
    goSilent();
    held.release();
    const t0 = Date.now();
    expect((await open(ids[0]!)).text).toContain('Hello');
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(over.n).toBe(2); // (`noop` gives no error when its connection is closed)
    await Promise.all(jobs);
  });
});
