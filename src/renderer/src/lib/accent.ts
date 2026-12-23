// "Use Windows accent color" (DESIGN-SPEC 0.9 I2): the hue is kept, and only its lightness moves until it can be read.
import { contrastRatio } from './colors';

const SURFACE = { light: '#ffffff', dark: '#2b2b2b' };
/** --t3 of app.css: the quietest text that sits on a selected row. */
const GREY = { light: '#6b6b6b', dark: '#adadad' };
const ON = ['#ffffff', '#0b0b0b'];
export const ACCENT_VARS = ['--accent', '--accent-h', '--accent-p', '--on-accent', '--ring-o', '--accent-sub', '--sel'] as const;

/** `share` of colour `a` over `b`, both '#rrggbb' (the same as CSS color-mix in srgb). */
export function mix(a: string, b: string, share: number): string {
  const part = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2].map((i) => Math.round(part(a, i) * share + part(b, i) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
}

// ---------- OKLCH: lightness, chroma, hue; changing L alone keeps the color's character ----------
type Lch = [number, number, number];

const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gamma = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

export function toOklch(hex: string): Lch {
  const [r, g, b] = [1, 3, 5].map((i) => linear(parseInt(hex.slice(i, i + 2), 16) / 255)) as Lch;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(A, B), Math.atan2(B, A)];
}

function rgbOf([L, C, h]: Lch): number[] {
  const A = C * Math.cos(h);
  const B = C * Math.sin(h);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** '#rrggbb' for this lightness; a color the screen cannot show loses some chroma, not its hue. */
export function fromOklch([L, C, h]: Lch): string {
  const light = Math.min(1, Math.max(0, L));
  let chroma = C;
  let rgb = rgbOf([light, chroma, h]);
  while (chroma > 0.001 && rgb.some((v) => v < -0.0005 || v > 1.0005)) {
    chroma *= 0.97;
    rgb = rgbOf([light, chroma, h]);
  }
  return `#${rgb.map((v) => Math.round(gamma(Math.min(1, Math.max(0, v))) * 255).toString(16).padStart(2, '0')).join('')}`;
}

/** Grey, black or white: there is no hue to keep. */
export const isGrey = (accent: string): boolean => toOklch(accent)[1] < MIN_CHROMA;

/** Below this chroma a color is grey, black or white: there is no hue to keep. */
const MIN_CHROMA = 0.03;
const STEP = 0.005;

const textOn = (color: string): string => (contrastRatio(color, ON[0]!) >= contrastRatio(color, ON[1]!) ? ON[0]! : ON[1]!);

/** 4.5:1 against the surface, against the selected background it makes, and against the text of a button. */
export function readable(color: string, surface: string): boolean {
  return contrastRatio(color, surface) >= 4.5 && contrastRatio(color, mix(color, surface, 0.16)) >= 4.5 && contrastRatio(color, textOn(color)) >= 4.5;
}

/**
 * The colors to set for this accent in this theme: darker steps in the light theme and lighter ones in the dark
 * theme until it can be read. Null for grey, black and white, or when no step is readable.
 */
export function accentVars(accent: string, dark: boolean): Record<(typeof ACCENT_VARS)[number], string> | null {
  const surface = dark ? SURFACE.dark : SURFACE.light;
  const [l0, chroma, hue] = toOklch(accent);
  if (chroma < MIN_CHROMA) return null;
  const dir = dark ? 1 : -1;
  let color = accent.toLowerCase();
  let l = l0;
  while (!readable(color, surface)) {
    l += dir * STEP;
    if (l < 0 || l > 1) return null;
    color = fromOklch([l, chroma, hue]);
  }
  const on = textOn(color);
  // Hover and pressed move away from the button text, so it only gets easier to read.
  const away = on === ON[0] ? -1 : 1;
  // The grey second lines of a selected row must stay readable too: a strong color tints less.
  const grey = dark ? GREY.dark : GREY.light;
  let share = 16;
  while (share > 6 && contrastRatio(grey, mix(color, surface, share / 100)) < 4.5) share--;
  return {
    '--accent': color,
    '--accent-h': fromOklch([l + away * 0.05, chroma, hue]),
    '--accent-p': fromOklch([l + away * 0.1, chroma, hue]),
    '--on-accent': on,
    '--ring-o': color,
    '--accent-sub': `color-mix(in srgb, ${color} ${Math.min(12, share)}%, ${surface})`,
    '--sel': `color-mix(in srgb, ${color} ${share}%, ${surface})`,
  };
}
