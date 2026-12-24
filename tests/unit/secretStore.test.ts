// The file with the passwords: a moment in which it cannot be read or written must never cost a password.
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenManager } from '../../src/main/oauth/tokenManager';
import { SecretStore, type SafeStorageLike } from '../../src/main/secrets/secretStore';
import { DEFAULT_SETTINGS, SettingsStore } from '../../src/main/settings';
import { DISK_FULL_TEXT, toAppError } from '../../src/shared/errors';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ld-secrets-'));
  file = join(dir, 'secrets.bin');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

let encryption = true;
beforeEach(() => void (encryption = true));
const flip = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
const safe: SafeStorageLike = {
  isEncryptionAvailable: () => encryption,
  encryptString: (s) => flip(Buffer.from(s, 'utf8')),
  decryptString: (b) => flip(b).toString('utf8'),
};
const problem = (code: string) => Object.assign(new Error(`${code}: no luck`), { code });

/** The file cannot be read or replaced, as when a virus scanner holds it. Returns the way back. */
function lock(path: string | string[], code = 'EBUSY'): () => void {
  if (typeof path === 'string') path = [path];
  const read = fs.readFileSync;
  const rename = fs.renameSync;
  const a = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: string, ...r: unknown[]) => {
    if (path.includes(p)) throw problem(code);
    return (read as (...x: unknown[]) => unknown)(p, ...r);
  }) as never);
  const b = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (path.includes(String(from)) || path.includes(String(to))) throw problem('EPERM');
    rename(from, to);
  });
  return () => {
    a.mockRestore();
    b.mockRestore();
  };
}
function diskFull(): () => void {
  const a = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw problem('ENOSPC');
  });
  return () => a.mockRestore();
}
const open = async (warn?: (m: string) => void) => {
  const s = new SecretStore(file, safe, warn);
  await s.load();
  return s;
};
const failure = (p: Promise<unknown>) => p.then(() => null, (e) => toAppError(e));

describe('the passwords', () => {
  beforeEach(async () => {
    const s = await open();
    await s.set('a', { password: 'pa' });
    await s.set('b', { password: 'pb' });
  });

  it('are all there again when the file was only locked at the start', async () => {
    const free = lock(file);
    const warned: string[] = [];
    const s = await open((m) => warned.push(m));
    expect(warned).toHaveLength(1);
    // Not "no password": that would ask the user to sign in again.
    expect(() => s.get('a')).toThrow(/right now/);
    expect(await failure(s.set('c', { password: 'pc' }))).toMatchObject({ retryable: true });
    free();
    expect(s.get('a')?.password).toBe('pa');
    await s.set('c', { password: 'pc' });
    const again = await open();
    expect(['a', 'b', 'c'].map((k) => again.get(k)?.password)).toEqual(['pa', 'pb', 'pc']);
    expect(readdirSync(dir)).toEqual(['secrets.bin']);
  });

  it('are kept when a new one is saved right after such a start', async () => {
    const free = lock(file);
    const s = await open();
    free();
    await s.set('c', { password: 'pc' });
    const again = await open();
    expect(['a', 'b', 'c'].map((k) => again.get(k)?.password)).toEqual(['pa', 'pb', 'pc']);
  });

  it('are kept when Windows could not decrypt anything at the start', async () => {
    encryption = false;
    const s = await open();
    expect(s.get('a')).toBeUndefined();
    encryption = true;
    await s.set('c', { password: 'pc' });
    const again = await open();
    expect(['a', 'b', 'c'].map((k) => again.get(k)?.password)).toEqual(['pa', 'pb', 'pc']);
  });

  it('a damaged file is kept, also a second one, and nothing of it is logged', async () => {
    const warned: string[] = [];
    for (const text of ['{"a": top secret', 'null']) {
      writeFileSync(file, safe.encryptString(text));
      const s = await open((m) => warned.push(m));
      expect(s.get('a')).toBeUndefined();
    }
    expect(readdirSync(dir).filter((f) => f.endsWith('.corrupt'))).toHaveLength(2);
    expect(warned).toHaveLength(2);
    expect(warned.join()).not.toMatch(/secret/);
  });

  it('a new password that could not be saved is not used either, and is not saved later by accident', async () => {
    const s = await open();
    const room = diskFull();
    expect(await failure(s.set('a', { password: 'new' }))).toMatchObject({ message: DISK_FULL_TEXT });
    expect(s.get('a')?.password).toBe('pa');
    expect(await failure(s.delete('b'))).toMatchObject({ message: DISK_FULL_TEXT });
    expect(s.get('b')?.password).toBe('pb');
    room();
    await s.set('c', { password: 'pc' });
    const again = await open();
    expect(['a', 'b', 'c'].map((k) => again.get(k)?.password)).toEqual(['pa', 'pb', 'pc']);
  });

  it('a new Microsoft token works while the disk is full, and is saved with the next change', async () => {
    const s = await open();
    await s.set('m', { refreshToken: 'r1', accessToken: 'old', accessExpiresAt: 0 });
    let asked = 0;
    const tokens = new TokenManager(s, {
      refresh: async () => {
        asked++;
        return { accessToken: 'new', refreshToken: 'r2', expiresAt: Date.now() + 3_600_000 } as never;
      },
    });
    const room = diskFull();
    for (let i = 0; i < 3; i++) await expect(tokens.getCredential('m')).resolves.toMatchObject({ accessToken: 'new' });
    expect(asked).toBe(1);
    room();
    await s.set('c', { password: 'pc' });
    expect((await open()).get('m')?.refreshToken).toBe('r2');
  });
});

describe('the settings', () => {
  const path = () => join(dir, 'settings.json');

  it('come back when the file was only locked at the start', () => {
    new SettingsStore(path()).set({ theme: 'dark', undoSendDelayMs: 10_000 });
    const free = lock(path());
    const s = new SettingsStore(path());
    expect(s.get().theme).toBe('system');
    expect(s.wasReset).toBe(false);
    let e: unknown;
    try {
      s.set({ closeToTray: true });
    } catch (x) {
      e = x;
    }
    expect(toAppError(e)).toMatchObject({ retryable: true, message: expect.stringContaining('settings') });
    free();
    expect(s.set({ closeToTray: true })).toMatchObject({ theme: 'dark', undoSendDelayMs: 10_000, closeToTray: true });
    expect(new SettingsStore(path()).get()).toMatchObject({ theme: 'dark', undoSendDelayMs: 10_000, closeToTray: true });
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });

  it('a change that could not be saved is not used', () => {
    const s = new SettingsStore(path());
    s.set({ theme: 'dark' });
    const room = diskFull();
    expect(() => s.set({ theme: 'light' })).toThrow();
    expect(() => s.setOAuth({ microsoft: { clientIdOverride: '', tenant: 'consumers' } })).toThrow();
    room();
    expect(s.get().theme).toBe('dark');
    expect(s.getOAuth().microsoft.tenant).toBe('common');
    expect(s.set({ closeToTray: true })).toEqual({ ...DEFAULT_SETTINGS, theme: 'dark', closeToTray: true });
    expect(existsSync(`${path()}.tmp`)).toBe(false);
    expect(JSON.parse(readFileSync(path(), 'utf8'))).toMatchObject({ app: { theme: 'dark' } });
  });
});

it.each(['EBUSY', 'EIO', 'EMFILE', 'UNKNOWN'])('a file that cannot be read (%s) does not count as damaged', async (code) => {
  await new SecretStore(file, safe).set('a', { password: 'one' } as never);
  const settingsFile = join(dir, 'settings.json');
  new SettingsStore(settingsFile).set({ undoSendDelayMs: 20_000 });
  const back = lock([file, settingsFile], code);
  const store = new SecretStore(file, safe);
  await store.load();
  expect(() => store.get('a')).toThrow(/right now/);
  const settings = new SettingsStore(settingsFile);
  expect(settings.wasReset).toBe(false);
  back();
  expect(store.get('a')).toMatchObject({ password: 'one' });
  settings.set({ theme: 'dark' });
  expect(new SettingsStore(settingsFile).get()).toMatchObject({ undoSendDelayMs: 20_000, theme: 'dark' });
  expect(readdirSync(dir).filter((f) => f.endsWith('.corrupt'))).toEqual([]);
});

it('a password that cannot be deleted because Windows cannot encrypt is not reported as deleted', async () => {
  await new SecretStore(file, safe).set('a', { password: 'one' } as never);
  encryption = false;
  const store = new SecretStore(file, safe);
  await store.load();
  await expect(store.delete('a')).rejects.toThrow(/secure storage/);
  encryption = true;
  await store.delete('a');
  expect(new SecretStore(file, safe).get('a')).toBeUndefined();
});
