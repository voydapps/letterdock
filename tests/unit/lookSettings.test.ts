// @vitest-environment node
// The settings of the 0.9 look must pass the real schema of the main process, or they would never be saved.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { schemas } from '../../src/main/ipcSchemas';
import { DEFAULT_SETTINGS, SettingsStore, mergeSettings } from '../../src/main/settings';
import { accentHex } from '../../src/main/windowsTheme';
import { accentVars, mix, readable, toOklch } from '../../src/renderer/src/lib/accent';
import { contrastRatio } from '../../src/renderer/src/lib/colors';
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

describe('the Windows accent color', () => {
  // Windows' own picks, and yellow.
  const PICKS = ['#0078d4', '#0067c0', '#8e24aa', '#e81123', '#107c10', '#ff8c00', '#744da9', '#0063b1', '#ffb900', '#00b294', '#d13438', '#018574', '#da3b01', '#c239b3', '#ffd600'];

  it('keeps the hue and becomes readable in both themes, with its hover, pressed and button text', () => {
    for (const hex of PICKS) {
      for (const dark of [false, true]) {
        const vars = accentVars(hex, dark);
        expect(vars, hex).not.toBeNull();
        const surface = dark ? '#2b2b2b' : '#ffffff';
        const accent = vars!['--accent'];
        expect(readable(accent, surface), `${hex} ${dark}`).toBe(true);
        for (const v of ['--accent', '--accent-h', '--accent-p'] as const) expect(contrastRatio(vars![v], vars!['--on-accent']), `${hex} ${v}`).toBeGreaterThanOrEqual(4.5);
        const share = Number(/ (\d+)%/.exec(vars!['--sel'])![1]) / 100;
        expect(contrastRatio(dark ? '#adadad' : '#6b6b6b', mix(accent, surface, share)), `${hex} grey on selection`).toBeGreaterThanOrEqual(4.5);
        const turn = Math.abs(toOklch(accent)[2] - toOklch(hex)[2]);
        expect(Math.min(turn, 2 * Math.PI - turn), hex).toBeLessThan(0.1);
        // Darker in the light theme, lighter in the dark theme, never the other way.
        expect((toOklch(accent)[0] - toOklch(hex)[0]) * (dark ? 1 : -1), hex).toBeGreaterThan(-0.005);
      }
    }
  });

  it('leaves a color that already reads as it is, and keeps the app blue for grey, black and white', () => {
    expect(accentVars('#8e24aa', false)?.['--accent']).toBe('#8e24aa');
    for (const hex of ['#000000', '#ffffff', '#808080', '#4c4a48']) {
      expect(accentVars(hex, false), hex).toBeNull();
      expect(accentVars(hex, true), hex).toBeNull();
    }
  });
});
