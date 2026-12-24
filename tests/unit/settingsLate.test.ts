// settings.json cannot be read at the start (a virus scanner holds it), and can be read later. Until then nothing may
// be done because of a default setting that cannot be undone.
import fs, { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImageDiskCache } from '../../src/main/imageCache/store';
import { SettingsStore } from '../../src/main/settings';
import { settingsArrived } from '../../src/main/settingsArrived';

let dir: string;
let path: string;
const mine = { launchAtLogin: true, maxBodyCacheMB: 20_000, prefetchDays: 0 as const, imageCacheMaxMb: 5000, imageCacheMaxAgeDays: 365, autoUpdateCheck: false, theme: 'dark' as const };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  dir = mkdtempSync(join(tmpdir(), 'ld-late-'));
  path = join(dir, 'settings.json');
  new SettingsStore(path).set(mine);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function lock(): () => void {
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: string, ...r: unknown[]) => {
    if (p === path) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return (read as (...x: unknown[]) => unknown)(p, ...r);
  }) as never);
  return () => spy.mockRestore();
}

it('is read again as soon as it can be, also when nobody asks', () => {
  const unlock = lock();
  const s = new SettingsStore(path);
  const ran: boolean[] = [];
  s.whenRead(() => ran.push(s.get().launchAtLogin));
  vi.advanceTimersByTime(10_000);
  expect([s.known, ran]).toEqual([false, []]);
  unlock();
  vi.advanceTimersByTime(1500);
  expect([s.known, ran]).toEqual([true, [true]]);
  expect(s.get()).toMatchObject(mine);
  s.whenRead(() => ran.push(false)); // at once
  vi.advanceTimersByTime(60_000);
  expect(ran).toEqual([true, false]);
});

it('get() reads it again, and does not make the app wait for a file that stays locked', () => {
  const unlock = lock();
  const s = new SettingsStore(path);
  const wait = vi.spyOn(Atomics, 'wait');
  const reads = vi.mocked(fs.readFileSync).mock.calls.length;
  for (let i = 0; i < 1000; i++) s.get();
  expect(wait).not.toHaveBeenCalled();
  expect(vi.mocked(fs.readFileSync).mock.calls.length - reads).toBeLessThan(3);
  unlock();
  vi.advanceTimersByTime(1000);
  expect(s.get()).toMatchObject(mine);
});

it('read again by get() before anybody waits for it: the parts that began with defaults are told all the same', () => {
  const unlock = lock();
  const s = new SettingsStore(path);
  unlock();
  vi.advanceTimersByTime(1000);
  s.get();
  expect([s.known, s.wasLate]).toEqual([true, true]);
  expect(new SettingsStore(path).wasLate).toBe(false);
});

it('until then no job deletes, downloads or updates because of a default', () => {
  const unlock = lock();
  const s = new SettingsStore(path);
  const c = s.careful();
  expect(c.maxBodyCacheMB).toBeGreaterThan(100_000);
  expect(c.imageCacheMaxMb).toBeGreaterThan(100_000);
  expect(c.imageCacheMaxAgeDays).toBeGreaterThan(10_000);
  expect([c.prefetchDays, c.autoUpdateCheck]).toEqual([0, false]);
  expect(structuredClone(c)).toEqual(c); // (it goes to the engine process)
  unlock();
  vi.advanceTimersByTime(1500);
  expect(s.careful()).toEqual(s.get());
  s.set({ theme: 'light' });
  expect(new SettingsStore(path).get()).toMatchObject({ ...mine, theme: 'light' }); // nothing of that got into the file
});

it('a file that turns out to be damaged later is reported then, once', () => {
  writeFileSync(path, '{"app": {"quickReplies": [marker');
  const unlock = lock();
  const s = new SettingsStore(path);
  let told = 0;
  s.whenRead(() => (told += s.wasReset ? 1 : 0));
  expect(s.wasReset).toBe(false);
  unlock();
  vi.advanceTimersByTime(5000);
  expect([s.wasReset, s.known, told]).toEqual([true, true, 1]);
  expect(readdirSync(dir)).toEqual(['settings.json.corrupt']);
});

it('the log never gets what is in the file', () => {
  writeFileSync(path, 'marker {"quickReplies"');
  expect(new SettingsStore(path).loadError).toMatch(/damaged/);
  expect(new SettingsStore(path).loadError ?? '').not.toContain('marker');
  writeFileSync(path, 'marker');
  expect(new SettingsStore(path).loadError).not.toContain('marker');
});

it('then every part of the app gets the real settings', async () => {
  const s = new SettingsStore(path);
  const got: Record<string, unknown> = {};
  const cache = new ImageDiskCache(join(dir, 'images'), 1);
  const trim = vi.spyOn(cache, 'trim').mockResolvedValue();
  const max = vi.spyOn(cache, 'setMaxBytes');
  await settingsArrived({
    settings: s,
    setTheme: (t) => (got['theme'] = t),
    imageCache: cache,
    engine: { request: (async (ch: string, v: unknown) => void (got[ch] = v)) as never },
    log: { warn: () => undefined },
    changed: () => (got['changed'] = true),
  });
  expect(got).toMatchObject({ theme: 'dark', 'engine.settings': mine, changed: true });
  expect(max).toHaveBeenCalledWith(5000 * 1024 * 1024);
  expect(max.mock.invocationCallOrder[0]).toBeLessThan(trim.mock.invocationCallOrder[0]!);
});
