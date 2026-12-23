// One tip in the empty reading pane, the next one at each app start (DESIGN-SPEC 0.9 I1).
import type { ShortcutPreset } from '../../lib/shortcuts';

export const tips = (preset: ShortcutPreset): string[] => [
  `Press ${preset === 'gmail' ? 'C' : 'Ctrl+N'} to write a new message.`,
  'Press Ctrl+K to find any command.',
  'Hold Shift and click to select many messages.',
  'Right-click a message to snooze, pin or mute it.',
  'Double-click a message to open it in its own window.',
  'Settings, Rules can sort new mail for you.',
];

const KEY = 'letterdock.tip';
let current: number | null = null;

/** Which tip this run of the window shows. Counted once, then kept. */
export function tipOfThisStart(): number {
  if (current === null) {
    const last = Number.parseInt(localStorage.getItem(KEY) ?? '', 10);
    current = Number.isInteger(last) ? (last + 1) % tips('outlook').length : 0;
    localStorage.setItem(KEY, String(current));
  }
  return current;
}
