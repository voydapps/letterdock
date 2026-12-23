import { useEffect, type KeyboardEvent } from 'react';
import { useUi, type SettingsSection } from '../../store/ui';
import { searchSettings, type SettingEntry } from './settingsIndex';

/** What the Settings page shows while the search field has text. */
export function SearchResults({
  query,
  pageName,
  onChoose,
  onClear,
}: {
  query: string;
  pageName: (section: SettingsSection) => string;
  onChoose: (e: SettingEntry) => void;
  onClear: () => void;
}) {
  const found = searchSettings(query, pageName);
  // Up and Down move between the results; above the first one is the search field.
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const i = rows.indexOf(document.activeElement as HTMLButtonElement) + (e.key === 'ArrowDown' ? 1 : -1);
    if (i < 0) document.querySelector<HTMLInputElement>('.ssearch')?.focus();
    else rows[Math.min(i, rows.length - 1)]?.focus();
  };
  return (
    <>
      <h1>Search results</h1>
      <p className="scount" aria-live="polite">
        {found.length === 0 ? `No setting matches "${query.trim()}".` : `${found.length} ${found.length === 1 ? 'setting' : 'settings'} found`}
      </p>
      {found.length === 0 ? (
        <button type="button" className="link" onClick={onClear}>
          Clear search
        </button>
      ) : (
        <ul className="sresults" onKeyDown={onKeyDown}>
          {found.map((e) => (
            <li key={e.id}>
              <button type="button" className="sresult inset-focus" onClick={() => onChoose(e)}>
                <b>{e.title}</b>
                <span>{pageName(e.section)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export interface Jump {
  id: string;
}

const FOCUSABLE = 'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex="0"]';

/**
 * Scrolls to the chosen setting, focuses its control and marks it for 1.5 seconds. Some pages fill in a
 * moment later (quick replies load on demand), so it looks again for a short time.
 */
export function useJumpToSetting(jump: Jump | null): void {
  const section = useUi((s) => s.settingsSection);
  useEffect(() => {
    if (!jump) return;
    let tries = 0;
    let timer = 0;
    let marked: HTMLElement | null = null;
    const look = () => {
      const el = document.querySelector<HTMLElement>(`.scont [data-setting="${jump.id}"]`);
      const control = el?.querySelector<HTMLElement>('input[type="radio"]:checked:not([disabled])') ?? el?.querySelector<HTMLElement>(FOCUSABLE);
      // A control that is switched off (dark mode mail in the light theme) is there: do not wait for it.
      if (!el?.querySelector('input, select, textarea, button, a[href]') && ++tries < 20) {
        timer = window.setTimeout(look, 40);
        return;
      }
      if (!el) return;
      const tall = el.offsetHeight > (el.closest('.scont')?.clientHeight ?? 0);
      el.scrollIntoView?.({ block: tall ? 'start' : 'center' });
      const target = control ?? el;
      if (!control) el.tabIndex = -1;
      target.focus({ preventScroll: true });
      el.classList.add('found');
      marked = el;
      timer = window.setTimeout(() => el.classList.remove('found'), 1500);
    };
    look();
    return () => {
      window.clearTimeout(timer);
      marked?.classList.remove('found');
    };
    // The page under the results changes with the section.
  }, [jump, section]);
}
