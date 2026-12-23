// Opening a message: a dead connection does not keep the user waiting, and a slow open explains itself in the log.
import net from 'node:net';
import { afterEach, expect, it } from 'vitest';
import type { MessageBody } from '../../src/shared/ipc';
import type { Logger } from '../../src/engine/logger';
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
