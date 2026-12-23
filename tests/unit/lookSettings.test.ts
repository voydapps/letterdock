// The settings of the 0.9 look must pass the real schema of the main process, or they would never be saved.
import { describe, expect, it } from 'vitest';
import { schemas } from '../../src/main/ipcSchemas';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/main/settings';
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
