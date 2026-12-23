// Connection logic: refused logins, reconnect triggers, polling, stop / start races (real IMAP over a
// socket, with a clock that only moves when the test says so).
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { Account, AccountStatus } from '../../src/shared/ipc';
import type { AccountSession } from '../../src/engine/imap/accountSession';
import type { ConnTimings } from '../../src/engine/imap/connTimings';
import { createHarness, waitFor, waitForInboxCursors, type Harness, type HarnessOptions } from '../fakes/engineHarness';
import { FakeClock } from '../fakes/fakeClock';
import { rawMessage, startFakeImap, TEST_TOKEN, type FakeImapServer } from '../fakes/fakeImapServer';

const SEC = 1000;
const MIN = 60 * SEC;
/** What Gmail really answered to a good password, twice within 2 seconds (2026-11-20). */
const GMAIL_NO = { code: 'AUTHENTICATIONFAILED', text: 'Invalid credentials (Failure)' };
const TOO_MANY = { code: 'ALERT', text: 'Too many simultaneous connections. (Failure)' };

interface LogLine {
  level: number;
  msg: string;
  accountId?: string;
  [k: string]: unknown;
}

let server: FakeImapServer;
let clock: FakeClock;
let h: Harness;
let lines: LogLine[];

async function boot(o: { timings?: Partial<ConnTimings> } & HarnessOptions = {}) {
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'First' }) }] });
  clock = new FakeClock();
  lines = [];
  const { timings, ...rest } = o;
  h = await createHarness(server, {
    now: clock.now,
    log: pino({ level: 'debug' }, { write: (l: string) => void lines.push(JSON.parse(l) as LogLine) }),
    ...rest,
    // rand 0.5: the "busy" waits are exactly the listed ones. No watchdog: when the clock jumps by minutes,
    // its question and the end of the time for the answer would fall into the same moment.
    connTimings: { watchdogMs: 1e12, timers: clock.timers, rand: () => 0.5, authConfirmMs: 5 * SEC, ...timings },
  });
}
afterEach(async () => {
  await h.cleanup();
  await server.close();
});

const status = (id: string): AccountStatus => h.engine.sessions.statuses().find((s) => s.accountId === id)!;
const isUp = (id: string) => ['online', 'syncing'].includes(status(id).state);
/** The parts of a session that the tests look into. */
const inside = (id: string) =>
  h.engine.sessions.get(id) as unknown as Omit<AccountSession, 'pool'> & {
    idleClient: { usable: boolean } | null;
    pool: { dropIdle(): void; active: number } | null;
    attemptRunning: number;
    activeSyncs: number;
    needBootstrap: boolean;
  };
const settled = (id: string) =>
  waitFor('account settled', async () => {
    const s = inside(id);
    const quiet = () => isUp(id) && s.activeSyncs === 0 && !s.needBootstrap && s.pool!.active === 0;
    if (!quiet()) return false;
    await settle(20); // the background passes start right after the first sync
    return quiet();
  });
/** The attempt that runs now is over. */
const answered = (id: string, logins: number) =>
  waitFor(`login ${logins} answered`, () => server.loginCount() === logins && inside(id).attemptRunning === 0);
const statesSince = (id: string, from: number) =>
  h.eventsOfType('account:status').slice(from).filter((e) => e.status.accountId === id).map((e) => e.status.state);
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const logged = (msg: string | RegExp, level = 30) =>
  lines.filter((l) => l.level >= level && (typeof msg === 'string' ? l.msg === msg : msg.test(l.msg)));

async function upAndIdle(over = {}): Promise<Account> {
  const acc = await h.addAccount(over);
  await settled(acc.id);
  await waitForInboxCursors(h, [acc.id]);
  return acc;
}

/** The account was online, lost its connection and got two refusals in a row. */
async function parked(): Promise<{ acc: Account; logins: number }> {
  const acc = await upAndIdle();
  server.onLogin(() => GMAIL_NO);
  const before = server.loginCount();
  server.dropConnections();
  await waitFor('lost', () => status(acc.id).state === 'retrying');
  clock.advance(1 * SEC);
  await answered(acc.id, before + 1);
  expect(status(acc.id).state).toBe('retrying'); // one refusal does not bother the user
  clock.advance(5 * SEC);
  await answered(acc.id, before + 2);
  expect(status(acc.id)).toMatchObject({ state: 'auth_failed', error: { code: 'AUTH_FAILED' } });
  return { acc, logins: before + 2 };
}

describe('a refused password', () => {
  it('asks the user, keeps trying slowly and silently, and recovers by itself hours later', async () => {
    await boot();
    const { acc, logins } = await parked();
    expect(h.eventsOfType('account:authRequired')).toHaveLength(1);
    const from = h.eventsOfType('account:status').length;

    clock.advance(14 * MIN);
    await settle();
    expect(server.loginCount()).toBe(logins);
    clock.advance(1 * MIN); // 15 minutes
    await answered(acc.id, logins + 1);
    clock.advance(59 * MIN);
    await settle();
    expect(server.loginCount()).toBe(logins + 1);
    clock.advance(1 * MIN); // an hour later
    await answered(acc.id, logins + 2);
    for (let i = 3; i <= 5; i++) {
      clock.advance(60 * MIN);
      await answered(acc.id, logins + i);
    }
    // The message stayed the whole time and the notification came only once.
    expect(statesSince(acc.id, from).filter((s) => s !== 'auth_failed')).toEqual([]);
    expect(h.eventsOfType('account:authRequired')).toHaveLength(1);

    server.onLogin(() => null); // the same password works again
    clock.advance(60 * MIN);
    await waitFor('online', () => isUp(acc.id));
    expect(status(acc.id).error).toBeNull();
    expect(status(acc.id).nextRetryAt).toBeNull();
    expect(logged('signed in again')).toHaveLength(1);
    // The next refusal starts from the beginning: one retry first.
    await settled(acc.id);
  });

  it('a network problem during a slow retry keeps the message and tries again soon', async () => {
    await boot();
    const { acc, logins } = await parked();
    server.dropOnCommands(['CAPABILITY']);
    clock.advance(15 * MIN);
    await waitFor('failed', () => lines.some((l) => l.msg === 'connection failure' && l['code'] === 'HOST_UNREACHABLE' && !l['login'] && inside(acc.id).attemptRunning === 0));
    expect(status(acc.id).state).toBe('auth_failed');
    expect(server.loginCount()).toBe(logins);
    server.allowCommands();
    server.onLogin(() => null);
    clock.advance(10 * SEC);
    await waitFor('online', () => isUp(acc.id), 5000);
  });

  it('pressing Sync now again and again cannot cause a series of logins', async () => {
    await boot();
    const { acc, logins } = await parked();
    for (let i = 0; i < 40; i++) {
      await h.engine.handle('sync.account', { accountId: acc.id });
      await h.engine.handle('sync.all', undefined);
      clock.advance(20 * SEC);
      await settle(25);
      await waitFor('idle', () => inside(acc.id).attemptRunning === 0);
    }
    // 13 minutes of pressing: 3 refused logins. The 4th place at this server is for other accounts.
    expect(server.loginCount() - (logins - 2)).toBe(3);
    expect(status(acc.id).state).toBe('auth_failed');
  });

  it.each([
    ['Sync now', 1 * MIN, () => h.engine.handle('sync.all', undefined)],
    ['resume', 6 * MIN, () => h.engine.handle('scheduled.recheck', { reason: 'resume' })],
    ['unlock', 6 * MIN, () => h.engine.handle('scheduled.recheck', { reason: 'unlock' })],
    ['a repeated online event', 6 * MIN, () => h.engine.handle('system.networkChanged', { online: true })],
  ])('%s tries at once and clears the message when the login works', async (_n, wait, press) => {
    await boot();
    const { acc } = await parked();
    server.onLogin(() => null);
    clock.advance(wait);
    await settle(50);
    expect(status(acc.id).state).toBe('auth_failed');
    await press();
    await waitFor('online', () => isUp(acc.id));
    expect(status(acc.id).error).toBeNull();
  });

  it('a network that comes and goes does not hammer the server with the refused password', async () => {
    await boot();
    const { acc, logins } = await parked();
    for (let i = 0; i < 5; i++) {
      await h.engine.sessions.setOnline(false);
      expect(status(acc.id).state).toBe('offline');
      await h.engine.sessions.setOnline(true);
      expect(status(acc.id).state).toBe('auth_failed');
      await settle(30);
    }
    expect(server.loginCount()).toBe(logins);
    expect(h.eventsOfType('account:authRequired')).toHaveLength(1);
    // New credentials end all waiting at once.
    server.onLogin(() => null);
    await h.engine.handle('accounts.updateCredentials', { accountId: acc.id, password: 'testpass' });
    await waitFor('online', () => isUp(acc.id));
  });
});

describe('a login refused for a passing reason', () => {
  it.each([
    ['too many connections', TOO_MANY],
    ['lookup failed', { text: 'Lookup failed 5b1f17b1804b1-4a182b3daa6mb674013855' }],
    ['unavailable', { code: 'UNAVAILABLE', text: 'Temporary authentication failure.' }],
  ])('%s: waits longer and longer, never asks for a password', async (_n, answer) => {
    await boot();
    const acc = await upAndIdle();
    server.onLogin(() => answer);
    const before = server.loginCount();
    server.dropConnections();
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    clock.advance(1 * SEC);
    await answered(acc.id, before + 1);
    let n = 1;
    for (const wait of [30 * SEC, 1 * MIN, 2 * MIN, 5 * MIN]) {
      expect(status(acc.id)).toMatchObject({ state: 'retrying', error: { retryable: true } });
      expect(status(acc.id).nextRetryAt! - clock.now()).toBe(wait);
      clock.advance(wait - 1);
      await settle(30);
      expect(server.loginCount()).toBe(before + n);
      clock.advance(1);
      await answered(acc.id, before + ++n);
    }
    expect(h.eventsOfType('account:authRequired')).toEqual([]);
    server.onLogin(() => null);
    clock.advance(10 * MIN);
    await waitFor('online', () => isUp(acc.id));
  });

  it('OAuth: a throttled login does not use up the token refresh or ask for a new sign-in', async () => {
    await boot();
    h.oauthSessions.set('s1', { email: 'me@example.com', accessToken: TEST_TOKEN, expiresAt: Date.now() + 3_600_000 });
    const acc = await upAndIdle({ authType: 'oauth2', oauthSessionId: 's1', password: undefined, username: 'me@example.com' });
    const forced: boolean[] = [];
    const get = h.engine.ctx.secrets.getCredential;
    h.engine.ctx.secrets.getCredential = (id, force) => {
      forced.push(force === true);
      return get(id, force);
    };
    server.onLogin(() => ({ code: 'UNAVAILABLE', text: 'Server busy' }));
    let logins = server.loginCount();
    server.dropConnections();
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    clock.advance(1 * SEC);
    await answered(acc.id, ++logins);
    clock.advance(30 * SEC);
    await answered(acc.id, ++logins);
    clock.advance(1 * MIN);
    await answered(acc.id, ++logins);
    expect(status(acc.id).state).toBe('retrying');
    expect(forced).toEqual([false, false, false]);
    // A real refusal: a fresh token first, then the sign-in message; the slow retry clears it.
    server.onLogin(() => ({ code: 'AUTHENTICATIONFAILED', text: 'AUTHENTICATE failed.' }));
    clock.advance(2 * MIN);
    await answered(acc.id, ++logins);
    expect(status(acc.id).state).toBe('retrying');
    clock.advance(5 * SEC);
    await answered(acc.id, logins + 1);
    expect(status(acc.id)).toMatchObject({ state: 'needs_reauth', error: { code: 'OAUTH_REAUTH_REQUIRED' } });
    expect(h.eventsOfType('account:authRequired')).toMatchObject([{ reason: 'oauth' }]);
    expect(forced).toEqual([false, false, false, false, true]);
    server.onLogin(() => null);
    clock.advance(15 * MIN);
    await waitFor('online', () => isUp(acc.id));
    expect(forced.at(5)).toBe(true);
  });
});

describe('reconnecting', () => {
  /** Several failed tries, so the next one is minutes away. */
  async function deepInBackoff(): Promise<Account> {
    const acc = await upAndIdle();
    server.dropOnCommands(['CAPABILITY']);
    server.dropConnections();
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    clock.advance(1 * SEC);
    for (let i = 0; i < 8; i++) {
      await waitFor('failed', () => inside(acc.id).attemptRunning === 0 && status(acc.id).nextRetryAt! > clock.now());
      clock.advance(status(acc.id).nextRetryAt! - clock.now());
    }
    await waitFor('failed', () => inside(acc.id).attemptRunning === 0 && status(acc.id).nextRetryAt! > clock.now());
    expect(status(acc.id).nextRetryAt! - clock.now()).toBeGreaterThan(2 * MIN);
    server.allowCommands();
    return acc;
  }

  it.each([
    ['resume', () => h.engine.handle('scheduled.recheck', { reason: 'resume' })],
    ['unlock', () => h.engine.handle('scheduled.recheck', { reason: 'unlock' })],
    ['online without an offline before it', () => h.engine.handle('system.networkChanged', { online: true })],
    ['Sync now (all)', () => h.engine.handle('sync.all', undefined)],
  ])('%s connects at once', async (_n, trigger) => {
    await boot();
    const acc = await deepInBackoff();
    await trigger();
    await waitFor('online', () => isUp(acc.id));
  });

  it('Retry in the banner connects at once, and a long outage is only a few log lines', async () => {
    await boot();
    const acc = await deepInBackoff();
    await h.engine.handle('sync.account', { accountId: acc.id });
    await waitFor('online', () => isUp(acc.id));
    expect(logged('connection failure')).toHaveLength(1);
    const back = logged(/^online again after \d+ s$/);
    expect(back).toHaveLength(1);
    expect(back[0]!['afterSeconds']).toBeGreaterThan(200);
  });

  it('after sleep an IDLE connection that does not answer is replaced within seconds', async () => {
    await boot();
    const acc = await upAndIdle();
    const old = inside(acc.id).idleClient;
    const hold = server.holdCommands(['NOOP']);
    await h.engine.handle('scheduled.recheck', { reason: 'resume' });
    await waitFor('asked', () => hold.held() > 0);
    expect(isUp(acc.id)).toBe(true);
    clock.advance(10 * SEC);
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    hold.release();
    clock.advance(1 * SEC);
    await waitFor('online', () => isUp(acc.id));
    expect(inside(acc.id).idleClient).not.toBe(old);
    expect(old!.usable).toBe(false);
  });

  it('the watchdog replaces an IDLE connection that does not answer within seconds', async () => {
    await boot({ timings: { watchdogMs: 10 * MIN } });
    const acc = await upAndIdle();
    const old = inside(acc.id).idleClient;
    const hold = server.holdCommands(['NOOP']);
    clock.advance(10 * MIN);
    await waitFor('asked', () => hold.held() > 0);
    clock.advance(39 * SEC); // a slow server is not a dead one
    expect(isUp(acc.id)).toBe(true);
    clock.advance(1 * SEC);
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    hold.release();
    clock.advance(1 * SEC);
    await settled(acc.id);
    expect(inside(acc.id).idleClient).not.toBe(old);
  });

  it('starts offline when there is no network, connects on the first online event', async () => {
    await boot({ online: false, dbFile: undefined });
    // The account test of accounts.add works on its own connection.
    const acc = await h.addAccount();
    h.engine.sessions.startAll();
    expect(status(acc.id).state).toBe('offline');
    await h.engine.handle('system.networkChanged', { online: true });
    await waitFor('online', () => isUp(acc.id));
  });

  it('Retry works although Windows says there is no network; a failure goes back to offline', async () => {
    await boot({ online: false });
    const acc = await h.addAccount();
    server.dropOnCommands(['CAPABILITY']);
    await h.engine.handle('sync.account', { accountId: acc.id });
    expect(status(acc.id).state).toBe('connecting');
    await waitFor('offline', () => status(acc.id).state === 'offline');
    server.allowCommands();
    await h.engine.handle('sync.all', undefined);
    await waitFor('online', () => isUp(acc.id));
  });

  it('several accounts connect one after the other', async () => {
    await boot();
    const accs = [await upAndIdle(), await upAndIdle({ email: 'b@example.com' }), await upAndIdle({ email: 'c@example.com' })];
    await h.engine.sessions.setOnline(false);
    await h.engine.sessions.setOnline(true);
    expect(accs.map((a) => status(a.id).state)).toEqual(['connecting', 'offline', 'offline']);
    clock.advance(350); // 200 ms apart + jitter
    expect(accs.map((a) => status(a.id).state).slice(1)).toEqual(['connecting', 'offline']);
    clock.advance(200);
    await waitFor('all online', () => accs.every((a) => isUp(a.id)));
  });

  it('a server that drops us right after every login does not get a login every second', async () => {
    await boot();
    const acc = await upAndIdle();
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      server.dropConnections();
      await waitFor('lost', () => status(acc.id).state === 'retrying');
      waits.push(status(acc.id).nextRetryAt! - clock.now());
      clock.advance(waits.at(-1)!);
      await settled(acc.id);
    }
    expect(waits[0]).toBe(1 * SEC);
    expect(waits[4]).toBeGreaterThan(20 * SEC);
  });
});

describe('polling while IDLE is healthy', () => {
  it('checks the Inbox every 10 minutes, not every 2', async () => {
    await boot();
    const acc = await upAndIdle();
    const first = status(acc.id).lastSyncAt!;
    const logins = server.loginCount();
    inside(acc.id).pool!.dropIdle();
    for (let i = 0; i < 19; i++) {
      clock.advance(30 * SEC);
      await settle(10);
    }
    expect(status(acc.id).lastSyncAt).toBe(first);
    expect(server.loginCount()).toBe(logins);
    clock.advance(30 * SEC); // 10 minutes
    await waitFor('polled', () => status(acc.id).lastSyncAt! > first && inside(acc.id).activeSyncs === 0);
    expect(server.loginCount()).toBe(logins + 1); // Inbox and the other folders share one connection
  });

  it('a server without IDLE is asked every minute', async () => {
    await boot();
    await server.close();
    server = await startFakeImap({ plugins: ['AUTH-PLAIN', 'SASL-IR', 'SPECIAL-USE'], inbox: [{ raw: rawMessage({ subject: 'First' }) }] });
    const acc = await upAndIdle({ imap: { host: server.host, port: server.port, security: 'ssl' } });
    const first = status(acc.id).lastSyncAt!;
    clock.advance(1 * MIN);
    await waitFor('polled', () => status(acc.id).lastSyncAt! > first);
  });

  it('a refused poll keeps the IDLE connection, and the mail comes as soon as logins work', async () => {
    await boot();
    const acc = await upAndIdle();
    const idle = inside(acc.id).idleClient;
    inside(acc.id).pool!.dropIdle();
    server.onLogin(() => TOO_MANY);
    const logins = server.loginCount();
    server.deliver('INBOX', { raw: rawMessage({ subject: 'Second' }) });
    // IDLE tells us about the message; fetching it needs a work connection, which is refused.
    await waitFor('told', () => {
      clock.advance(100);
      return server.loginCount() > logins;
    });
    await waitFor('failed', () => inside(acc.id).activeSyncs === 0);
    expect(server.loginCount()).toBe(logins + 1);
    expect(status(acc.id)).toMatchObject({ state: 'online', error: null });
    // While the server wants no logins, nothing else tries one.
    await expect(h.engine.sessions.get(acc.id).syncFolderById(h.folderByRole(acc.id, 'inbox').id)).rejects.toMatchObject({
      appError: { retryable: true },
    });
    expect(server.loginCount()).toBe(logins + 1);

    server.onLogin(() => null);
    clock.advance(30 * SEC);
    await waitFor('fetched', () => {
      clock.advance(1); // the sync after the test login is a timer of 0 ms
      return h.inboxMessages(acc.id).length === 2;
    });
    expect(inside(acc.id).idleClient).toBe(idle);
    expect(idle!.usable).toBe(true);
    expect(h.eventsOfType('account:authRequired')).toEqual([]);
  });

  it('losing IDLE while the one test login runs opens a new IDLE connection', async () => {
    await boot();
    const acc = await upAndIdle();
    const idle = inside(acc.id).idleClient as unknown as { close(): void };
    inside(acc.id).pool!.dropIdle();
    server.onLogin(() => TOO_MANY);
    const logins = server.loginCount();
    clock.advance(10 * MIN);
    await waitFor('refused', () => server.loginCount() === logins + 1 && inside(acc.id).activeSyncs === 0);
    server.onLogin(() => null);
    const hold = server.holdCommands(['AUTHENTICATE PLAIN']);
    clock.advance(30 * SEC);
    await waitFor('test login', () => hold.held() === 1);
    idle.close();
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    clock.advance(1 * SEC); // the planned reconnect cannot start while the login runs
    hold.release();
    await settled(acc.id);
    expect(inside(acc.id).idleClient).not.toBe(idle);
    expect(inside(acc.id).idleClient?.usable).toBe(true);
  });

  it('a folder that fails in the first pass is tried again soon', async () => {
    await boot();
    const failed = { n: 0 };
    const acc = await upAndIdle();
    const session = inside(acc.id) as unknown as { syncFolderRow: (f: { path: string }, p: string) => Promise<void> };
    const real = session.syncFolderRow;
    session.syncFolderRow = function (f, p) {
      if (f.path === 'Projects' && failed.n++ === 0) {
        return Promise.reject(Object.assign(new Error('slow'), { code: 'ETIMEOUT' }));
      }
      return real.call(this, f, p);
    };
    await h.engine.sessions.setOnline(false);
    await h.engine.sessions.setOnline(true);
    await waitFor('failed', () => failed.n === 1 && inside(acc.id).activeSyncs === 0);
    await settle();
    expect(inside(acc.id).needBootstrap).toBe(true);
    clock.advance(30 * SEC);
    await settled(acc.id);
    expect(failed.n).toBe(2);
  });

  it('opening messages while the account asks for a sign-in causes no login', async () => {
    await boot();
    const { acc, logins } = await parked();
    clock.advance(10 * MIN);
    const session = h.engine.sessions.get(acc.id);
    for (let i = 0; i < 3; i++) {
      await expect(session.run('user', (c) => c.noop())).rejects.toMatchObject({ appError: { code: 'AUTH_FAILED' } });
    }
    expect(server.loginCount()).toBe(logins);
  });

  it('a poll whose password is refused twice asks the user but still keeps IDLE', async () => {
    await boot();
    const acc = await upAndIdle();
    const idle = inside(acc.id).idleClient;
    inside(acc.id).pool!.dropIdle();
    server.onLogin(() => GMAIL_NO);
    const logins = server.loginCount();
    clock.advance(10 * MIN);
    await waitFor('refused', () => server.loginCount() === logins + 1 && inside(acc.id).activeSyncs === 0);
    expect(status(acc.id).state).toBe('online');
    clock.advance(5 * SEC);
    await waitFor('asked', () => status(acc.id).state === 'auth_failed');
    expect(server.loginCount()).toBe(logins + 2);
    expect(inside(acc.id).idleClient).toBe(idle);
    expect(idle!.usable).toBe(true);
    server.onLogin(() => null);
    clock.advance(15 * MIN);
    await settled(acc.id);
    expect(inside(acc.id).idleClient).toBe(idle);
  });
});

describe('changes that wait for the server', () => {
  it('connect timeouts never take back what the user did, however often they happen', async () => {
    await boot();
    const acc = await upAndIdle();
    const msg = h.inboxMessages(acc.id)[0]!;
    inside(acc.id).pool!.dropIdle();
    const session = inside(acc.id) as unknown as { makeClient: () => Promise<unknown> };
    const real = session.makeClient;
    let tries = 0;
    session.makeClient = async () => {
      tries++;
      throw Object.assign(new Error('Failed to establish connection in required time'), { code: 'CONNECT_TIMEOUT' });
    };
    await h.engine.handle('messages.apply', { messageIds: [msg.id], action: { type: 'markRead', read: true } });
    await waitFor('many failed tries', async () => {
      await h.engine.actions.flush(acc.id);
      return tries >= 10;
    });
    expect(h.engine.actions.count(acc.id)).toBe(1);
    expect(h.engine.ctx.messages.row(msg.id)!.flag_seen).toBe(1);
    expect(h.eventsOfType('action:failed')).toEqual([]);
    session.makeClient = real;
    await h.engine.actions.flush(acc.id);
    await waitFor('sent', () => h.engine.actions.count(acc.id) === 0);
    expect(server.mailbox('INBOX').messages[0]!.flags).toContain('\\Seen');
  });
});

describe('stop and start in quick succession', () => {
  it('rapid offline / online flips leave every account running with one IDLE connection each', async () => {
    await boot();
    const accs = [await upAndIdle(), await upAndIdle({ email: 'b@example.com' }), await upAndIdle({ email: 'c@example.com' })];
    const net = (online: boolean) => h.engine.handle('system.networkChanged', { online });
    for (let round = 0; round < 4; round++) {
      const flips = [net(false), net(true), net(false), net(true), net(true)];
      clock.advance(round * 150); // some accounts are in the middle of connecting at the next flip
      await settle(round * 15);
      flips.push(net(false), net(true));
      await Promise.all(flips);
    }
    clock.advance(5 * SEC);
    await waitFor('all online', () => accs.every((a) => isUp(a.id)));
    for (const a of accs) await settled(a.id);
    await waitFor('no leaked connection', () => {
      for (const a of accs) inside(a.id).pool!.dropIdle(); // (a background pass may still give one back)
      return server.connectionCount() === 3;
    });
    expect(accs.every((a) => inside(a.id).idleClient?.usable)).toBe(true);
  });

  it('a stop while the login is running closes that connection', async () => {
    await boot();
    const acc = await upAndIdle();
    await h.engine.sessions.setOnline(false);
    await waitFor('closed', () => server.connectionCount() === 0);
    const hold = server.holdCommands(['AUTHENTICATE PLAIN']);
    await h.engine.sessions.setOnline(true);
    await waitFor('logging in', () => hold.held() === 1);
    await h.engine.sessions.setOnline(false);
    await waitFor('closed', () => server.connectionCount() === 0);
    expect(status(acc.id).state).toBe('offline');
    hold.release();
    await settle();
    expect(status(acc.id).state).toBe('offline');
  });

  it('a connection whose INBOX cannot be opened is closed', async () => {
    await boot();
    const acc = await upAndIdle();
    await h.engine.sessions.setOnline(false);
    await waitFor('closed', () => server.connectionCount() === 0);
    server.rejectCommands(['EXAMINE'], 'Server error, try again');
    await h.engine.sessions.setOnline(true);
    await waitFor('failed', () => status(acc.id).state === 'retrying');
    await waitFor('closed', () => server.connectionCount() === 0);
    server.allowCommands();
    clock.advance(5 * SEC);
    await waitFor('online', () => isUp(acc.id));
  });

  it('removing an account while an edit restarts it leaves nothing running', async () => {
    await boot();
    const acc = await upAndIdle();
    const edit = h.engine.sessions.restart(acc.id);
    const gone = h.engine.handle('accounts.remove', { accountId: acc.id });
    await Promise.all([edit, gone]);
    await settle();
    await waitFor('closed', () => server.connectionCount() === 0);
  });
});

/** A server that takes the connection but does not answer the login (or another command). */
const silent = (command = 'AUTHENTICATE PLAIN') => server.holdCommands([command]);
const LOCKED = { text: 'Too many failed login attempts, account locked' };

async function lostWithSilentServer(command?: string) {
  const acc = await upAndIdle();
  const hold = silent(command);
  server.dropConnections();
  await waitFor('lost', () => status(acc.id).state === 'retrying');
  clock.advance(1 * SEC);
  await waitFor('asked', () => hold.held() === 1);
  return { acc, hold };
}

describe('a server that does not answer', () => {
  it.each(['AUTHENTICATE PLAIN', 'EXAMINE'])('%s: the attempt ends after 40 seconds and a new one starts', async (command) => {
    await boot();
    const { acc, hold } = await lostWithSilentServer(command);
    clock.advance(39 * SEC);
    await settle(50);
    expect(inside(acc.id).attemptRunning).not.toBe(0);
    clock.advance(1 * SEC);
    await waitFor('given up', () => inside(acc.id).attemptRunning === 0);
    expect(status(acc.id)).toMatchObject({ state: 'retrying', error: { code: 'TIMEOUT' } });
    await waitFor('closed', () => server.connectionCount() === 0);
    hold.release();
    clock.advance(status(acc.id).nextRetryAt! - clock.now());
    await waitFor('online', () => isUp(acc.id));
  });

  it.each([
    ['resume', () => h.engine.handle('scheduled.recheck', { reason: 'resume' })],
    ['network', () => h.engine.handle('system.networkChanged', { online: true })],
    ['Retry', () => h.engine.handle('sync.all', undefined)],
  ])('%s gives up an attempt older than 15 seconds, not a young one', async (_n, trigger) => {
    await boot();
    const { acc, hold } = await lostWithSilentServer();
    const first = inside(acc.id).attemptRunning;
    clock.advance(10 * SEC);
    await trigger();
    expect(inside(acc.id).attemptRunning).toBe(first);
    clock.advance(6 * SEC);
    await trigger();
    expect(inside(acc.id).attemptRunning).not.toBe(first);
    await waitFor('second login', () => hold.held() === 2);
    await waitFor('first closed', () => server.connectionCount() === 1);
    hold.release();
    await settled(acc.id);
  });

  it('new mail does not wait for a dead work connection', async () => {
    await boot();
    const acc = await upAndIdle();
    const idle = inside(acc.id).idleClient;
    inside(acc.id).pool!.dropIdle();
    const hold = silent();
    server.deliver('INBOX', { raw: rawMessage({ subject: 'Second' }) });
    await waitFor('login', () => {
      if (hold.held() === 0) clock.advance(100);
      return hold.held() === 1;
    });
    clock.advance(40 * SEC);
    await waitFor('job ended', () => inside(acc.id).activeSyncs === 0);
    expect(status(acc.id).state).toBe('online');
    hold.release();
    clock.advance(5 * SEC);
    await waitFor('fetched', () => h.inboxMessages(acc.id).length === 2);
    expect(inside(acc.id).idleClient).toBe(idle);
  });

  it('Sync now replaces a work login that hangs', async () => {
    await boot();
    const acc = await upAndIdle();
    inside(acc.id).pool!.dropIdle();
    const hold = silent();
    server.deliver('INBOX', { raw: rawMessage({ subject: 'Second' }) });
    await waitFor('login', () => {
      if (hold.held() === 0) clock.advance(100);
      return hold.held() === 1;
    });
    clock.advance(16 * SEC);
    server.allowCommands();
    await h.engine.handle('sync.account', { accountId: acc.id });
    await waitFor('fetched', () => {
      clock.advance(1);
      return h.inboxMessages(acc.id).length === 2;
    });
  });

  it('giving up attempts does not get around the limit when the password is in doubt', async () => {
    await boot();
    const { acc } = await parked();
    const hold = silent();
    for (let i = 0; i < 20; i++) {
      await h.engine.handle('sync.all', undefined);
      clock.advance(35 * SEC);
      await settle(20);
    }
    // 11 minutes. Two refusals before, so one more place: an answer we did not wait for counts too.
    expect(hold.held()).toBe(1);
    expect(status(acc.id).state).toBe('auth_failed');
  });

  it('offline / online flips while the INBOX opens leave no connection behind', async () => {
    await boot();
    const acc = await upAndIdle();
    const hold = silent('EXAMINE');
    for (let i = 1; i <= 5; i++) {
      await h.engine.sessions.setOnline(false);
      await h.engine.sessions.setOnline(true);
      await waitFor('opening INBOX', () => hold.held() === i);
    }
    await waitFor('one connection', () => server.connectionCount() === 1);
    hold.release();
    await settled(acc.id);
  });
});

describe('limits for refused logins', () => {
  it('a lock of 15 minutes is respected by unlock, resume and network events', async () => {
    await boot();
    const acc = await upAndIdle();
    server.onLogin(() => LOCKED);
    const before = server.loginCount();
    server.dropConnections();
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    clock.advance(1 * SEC);
    await answered(acc.id, before + 1);
    for (let i = 0; i < 14; i++) {
      clock.advance(1 * MIN);
      await h.engine.handle('scheduled.recheck', { reason: i % 2 ? 'unlock' : 'resume' });
      await h.engine.handle('system.networkChanged', { online: false });
      await h.engine.handle('system.networkChanged', { online: true });
      await settle(40); // time for a login, if one was started
    }
    await settle();
    expect(server.loginCount()).toBe(before + 1);
    clock.advance(1 * MIN);
    await answered(acc.id, before + 2);
    // The user may try sooner, but not within seconds.
    await h.engine.handle('sync.all', undefined);
    clock.advance(4 * MIN);
    await settle(50);
    expect(server.loginCount()).toBe(before + 2);
    server.onLogin(() => null);
    clock.advance(1 * MIN);
    await waitFor('online', () => isUp(acc.id));
  });

  it('a clock that is set back does not block anything for hours', async () => {
    await boot();
    const { acc, logins } = await parked();
    clock.setBack(3 * 60 * MIN);
    await h.engine.handle('sync.all', undefined);
    clock.advance(30 * SEC);
    await answered(acc.id, logins + 1);
    server.onLogin(() => null);
    clock.advance(15 * MIN);
    await settled(acc.id);
    // The Inbox poll goes on as well.
    clock.setBack(3 * 60 * MIN);
    clock.advance(30 * SEC); // the next look at the clock
    const last = status(acc.id).lastSyncAt!;
    clock.advance(10 * MIN);
    await waitFor('polled', () => status(acc.id).lastSyncAt !== last);
  });

  it('parallel work logins and the second try stay below the limit', async () => {
    await boot({ settings: { maxWorkConnectionsPerAccount: 4 } });
    const acc = await upAndIdle();
    inside(acc.id).pool!.dropIdle();
    server.onLogin(() => GMAIL_NO);
    const before = server.loginCount();
    const session = h.engine.sessions.get(acc.id);
    const jobs = await Promise.allSettled([1, 2, 3, 4, 5, 6].map(() => session.run('user', (c) => c.noop())));
    expect(jobs.every((j) => j.status === 'rejected')).toBe(true);
    expect(server.loginCount() - before).toBeLessThanOrEqual(2);
    clock.advance(5 * SEC);
    await waitFor('asked', () => status(acc.id).state === 'auth_failed');
    for (let i = 0; i < 8; i++) {
      await h.engine.handle('sync.all', undefined);
      clock.advance(1 * MIN);
      await settle(20);
    }
    expect(server.loginCount() - before).toBeLessThanOrEqual(4);
  });

  it('accounts on one server share the limit, and one that works keeps its place', async () => {
    await boot();
    const mails = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => `${x}@example.com`);
    const accs: Account[] = [];
    for (const email of mails) accs.push(await upAndIdle({ email }));
    // Everybody is refused at once.
    server.onLogin(() => GMAIL_NO);
    const before = server.loginCount();
    server.dropConnections();
    await waitFor('lost', () => accs.every((a) => status(a.id).state === 'retrying'));
    // Every login gets its answer before the clock moves on (it would look like a dead connection).
    const quiet = () => waitFor('answers', () => accs.every((a) => inside(a.id).attemptRunning === 0));
    for (let i = 0; i < 28; i++) {
      clock.advance(30 * SEC);
      await h.engine.handle('scheduled.recheck', { reason: 'unlock' });
      await quiet();
    }
    expect(server.loginCount() - before).toBeLessThanOrEqual(4); // 14 minutes, 6 accounts
    server.onLogin(() => null);
    for (let i = 0; i < 8; i++) {
      clock.advance(5 * MIN);
      await quiet();
    }
    await waitFor('all online', () => accs.every((a) => isUp(a.id)));

    // One account has a wrong password now: the others still reconnect at once.
    clock.advance(20 * MIN);
    h.secrets.set(accs[0]!.id, 'wrong');
    server.dropConnections();
    await waitFor('lost', () => status(accs[0]!.id).state === 'retrying');
    for (let i = 0; i < 40; i++) {
      clock.advance(1 * SEC);
      await quiet();
    }
    await waitFor('others online', () => accs.slice(1).every((a) => isUp(a.id)));
    expect(status(accs[0]!.id).state).toBe('auth_failed');
  });
});

describe('an account that works, next to one with a refused password', () => {
  /** Fetches new mail over a new work connection, and reconnects when its main connection drops. */
  async function stillWorks(acc: Account) {
    const count = h.inboxMessages(acc.id).length;
    inside(acc.id).pool!.dropIdle();
    server.deliver('INBOX', { raw: rawMessage({ subject: 'New for the good account' }) });
    await waitFor('fetched', () => {
      clock.advance(100);
      return h.inboxMessages(acc.id).length === count + 1;
    });
    await settled(acc.id);
    const old = inside(acc.id).idleClient as unknown as { close(): void };
    old.close();
    await waitFor('lost', () => status(acc.id).state === 'retrying');
    clock.advance(1 * SEC);
    await settled(acc.id);
    expect(inside(acc.id).idleClient).not.toBe(old);
  }

  it('goes on although the user presses Sync now many times', async () => {
    await boot();
    const good = await upAndIdle({ email: 'good@example.com' });
    const bad = await upAndIdle({ email: 'bad@example.com' });
    h.secrets.set(bad.id, 'wrong');
    (inside(bad.id).idleClient as unknown as { close(): void }).close();
    await waitFor('lost', () => status(bad.id).state === 'retrying');
    for (const wait of [1, 5]) {
      clock.advance(wait * SEC);
      await waitFor('answer', () => inside(bad.id).attemptRunning === 0);
    }
    expect(status(bad.id).state).toBe('auth_failed');
    for (let i = 0; i < 6; i++) {
      await h.engine.handle('sync.all', undefined);
      clock.advance(31 * SEC);
      await waitFor('answer', () => inside(bad.id).attemptRunning === 0);
    }
    await settled(good.id);
    await stillWorks(good);
  });

  it('goes on although wrong passwords were typed in a dialog', async () => {
    await boot();
    const good = await upAndIdle({ email: 'good@example.com' });
    for (let i = 0; i < 6; i++) {
      await expect(h.addAccount({ email: 'new@example.com', password: 'typo' })).rejects.toMatchObject({
        appError: { code: 'AUTH_FAILED' },
      });
    }
    await stillWorks(good);
    const added = await h.addAccount({ email: 'new@example.com' });
    await settled(added.id);
  });
});

describe('closing the app', () => {
  it('the engine shutdown ends a login without an answer, every connection and every timer', async () => {
    await boot();
    const ok = await upAndIdle();
    const waits = await upAndIdle({ email: 'b@example.com' });
    const session = inside(waits.id) as unknown as { idleClient: { close(): void } };
    const hold = silent();
    session.idleClient.close();
    await waitFor('lost', () => status(waits.id).state === 'retrying');
    clock.advance(1 * SEC);
    await waitFor('login hangs', () => hold.held() === 1);
    expect(isUp(ok.id)).toBe(true);
    const t0 = Date.now();
    await h.engine.shutdown(3000);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(clock.waiting).toBe(0);
    await waitFor('closed', () => server.connectionCount() === 0);
    // An event that comes in late starts nothing.
    await h.engine.sessions.setOnline(true);
    h.engine.sessions.retryNow('user');
    await settle();
    expect(clock.waiting).toBe(0);
    expect(server.connectionCount()).toBe(0);
    expect(logged('closing with work in progress')).toEqual([]);
  });
});
