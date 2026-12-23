// "Use Windows accent colour" (DESIGN-SPEC 0.9 I2): the colour is used only where it can be read.
import { contrastRatio } from './colors';

const SURFACE = { light: '#ffffff', dark: '#2b2b2b' };
const ON = ['#ffffff', '#0b0b0b'];
export const ACCENT_VARS = ['--accent', '--accent-h', '--accent-p', '--on-accent', '--ring-o', '--accent-sub', '--sel'] as const;

/** `share` of colour `a` over `b`, both '#rrggbb' (the same as CSS color-mix in srgb). */
export function mix(a: string, b: string, share: number): string {
  const part = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2].map((i) => Math.round(part(a, i) * share + part(b, i) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The colours to set for this accent in this theme, or null when it cannot be read: it needs 4.5:1 against
 * the surface, against the selected background it makes, and against the text of a button.
 */
export function accentVars(accent: string, dark: boolean): Record<(typeof ACCENT_VARS)[number], string> | null {
  const surface = dark ? SURFACE.dark : SURFACE.light;
  const on = contrastRatio(accent, ON[0]!) >= contrastRatio(accent, ON[1]!) ? ON[0]! : ON[1]!;
  if (contrastRatio(accent, surface) < 4.5 || contrastRatio(accent, mix(accent, surface, 0.16)) < 4.5) return null;
  if (contrastRatio(accent, on) < 4.5) return null;
  // Hover and pressed move away from the button text, so it only gets easier to read.
  const away = on === ON[0] ? '#000000' : '#ffffff';
  return {
    '--accent': accent,
    '--accent-h': mix(away, accent, 0.12),
    '--accent-p': mix(away, accent, 0.28),
    '--on-accent': on,
    '--ring-o': accent,
    '--accent-sub': `color-mix(in srgb, ${accent} 12%, ${surface})`,
    '--sel': `color-mix(in srgb, ${accent} 16%, ${surface})`,
  };
}
