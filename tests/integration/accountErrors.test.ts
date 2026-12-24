// Adding and removing an account when something on this PC does not work.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { nullLogger } from '../../src/engine/logger';
import { DISK_FULL_TEXT, toAppError } from '../../src/shared/errors';
import { createHarness, type Harness } from '../fakes/engineHarness';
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
