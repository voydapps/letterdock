// Adding and removing an account when something on this PC does not work.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { nullLogger } from '../../src/engine/logger';
import { DISK_FULL_TEXT, toAppError } from '../../src/shared/errors';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer;
let h: Harness;
let warned: string[];
beforeEach(async () => {
  warned = [];
  server = await startFakeImap({ inbox: [] });
  const log = Object.assign(nullLogger(), { warn: (_o: unknown, m?: string) => warned.push(m ?? String(_o)) });
  h = await createHarness(server, { log: log as never });
});
afterEach(async () => {
  await h.cleanup();
  await server.close();
});

it('a saved password that could not be deleted is in the log, and the account is gone all the same', async () => {
  const acc = await h.addAccount();
  h.engine.ctx.secrets.delete = () => Promise.reject(new Error('locked'));
  await h.engine.handle('accounts.remove', { accountId: acc.id });
  expect(await h.engine.handle('accounts.list', undefined)).toEqual([]);
  expect(warned.filter((m) => m.includes('password'))).toHaveLength(1);
});

it('an account that cannot be saved because the disk is full says so', async () => {
  h.engine.ctx.accounts.insert = () => {
    throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
  };
  const e = await h.addAccount().then(() => null, toAppError);
  expect(e).toMatchObject({ code: 'DB_ERROR', message: DISK_FULL_TEXT });
  expect(h.secrets.size).toBe(0);
});

it('a password that could not be deleted is deleted at the next start; those of other accounts stay', async () => {
  const gone = await h.addAccount();
  const other = await h.addAccount({ email: 'other@example.com' });
  const real = h.engine.ctx.secrets.delete;
  const asked: string[] = [];
  h.engine.ctx.secrets.delete = async (id) => {
    asked.push(id);
    throw new Error('locked');
  };
  await h.engine.handle('accounts.remove', { accountId: gone.id });
  expect(h.secrets.has(gone.id)).toBe(true);
  h.engine.start(); // still not possible
  await waitFor('asked again', () => asked.length === 2);
  h.engine.ctx.secrets.delete = async (id) => {
    asked.push(id);
    await real(id);
  };
  h.engine.start();
  await waitFor('deleted', () => !h.secrets.has(gone.id));
  expect(h.secrets.has(other.id)).toBe(true);
  h.engine.start();
  await new Promise((r) => setTimeout(r, 50));
  expect(asked).toEqual([gone.id, gone.id, gone.id]); // done, so nobody asks any more
});

it('a password on that list is not deleted when its account is there (again)', async () => {
  const acc = await h.addAccount();
  h.engine.ctx.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(`secret.gone:${acc.id}`, '1');
  h.engine.start();
  await new Promise((r) => setTimeout(r, 50));
  expect(h.secrets.has(acc.id)).toBe(true);
  expect(h.engine.ctx.db.prepare("SELECT COUNT(*) FROM kv WHERE k LIKE 'secret.gone:%'").pluck().get()).toBe(0);
});
