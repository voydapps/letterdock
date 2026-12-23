// Colors of one open mail in the dark theme (DESIGN-SPEC 3.6.1 E, 0.9 D3). Memory only: nothing is remembered.
import { useState } from 'react';

export interface ColorInfo {
  dark: boolean;
  kind: 'simple' | 'designed';
}

export interface ColorToggle {
  label: string;
  icon: 'sun' | 'moon';
  run: () => void;
  /** Designed mail also has the button above the mail; Simple mail only the "..." entry. */
  button: boolean;
}

export function useColorChoice() {
  const [colorOverride, setColorOverride] = useState<'original' | 'dark' | null>(null);
  const [autoFallback, setAutoFallback] = useState(false);
  const [info, setColorInfo] = useState<ColorInfo | null>(null);
  const toggle: ColorToggle | null = info
    ? {
        label: info.dark ? 'Show original colors' : 'Show in dark mode',
        icon: info.dark ? 'sun' : 'moon',
        // Simple mail goes back by clearing the choice: 'dark' would run the Designed transform.
        run: () => setColorOverride(info.dark ? 'original' : info.kind === 'simple' ? null : 'dark'),
        button: info.kind === 'designed',
      }
    : null;
  return { colorOverride, autoFallback, setAutoFallback, setColorInfo, toggle };
}
