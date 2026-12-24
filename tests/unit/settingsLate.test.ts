// settings.json cannot be read at the start (a virus scanner holds it), and can be read later. Until then nothing may
// be done because of a default setting that cannot be undone.
import fs, { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { shouldStartHidden } from '../../src/main/background';
import { ImageDiskCache } from '../../src/main/imageCache/store';
import { DEFAULT_SETTINGS, SettingsStore } from '../../src/main/settings';
import type { AppSettings } from '../../src/shared/ipc';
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

it('a start at sign-in waits once more for a file that is held for a moment, before it shows the window', () => {
  new SettingsStore(path).set({ startMinimizedToTray: true });
  const hidden = (s: SettingsStore) => (s.waitABit(), shouldStartHidden(['--hidden'], s.get(), true));
  let unlock = lock();
  const s = new SettingsStore(path);
  const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => (unlock(), 'timed-out'));
  expect(s.known).toBe(false);
  expect(hidden(s)).toBe(true);
  expect([s.known, wait.mock.calls.length]).toEqual([true, 1]);
  wait.mockReset().mockReturnValue('timed-out');
  hidden(s);
  expect(wait).not.toHaveBeenCalled(); // (it is known)

  // Held for longer: the window is shown, and the settings come later.
  unlock = lock();
  const held = new SettingsStore(path);
  expect([hidden(held), held.known]).toEqual([false, false]);
  unlock();
  vi.advanceTimersByTime(1500);
  expect(held.get().startMinimizedToTray).toBe(true);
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

it('a change made while a window still shows the defaults keeps what the file has next to it', () => {
  const reply = (id: string) => ({ id, name: `Name ${id}`, text: 'Hi', accountId: null });
  const stored = {
    ...mine,
    notifications: { enabled: false, mutedAccountIds: ['a'], showPreview: false, sound: true },
    snoozeTimes: { morning: '07:00', evening: '20:00', weekendMorning: '09:00' },
    quickReplies: [reply('1')],
    recentCommands: ['old'],
  };
  /** The window took these at the start, and changes one thing in them. */
  const change = (patch: (shown: AppSettings) => Partial<AppSettings>) => {
    new SettingsStore(path).set(stored);
    const unlock = lock();
    const s = new SettingsStore(path);
    const shown = s.get();
    unlock();
    const next = s.set(patch(shown));
    expect(new SettingsStore(path).get()).toEqual(next);
    return { s, next };
  };
  const muted = change((d) => ({ notifications: { ...d.notifications, mutedAccountIds: ['b'] } }));
  expect(muted.next).toEqual({ ...DEFAULT_SETTINGS, ...stored, notifications: { ...stored.notifications, mutedAccountIds: ['a', 'b'] } });
  // From now on the window has the real ones: what it sends counts as it is.
  expect(muted.s.set({ notifications: { ...muted.next.notifications, enabled: true, mutedAccountIds: ['b'] } }).notifications).toEqual({ ...stored.notifications, enabled: true, mutedAccountIds: ['b'] });

  expect(change((d) => ({ snoozeTimes: { ...d.snoozeTimes, evening: '19:00' } })).next.snoozeTimes).toEqual({ ...stored.snoozeTimes, evening: '19:00' });
  expect(change((d) => ({ notifications: { ...d.notifications, sound: false } })).next.notifications).toEqual({ ...stored.notifications, sound: false });
  expect(change(() => ({ quickReplies: [reply('2')] })).next.quickReplies).toEqual([reply('1'), reply('2')]);
  expect(change(() => ({ recentCommands: ['new'] })).next.recentCommands).toEqual(['new', 'old']);
  expect(change(() => ({ recentCommands: ['old'] })).next.recentCommands).toEqual(['old']);
  // One value of its own: the user picked it, also when it is the default.
  expect(change(() => ({ theme: 'system', prefetchDays: 30 })).next).toMatchObject({ theme: 'system', prefetchDays: 30, maxBodyCacheMB: 20_000 });
});

it('a window that has the real settings changes them as it says, also a list as a whole', () => {
  const reply = (id: string, text = 'Hi') => ({ id, name: `Name ${id}`, text, accountId: null });
  const s = new SettingsStore(path);
  const quickReplies = [reply('1'), reply('2'), reply('3')];
  s.set({ quickReplies });
  const next = [reply('3'), reply('1', 'New')];
  expect(s.set({ quickReplies: next, shown: { quickReplies } }).quickReplies).toEqual(next);
  expect(JSON.stringify(new SettingsStore(path).get())).not.toContain('shown');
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
