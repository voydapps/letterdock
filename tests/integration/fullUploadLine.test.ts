// Something fills the upload line, so every command waits for seconds. That is a slow line, not a dead one:
// connections that work are not cut, and an upload gets through. (All times are a tenth of the real ones.)
import { afterEach, describe, expect, it } from 'vitest';
import type { Account } from '../../src/shared/ipc';
import { SentFolder } from '../../src/engine/smtp/sentFolder';
import { sendOnce } from '../../src/engine/smtp/smtpSend';
import { createSmtpTransport } from '../../src/engine/smtp/transport';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { SMTP_PASSWORD, SMTP_USER, startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';
import { UploadLine } from '../fakes/uploadLine';

const TENTH = { openSilenceMs: 500, aliveTimeoutMs: 1000, watchdogTimeoutMs: 4000, readSilenceMs: 2000, workSilenceMs: 9000, lostRetryMs: 50, workRest: { afterMs: 300, checkMs: 500, graceMs: 1000 } };
let server: FakeImapServer;
let smtp: FakeSmtpServer | null = null;
let line: UploadLine;
let h: Harness;
let acc: Account;
let smtpPort = 0;

/** 600 KB per second, and 0.62 s in the queue when it is full. */
async function boot(waitMs = 620) {
  server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One', text: 'Hello' }) }] });
  smtp = await startFakeSmtp({ security: 'ssl' });
  line = new UploadLine(600, waitMs);
  const port = await line.to(server.port);
  h = await createHarness(server, { smtp, connTimings: TENTH });
  acc = await h.addAccount({ imap: { host: server.host, port, security: 'ssl' }, smtp: { host: smtp.host, port: (smtpPort = await line.to(smtp.port)), security: smtp.security } });
  await waitForInboxCursors(h, [acc.id]);
  await waitFor('quiet', () => h.engine.sessions.statuses()[0]?.state === 'online');
  // The main connection waits for news (a question to it takes two trips), and two work connections are ready.
  await waitFor('idle', () => main()?.idling === true, 20_000);
  await Promise.all([1, 2].map(() => session().run('user', (c) => c.noop())));
}
afterEach(async () => {
  await h.cleanup();
  await line.close();
  await server.close();
  await smtp?.close();
});
const session = () => h.engine.sessions.get(acc.id);
const main = () => (session() as unknown as { idleClient: { idling: boolean } | null }).idleClient;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const big = (subject: string) => Buffer.from(rawMessage({ subject, text: 'A line that goes up slowly.\r\n'.repeat(72_000) })); // 2 MB

describe('a full upload line', () => {
  it('an upload of 2 MB gets through at the first try, and no connection is lost', async () => {
    await boot();
    const before = line.connections;
    let runs = 0;
    await session().run('user', (c) => (runs++, c.append('Projects', big('Draft'))));
    expect(runs).toBe(1);
    expect(line.connections).toBe(before);
    expect(server.mailbox('Projects').messages).toHaveLength(1);
  });

  it('the copy in Sent gets there at the first try', async () => {
    await boot();
    const sent = new SentFolder(h.engine.ctx, h.engine.sessions);
    expect(await sent.save(acc.id, '<copy@example.com>', big('Copy'), false)).toBe('done');
    expect(server.mailbox('Sent').messages).toHaveLength(1);
  });

  it('the same when one trip takes longer than the usual limit', async () => {
    await boot(1500);
    const first = main();
    let runs = 0;
    await session().run('user', (c) => (runs++, c.append('Projects', big('Draft'))));
    expect([runs, server.mailbox('Projects').messages.length]).toEqual([1, 1]);
    expect(main()).toBe(first);
  });

  it('a mail that is being sent fills it: a click is answered, nothing is cut', async () => {
    await boot(1500);
    const first = main();
    const t = createSmtpTransport({ host: smtp!.host, port: smtpPort, security: 'ssl' }, SMTP_USER, { kind: 'password', password: SMTP_PASSWORD }, { smtpTrustedCa: smtp!.ca });
    const sending = sendOnce(t, { envelope: { from: 'me@example.com', to: ['you@example.com'] }, raw: big('Mail') }, () => undefined);
    const click = session().run('user', async (c) => {
      for (let i = 0; i < 4; i++) await Promise.all([c.noop(), sleep(150)]); // (it runs already when the line gets full)
      return c.status('INBOX', { messages: true });
    });
    expect(await click).toMatchObject({ messages: 1 });
    expect((await sending).kind).toBe('accepted');
    expect(main()).toBe(first);
  });

  it('a click during an upload is answered, and the upload goes on', async () => {
    await boot();
    const before = line.connections;
    const up = session().run('user', (c) => c.append('Projects', big('Draft')));
    await sleep(700);
    expect(await session().run('user', (c) => c.status('INBOX', { messages: true }))).toMatchObject({ messages: 1 });
    await up;
    expect(server.mailbox('Projects').messages).toHaveLength(1);
    expect(line.connections - before).toBeLessThanOrEqual(1); // the second work connection
  });

  it('another program fills it: a click that takes several trips is answered, nothing is cut', async () => {
    await boot();
    const before = [main(), line.connections] as const;
    const end = line.fill();
    await sleep(700);
    const t0 = Date.now();
    await session().run('user', async (c) => {
      for (let i = 0; i < 4; i++) await c.status('INBOX', { messages: true });
      expect(c.usable).toBe(true);
    });
    expect(Date.now() - t0).toBeGreaterThan(2000); // (it was full)
    await sleep(1500);
    end();
    expect(main()).toBe(before[0]);
    expect(line.connections - before[1]).toBeLessThanOrEqual(1); // (beside a rested one that answers slowly)
  });

  it('a line that dies during an upload is still noticed, a while later', async () => {
    await boot();
    const up = session().run('user', (c) => c.append('Projects', big('Draft')));
    void up.catch(() => undefined);
    await sleep(700);
    line.dead = true;
    const t0 = Date.now();
    await expect(up).rejects.toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('a small upload on a dead line does not hold up the click', async () => {
    await boot();
    line.dead = true;
    const up = session().run('user', (c) => c.append('Projects', 'Subject: x\r\n\r\nx'));
    const t0 = Date.now();
    await expect(up).rejects.toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(2600);
  });
});
