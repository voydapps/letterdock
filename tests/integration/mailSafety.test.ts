// Engine integration: attachment files and names, who may load pictures by himself, and the password that belongs to
// one server only.
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PreparedAttachment } from '../../src/shared/internal';
import type { Account, MessageBody } from '../../src/shared/ipc';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, TEST_PASSWORD, type FakeImapServer } from '../fakes/fakeImapServer';
import { startFakeSmtp, type FakeSmtpServer } from '../fakes/fakeSmtpServer';

let server: FakeImapServer | null = null;
let smtp: FakeSmtpServer | null = null;
let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  await smtp?.close().catch(() => undefined);
  h = server = smtp = null;
});
const win = process.platform === 'win32';
const call = <T>(ch: string, req?: unknown) => h!.engine.handle(ch, req) as Promise<T>;

describe('attachment files', () => {
  it('have a clean name and the "from the internet" mark, also when the cached file is used again', async () => {
    const raw = rawMessage({ subject: 'File', attachment: true }).replace(
      'filename="doc.pdf"',
      `filename*=UTF-8''${encodeURIComponent('invoice\u202Efdp.exe')}`,
    );
    server = await startFakeImap({ inbox: [{ raw }] });
    h = await createHarness(server);
    const a = await h.addAccount();
    const msg = await waitFor('synced', () => h!.inboxMessages(a.id)[0]);
    const body = await call<MessageBody>('messages.get', { messageId: msg.id });
    expect(body.attachments.map((x) => x.filename)).toEqual(['invoicefdp.exe']);
    const prepare = () => call<PreparedAttachment>('attachments.prepare', { attachmentId: body.attachments[0]!.id });
    const first = await prepare();
    expect(first.filename).toBe('invoicefdp.exe');
    expect(basename(first.path)).toBe('0_invoicefdp.exe');
    if (!win) return;
    const zone = `${first.path}:Zone.Identifier`;
    expect(await readFile(zone, 'utf8')).toContain('ZoneId=3');
    await writeFile(zone, ''); // as if an older version had written the file
    expect((await prepare()).path).toBe(first.path);
    expect(await readFile(zone, 'utf8')).toContain('ZoneId=3');
  });
});

describe('pictures of a sender on the "always load" list', () => {
  it('wait for a click when the message is clearly not from that sender', async () => {
    const mk = (subject: string, ar: string | null) => ({
      raw: (ar ? `Authentication-Results: ${ar}\r\n` : '') + rawMessage({ subject, from: 'Shop <deals@shop.com>' }),
    });
    server = await startFakeImap({
      inbox: [
        mk('good', 'mx.example.com; dkim=pass header.d=shop.com; spf=pass; dmarc=pass'),
        mk('google', 'mx.google.com; dkim=pass header.d=shop.com; spf=pass; dmarc=pass'),
        mk('foreign', 'mx.other.test; dkim=pass header.d=shop.com; spf=pass; dmarc=pass'),
        mk('none', null),
        mk('fake', 'mx.example.com; dkim=none; spf=fail; dmarc=fail'),
      ],
    });
    h = await createHarness(server);
    const a = await h.addAccount();
    await waitFor('synced', () => h!.inboxMessages(a.id).length === 5);
    await call('senders.allowImages', { address: 'deals@shop.com', allow: true });
    const read = (s: string) => call<MessageBody>('messages.get', { messageId: h!.inboxMessages(a.id).find((m) => m.subject === s)!.id });
    expect(await read('good')).toMatchObject({ senderImagesAllowed: true, senderAuth: 'unknown' });
    expect(await read('foreign')).toMatchObject({ senderImagesAllowed: true, senderAuth: 'unknown' });
    expect(await read('none')).toMatchObject({ senderImagesAllowed: true, senderAuth: 'unknown' });
    expect(await read('fake')).toMatchObject({ senderImagesAllowed: false, imagesHeldBack: true, senderAuth: 'failed' });
    expect(await read('good')).not.toHaveProperty('imagesHeldBack');
    h.engine.ctx.db.prepare("UPDATE account SET imap_host = 'imap.gmail.com' WHERE id = ?").run(a.id);
    expect(await read('google')).toMatchObject({ senderImagesAllowed: true, senderAuth: 'verified' });
    expect(await read('good')).toMatchObject({ senderAuth: 'unknown' });
    // Downloaded by an older version, without the saved headers: read once from the saved source.
    h.engine.ctx.db.prepare('UPDATE body SET list_headers = NULL').run();
    expect(await read('fake')).toMatchObject({ senderImagesAllowed: false, imagesHeldBack: true });
    // Not on the list: nothing is held back, the ordinary banner is enough.
    await call('senders.allowImages', { address: 'deals@shop.com', allow: false });
    expect(await read('fake')).not.toHaveProperty('imagesHeldBack');
  });
});

describe('another server needs the password again', () => {
  it('refuses a new host or user name without it, and changes nothing', async () => {
    server = await startFakeImap({});
    h = await createHarness(server);
    const a = await h.addAccount();
    for (const patch of [
      { imap: { ...a.imap, host: 'other.example' } },
      { smtp: { ...a.smtp, host: 'other.example' } },
      { username: 'somebody' },
    ]) {
      await expect(call('accounts.update', { accountId: a.id, patch })).rejects.toMatchObject({ appError: { code: 'INVALID_INPUT' } });
      expect(h.engine.ctx.accounts.get(a.id)).toEqual(a);
    }
    // The same host in other letters, a port, or a name for the account is no new server.
    await call('accounts.update', { accountId: a.id, patch: { smtp: { ...a.smtp, host: a.smtp.host.toUpperCase(), port: 2 }, displayName: 'New' } });
    expect(h.engine.ctx.accounts.get(a.id)).toMatchObject({ displayName: 'New', smtp: { port: 2 } });
  });

  it('checks the typed password on the new servers, saves it, and connects there', async () => {
    server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One' }) }] });
    smtp = await startFakeSmtp();
    h = await createHarness(server, { smtp });
    const a = await h.addAccount();
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    const patch = { imap: { ...a.imap, host: 'localhost' }, smtp: { ...a.smtp, host: 'localhost' } };
    await expect(call('accounts.update', { accountId: a.id, patch, password: 'wrong' })).rejects.toMatchObject({ appError: { code: 'AUTH_FAILED' } });
    expect(h.engine.ctx.accounts.get(a.id)).toEqual(a);
    expect(h.secrets.get(a.id)).toBe(TEST_PASSWORD);
    expect(h.engine.sessions.statuses()[0]?.state).not.toBe('disabled');

    h.secrets.set(a.id, 'old password of the old server');
    const next = await call<Account>('accounts.update', { accountId: a.id, patch, password: TEST_PASSWORD });
    expect(next).toMatchObject(patch);
    expect(h.secrets.get(a.id)).toBe(TEST_PASSWORD);
    await waitFor('online again', () => h!.engine.sessions.statuses()[0]?.state === 'online');
  });

  /** An update to new servers that stands still while the new password is being saved. */
  async function inTheWindow(o: { fail?: 'password' | 'account' }) {
    server = await startFakeImap({ inbox: [{ raw: rawMessage({ subject: 'One' }) }] });
    smtp = await startFakeSmtp();
    h = await createHarness(server, { smtp });
    const a = await h.addAccount();
    await waitFor('online', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    // Every login from now on: which server got which password.
    const OLD = 'the old password';
    h.secrets.set(a.id, OLD);
    const ctx = h.engine.ctx;
    const pairs: string[] = [];
    const read = ctx.signInGate.read.bind(ctx.signInGate);
    ctx.signInGate.read = async (id, force) => {
      const r = await read(id, force);
      pairs.push(`${r.account.imap.host}|${(r.cred as { password: string }).password}`);
      return r;
    };
    const set = ctx.secrets.set;
    let go!: () => void;
    const wait = new Promise<void>((res) => (go = res));
    let inside = false;
    ctx.secrets.set = async (id, secret) => {
      await set(id, secret); // like the real store: readable before it is saved
      if (secret.password !== TEST_PASSWORD) return;
      inside = true;
      await wait;
      if (o.fail === 'password') throw new Error('disk full');
    };
    if (o.fail === 'account') {
      const update = ctx.accounts.update.bind(ctx.accounts);
      ctx.accounts.update = (id, p) => {
        if (p.imap) throw new Error('database is locked');
        return update(id, p);
      };
    }
    const patch = { imap: { ...a.imap, host: 'localhost' }, smtp: { ...a.smtp, host: 'localhost' } };
    const done = call<Account>('accounts.update', { accountId: a.id, patch, password: TEST_PASSWORD });
    done.catch(() => undefined);
    await waitFor('in the window', () => inside);
    const logins = server.loginCount();
    await call('system.networkChanged', { online: true });
    await call('sync.account', { accountId: a.id });
    await call('sync.all', undefined);
    await call('scheduled.recheck', { reason: 'resume' });
    await call('system.networkChanged', { online: false });
    await call('system.networkChanged', { online: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(server.loginCount()).toBe(logins);
    expect(pairs).toEqual([]);
    go();
    return { a, done, pairs, OLD, h };
  }

  it('an online event or Retry while the servers change never mixes passwords and servers', async () => {
    const w = await inTheWindow({});
    await w.done;
    await waitFor('online again', () => h!.engine.sessions.statuses()[0]?.state === 'online');
    expect(new Set(w.pairs)).toEqual(new Set([`localhost|${TEST_PASSWORD}`]));
  });

  it.each(['password', 'account'] as const)('a failed change (%s) goes on with the old pair', async (fail) => {
    const w = await inTheWindow({ fail });
    await expect(w.done).rejects.toThrow();
    await waitFor('signs in again', () => w.pairs.length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(new Set(w.pairs)).toEqual(new Set([`${w.a.imap.host}|${w.OLD}`]));
    expect(h!.secrets.get(w.a.id)).toBe(w.OLD);
    expect(h!.engine.ctx.accounts.get(w.a.id)).toEqual(w.a);
  });

  it('two changes at the same time: the second one must be checked again', async () => {
    server = await startFakeImap({});
    smtp = await startFakeSmtp();
    h = await createHarness(server, { smtp });
    const a = await h.addAccount();
    const res = await Promise.allSettled([
      call('accounts.update', { accountId: a.id, patch: { imap: { ...a.imap, host: 'localhost' } }, password: TEST_PASSWORD }),
      call('accounts.updateCredentials', { accountId: a.id, password: TEST_PASSWORD }),
      call('accounts.update', { accountId: a.id, patch: { smtp: { ...a.smtp, host: 'localhost' } }, password: TEST_PASSWORD }),
    ]);
    // Tested against servers that are not the account's any more: refused, never saved.
    expect(res.filter((r) => r.status === 'rejected').length).toBeGreaterThanOrEqual(1);
    const now = h.engine.ctx.accounts.get(a.id)!;
    expect([now.imap.host, now.smtp.host].filter((x) => x === 'localhost')).toHaveLength(1);
  });

  it('a Microsoft account keeps its servers', async () => {
    server = await startFakeImap({});
    h = await createHarness(server);
    const a = await h.addAccount();
    h.engine.ctx.db.prepare("UPDATE account SET auth_type = 'oauth2', oauth_provider = 'microsoft' WHERE id = ?").run(a.id);
    await expect(
      call('accounts.update', { accountId: a.id, patch: { imap: { ...a.imap, host: 'other.example' } }, password: 'x' }),
    ).rejects.toMatchObject({ appError: { code: 'UNSUPPORTED' } });
  });
});
