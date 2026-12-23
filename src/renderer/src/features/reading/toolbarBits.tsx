// Parts shared by the reading toolbars of a message and of a conversation (DESIGN-SPEC 0.8 C7).
import type { KeyboardEvent as RKE } from 'react';
import { Icon } from '../../components/Icon';
import { useList } from '../../store/list';

/** Below this width Move, Snooze, Flag and Read live in "More" (the CSS hides their buttons). */
export const TOOLBAR_FOLDS_BELOW = 480;
/** The same for a draft, whose row also has "Edit draft". */
export const DRAFT_TOOLBAR_FOLDS_BELOW = 560;

/** True when the toolbar of this button is too narrow to show the folded buttons. */
export function toolbarFolded(el: Element): boolean {
  const row = el.closest<HTMLElement>('.rtool-in');
  const w = row?.clientWidth ?? 0;
  return w > 0 && w < (row!.classList.contains('draft') ? DRAFT_TOOLBAR_FOLDS_BELOW : TOOLBAR_FOLDS_BELOW);
}

/** Delete comes first and always shows its word. It acts on the open mail, not on ticked rows. */
export function DeleteButton({
  name,
  disabled,
  onClick,
}: {
  name: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const ticking = useList((s) => s.boxMode && s.selectedIds.length > 0);
  return (
    <button
      type="button"
      className="tbtn"
      title={ticking ? 'Delete this open message' : 'Delete (Delete)'}
      aria-label={name}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name="trash" size={20} />
      <span className="lbl keep">Delete</span>
    </button>
  );
}

/** Left, Right, Home and End move between the buttons of a toolbar. */
export function toolbarKeys(e: RKE<HTMLElement>): void {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button')].filter(
    (b) => !b.disabled && getComputedStyle(b).display !== 'none',
  );
  const at = buttons.indexOf(e.target as HTMLButtonElement);
  if (at < 0 || buttons.length === 0) return;
  e.preventDefault();
  const to =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? buttons.length - 1
        : (at + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
  buttons[to]!.focus();
}
