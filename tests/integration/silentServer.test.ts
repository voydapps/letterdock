// A command without an answer is given up when no byte moves for a while; a slow transfer never is.
import { afterEach, describe, expect, it } from 'vitest';
import type { Account } from '../../src/shared/ipc';
import type { ConnTimings } from '../../src/engine/imap/connTimings';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { startSlowProxy, type SlowProxy } from '../fakes/slowProxy';

const SILENCE = 700;
let server: FakeImapServer;
let proxy: SlowProxy;
let h: Harness;
let acc: Account;

async function boot(text: string, timings: Partial<ConnTimings> = {}) {
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text }) }] });
  proxy = await startSlowProxy(server.port);
  h = await createHarness(server, {
    connTimings: { workSilenceMs: SILENCE, watchdogTimeoutMs: 300, lostRetryMs: 50, recheckMs: [50, 100], ...timings },
  });
  acc = await h.addAccount({ imap: { host: server.host, port: proxy.port, security: 'ssl' } });
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('quiet', () => h.engine.sessions.statuses()[0]?.state === 'online' && pool().active === 0);
}
afterEach(async () => {
  await h.cleanup();
  await proxy.close();
  await server.close();
});

const pool = () => (h.engine.sessions.get(acc.id) as unknown as { pool: { active: number } }).pool;
const session = () => h.engine.sessions.get(acc.id);

describe('a silent server', () => {
  it('a command without any answer ends, the account reconnects, and the mail comes', async () => {
    await boot('short');
    proxy.rate = 0; // the network is gone, but every connection looks open
    server.deliver('INBOX', { raw: rawMessage({ subject: 'Two' }) });
    const t0 = Date.now();
    await expect(session().run('user', (c) => c.list())).rejects.toMatchObject({ appError: { retryable: true } });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(SILENCE - 50);
    expect(took).toBeLessThan(SILENCE * 4);
    // The main connection was asked right away and is just as dead.
    await waitFor('noticed', () => !['online', 'syncing'].includes(h.engine.sessions.statuses()[0]!.state), 5_000);
    proxy.rate = Infinity;
    session().retryNow('user');
    await waitFor('fetched', () => h.inboxMessages(acc.id).length === 2);
  });

  it('a change made in the silence is kept and sent after the reconnect', async () => {
    await boot('short');
    const msg = h.inboxMessages(acc.id)[0]!;
    proxy.rate = 0;
    await h.engine.handle('messages.apply', { messageIds: [msg.id], action: { type: 'markRead', read: true } });
    await waitFor('given up', () => !['online', 'syncing'].includes(h.engine.sessions.statuses()[0]!.state), 8_000);
    expect(h.engine.actions.count(acc.id)).toBe(1);
    expect(h.eventsOfType('action:failed')).toEqual([]);
    proxy.rate = Infinity;
    await h.engine.handle('sync.all', undefined);
    await waitFor('sent', () => h.engine.actions.count(acc.id) === 0);
    expect(server.mailbox('INBOX').messages[0]!.flags).toContain('\\Seen');
  });

  it('a slow download that goes on is never cut, however long it takes', async () => {
    const text = 'A line of a big message that takes its time.\r\n'.repeat(12_000); // 550 KB
    await boot(text);
    const before = proxy.connections;
    proxy.rate = 3_500; // about 170 KB per second
    const t0 = Date.now();
    const d = (await h.engine.handle('messages.get', { messageId: h.inboxMessages(acc.id)[0]!.id })) as { text: string | null };
    expect(Date.now() - t0).toBeGreaterThan(SILENCE * 3);
    expect(d.text!.length).toBeGreaterThan(500_000);
    expect(proxy.connections - before).toBeLessThanOrEqual(1);
  });

  it('a slow upload that goes on is not cut either', async () => {
    await boot('short');
    // Windows buffers all of it at once: nothing seems to move until the server answers.
    const raw = Buffer.from(rawMessage({ subject: 'Upload', text: 'A line that goes up slowly.\r\n'.repeat(300_000) }));
    proxy.rate = 60_000; // about 3 MB per second
    const before = proxy.connections;
    const t0 = Date.now();
    await session().run('user', (c) => c.append('Projects', raw));
    expect(Date.now() - t0).toBeGreaterThan(SILENCE * 2);
    expect(proxy.connections - before).toBeLessThanOrEqual(1);
    expect(server.mailbox('Projects').messages).toHaveLength(1);
  });

  it('an upload into the silence ends as well', async () => {
    await boot('short');
    proxy.rate = 0;
    const t0 = Date.now();
    await expect(session().run('user', (c) => c.append('Projects', Buffer.alloc(20_000, 'x')))).rejects.toMatchObject({
      appError: { retryable: true },
    });
    expect(Date.now() - t0).toBeLessThan(SILENCE * 6);
  });
});
