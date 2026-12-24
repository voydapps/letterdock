// settings.json could not be read at the start and can be read now: every part that works with a copy gets the real one.
import type { AppSettings } from '../shared/ipc';
import type { SettingsStore } from './settings';

export interface ArrivedDeps {
  settings: Pick<SettingsStore, 'get'>;
  setTheme: (theme: AppSettings['theme']) => void;
  imageCache: { setMaxBytes(n: number): void; setMaxAgeDays(days: number): void; trim(): Promise<void> };
  engine: { request(channel: 'engine.settings', settings: AppSettings): Promise<unknown> };
  log: { warn(o: object, message: string): void };
  /** The log level, the badge and all windows. */
  changed: () => void;
}

export async function settingsArrived(d: ArrivedDeps): Promise<void> {
  const s = d.settings.get();
  d.setTheme(s.theme);
  d.imageCache.setMaxBytes(s.imageCacheMaxMb * 1024 * 1024);
  d.imageCache.setMaxAgeDays(s.imageCacheMaxAgeDays);
  void d.imageCache.trim().catch((e) => d.log.warn({ err: String(e) }, 'trimming the image cache failed'));
  d.changed();
  // (An engine that is starting gets them with its start.)
  await d.engine.request('engine.settings', s).catch((e) => d.log.warn({ err: String(e) }, 'the engine did not take the settings'));
}
