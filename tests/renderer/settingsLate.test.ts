// @vitest-environment jsdom
// settings.json was in use at the start, so this window shows the defaults, and the user changes settings at once: the
// real store of the window on one side, the real settings file on the other.
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schemas } from '../../src/main/ipcSchemas';
import { SettingsStore } from '../../src/main/settings';
import { useApp } from '../../src/renderer/src/store/app';
import type { AppSettings } from '../../src/shared/ipc';

let dir: string;
let path: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  dir = mkdtempSync(join(tmpdir(), 'ld-late-'));
  path = join(dir, 'settings.json');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('every change of a window that has not got the real settings yet is merged, not only the first one', async () => {
  const stored = {
    notifications: { enabled: true, mutedAccountIds: ['a', 'b'], showPreview: false, sound: false },
    snoozeTimes: { morning: '07:00', evening: '20:00', weekendMorning: '09:00' },
    recentCommands: ['old'],
  };
  for (const readBy of ['the first change', 'the clock'] as const) {
    new SettingsStore(path).set(stored);
    const locked = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    });
    const s = new SettingsStore(path);
    // The window: what it shows, and what it sends (as in the renderer's store). It hears nothing in between.
    let shown = s.get();
    const calls: Promise<AppSettings>[] = [];
    const queue: (() => void)[] = [];
    Object.assign(window, { api: { invoke: (channel: string, req: never) => {
      expect(channel).toBe('settings.set');
      expect(schemas['settings.set'].safeParse(req).success).toBe(true);
      const p = new Promise<AppSettings>((resolve) => queue.push(() => resolve(s.set(req))));
      calls.push(p);
      return p;
    } } });
    useApp.setState({ settings: shown });
    const change = (patch: (now: AppSettings) => Partial<AppSettings>) => {
      shown = useApp.getState().settings!;
      return useApp.getState().updateSettings(patch(shown)).catch(() => undefined);
    };
    const done = [
      change((n) => ({ notifications: { ...n.notifications, mutedAccountIds: [...n.notifications.mutedAccountIds, 'c'] } })),
      change((n) => ({ notifications: { ...n.notifications, enabled: false } })),
      change((n) => ({ snoozeTimes: { ...n.snoozeTimes, evening: '19:00' } })),
      change((n) => ({ snoozeTimes: { ...n.snoozeTimes, morning: '06:00' } })),
      change((n) => ({ notifications: { ...n.notifications, mutedAccountIds: [...n.notifications.mutedAccountIds, 'd'] } })),
      change((n) => ({ notifications: { ...n.notifications, mutedAccountIds: n.notifications.mutedAccountIds.filter((x) => x !== 'c') } })),
      change((n) => ({ recentCommands: ['new', ...n.recentCommands] })),
      change(() => ({ theme: 'light' })),
    ];
    locked.mockRestore();
    if (readBy === 'the clock') {
      vi.advanceTimersByTime(1500);
      s.get();
      expect(s.known).toBe(true);
    }
    for (const run of queue) run();
    await Promise.all([...calls, ...done]);
    expect(new SettingsStore(path).get()).toMatchObject({
      notifications: { enabled: false, mutedAccountIds: ['a', 'b', 'd'], showPreview: false, sound: false },
      snoozeTimes: { morning: '06:00', evening: '19:00', weekendMorning: '09:00' },
      recentCommands: ['new', 'old'],
      theme: 'light',
    });
  }
});
