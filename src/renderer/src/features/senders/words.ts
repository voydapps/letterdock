// Short texts and numbers shared by the clean-up dialogs and the Senders page.
import type {
  SenderChoiceDays,
  SenderChoiceMode,
  SenderChoiceValue,
  SenderPeriod,
  SenderRow,
} from '../../../../shared/ipc';

export const num = (n: number) => n.toLocaleString('en-US');

/** "1 sender", "12 senders" */
export const senders = (n: number) => `${num(n)} ${n === 1 ? 'sender' : 'senders'}`;

export const people = (n: number) => `${num(n)} ${n === 1 ? 'person' : 'people'}`;

export const day = (ms: number, year = true) =>
  new Date(ms).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(year ? { year: 'numeric' } : {}),
  });

export const periodWords: Record<SenderPeriod, string> = {
  '30': 'last 30 days',
  '90': 'last 90 days',
  all: 'all mail',
};

/** The choices of "New mail from this sender". */
export type ChoiceKey = 'none' | 'trash' | 'newest' | '3' | '7' | '30';

export const CHOICES: { key: Exclude<ChoiceKey, 'none'>; label: string }[] = [
  { key: 'trash', label: 'Always move to Trash' },
  { key: 'newest', label: 'Keep only the newest' },
  { key: '3', label: 'Move to Trash after 3 days' },
  { key: '7', label: 'Move to Trash after 7 days' },
  { key: '30', label: 'Move to Trash after 30 days' },
];

export function choiceKey(
  c: { mode: SenderChoiceMode; days: SenderChoiceDays | null } | null,
): ChoiceKey {
  if (!c) return 'none';
  return c.mode === 'age' ? (String(c.days ?? 7) as ChoiceKey) : c.mode;
}

export function choiceValue(key: ChoiceKey): SenderChoiceValue | null {
  if (key === 'none') return null;
  if (key === 'trash' || key === 'newest') return { mode: key };
  return { mode: 'age', days: Number(key) as SenderChoiceDays };
}

/** The "New mail" column. */
export function choiceShort(c: { mode: SenderChoiceMode; days: SenderChoiceDays | null }): string {
  return c.mode === 'trash'
    ? 'Always move to Trash'
    : c.mode === 'newest'
      ? 'Keep newest'
      : `After ${c.days ?? 7} days`;
}

/** After "Also: ": what the choice does. */
export function alsoWords(key: ChoiceKey): string {
  if (key === 'trash') return 'new mail from them will go to Trash';
  if (key === 'newest') return 'only their newest mail will stay';
  if (key === 'none') return 'the choice for new mail is removed';
  return `new mail from them will go to Trash after ${key} days`;
}

/**
 * How many of this sender's messages can move, for the period of the page. `toCleanInPeriod` comes
 * from the engine; without it only "All" is known (`toClean` is all mail). Null: not known.
 */
export function movableOf(
  row: SenderRow & { toCleanInPeriod?: number },
  period: SenderPeriod,
): number | null {
  return row.toCleanInPeriod ?? (period === 'all' ? row.toClean : null);
}
