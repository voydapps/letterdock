// @vitest-environment node
// The settings of the 0.9 look must pass the real schema of the main process, or they would never be saved.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { schemas } from '../../src/main/ipcSchemas';
import { DEFAULT_SETTINGS, SettingsStore, mergeSettings } from '../../src/main/settings';
import { accentHex } from '../../src/main/windowsTheme';
import { accentVars } from '../../src/renderer/src/lib/accent';
import { MAIL_TEXT_SIZES } from '../../src/shared/ipc';

const save = (patch: unknown) => schemas['settings.set'].safeParse(patch).success;

describe('mail text size setting', () => {
  it('accepts exactly the five sizes and keeps them', () => {
    expect(DEFAULT_SETTINGS.mailTextSize).toBe(14);
    for (const n of MAIL_TEXT_SIZES) {
      expect(save({ mailTextSize: n })).toBe(true);
      expect(mergeSettings({ mailTextSize: n }).mailTextSize).toBe(n);
    }
    for (const n of [13, 0, 22, '16']) expect(save({ mailTextSize: n })).toBe(false);
    expect(mergeSettings({ mailTextSize: 13 as never }).mailTextSize).toBe(14);
  });
});

describe('Windows accent colour setting', () => {
  it('passes the schema, is off at first and never stores the colour itself', () => {
    expect(DEFAULT_SETTINGS.useWindowsAccent).toBe(false);
    expect(save({ useWindowsAccent: true })).toBe(true);
    expect(mergeSettings({ useWindowsAccent: true }).useWindowsAccent).toBe(true);
    expect(mergeSettings({ windowsAccent: '#ff0000' }).windowsAccent).toBeUndefined();
  });

  it('sends the colour only while the setting is on', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ld-accent-'));
    try {
      const store = new SettingsStore(join(dir, 'settings.json'));
      store.accent = () => accentHex('8E24AAFF');
      expect(store.get().windowsAccent).toBeUndefined();
      expect(store.set({ useWindowsAccent: true }).windowsAccent).toBe('#8e24aa');
      expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain('windowsAccent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(accentHex('nonsense')).toBeUndefined();
  });
});

describe('which accent colours are used', () => {
  it('takes purple in light, keeps blue for yellow in light', () => {
    expect(accentVars('#8e24aa', false)?.['--on-accent']).toBe('#ffffff');
    expect(accentVars('#ffd600', false)).toBeNull();
    // Each theme is checked by itself.
    expect(accentVars('#ffd600', true)?.['--on-accent']).toBe('#0b0b0b');
    expect(accentVars('#0f3d91', true)).toBeNull();
  });
});
