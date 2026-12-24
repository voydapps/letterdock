import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon, type IconName } from '../../components/Icon';
import { useUi, type SettingsSection } from '../../store/ui';
import { RulesPage } from '../rules/RulesPage';
import { Reading } from './ReadingPage';
import { Writing } from './WritingPage';
import { Privacy } from './PrivacySection';
import { Storage } from './StorageSections';
import { AccountsList, AccountSettings } from './AccountsPages';
import { General } from './GeneralPage';
import { Shortcuts } from './ShortcutsPage';
import { Appearance } from './AppearancePage';
import { Notifications } from './NotificationsPage';
import { Advanced } from './AdvancedPage';
import { About } from './AboutPage';
import { SearchResults, useJumpToSetting, type Jump } from './SearchResults';
import type { SettingEntry } from './settingsIndex';

export const NAV: [SettingsSection, string, IconName][] = [
  ['accounts', 'Accounts', 'person'],
  ['general', 'General', 'gear'],
  ['appearance', 'Appearance', 'sun'],
  ['reading', 'Reading', 'mail-open'],
  ['writing', 'Writing', 'pencil'],
  ['privacy', 'Privacy', 'shield'],
  ['storage', 'Storage', 'download'],
  ['rules', 'Rules', 'rules'],
  ['notifications', 'Notifications', 'alarm'],
  ['shortcuts', 'Shortcuts', 'command'],
  ['keys', 'Advanced', 'key'],
  ['about', 'About', 'info'],
];

const pageName = (section: SettingsSection) => NAV.find(([id]) => id === section)?.[1] ?? '';

export function SettingsPage() {
  const section = useUi((s) => s.settingsSection);
  const accountId = useUi((s) => s.settingsAccountId);
  const query = useUi((s) => s.settingsQuery);
  const searching = query.trim() !== '';
  const field = useRef<HTMLInputElement>(null);
  const [jump, setJump] = useState<Jump | null>(null);
  useJumpToSetting(jump);
  const setQuery = (settingsQuery: string) => {
    setJump(null);
    useUi.getState().set({ settingsQuery });
  };
  const focusAsked = useUi((s) => s.focusSettings);
  useEffect(() => {
    if (!focusAsked) return;
    field.current?.focus();
    useUi.getState().set({ focusSettings: false });
  }, [focusAsked]);
  // Ctrl+F goes to the search field (Settings has no Forward).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || !e.ctrlKey || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f') return;
      if (document.querySelector('.modal')) return;
      e.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const clear = () => {
    setQuery('');
    field.current?.focus();
  };
  const choose = (entry: SettingEntry) => {
    useUi.getState().openSettings(entry.section, entry.accountId ?? null);
    setJump({ id: entry.id });
  };
  // Esc empties the field; on an empty field it leaves Settings, as Esc does elsewhere on this page.
  const onFieldKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (query) clear();
      else useUi.getState().closeSettings();
    } else if (e.key === 'ArrowDown' || (e.key === 'Enter' && searching)) {
      const first = document.querySelector<HTMLButtonElement>('.sresult');
      if (!first) return;
      e.preventDefault();
      if (e.key === 'Enter') first.click();
      else first.focus();
    }
  };
  return (
    <div className="sbody">
      <nav className="snav" aria-label="Settings">
        <button type="button" className="srow inset-focus sback" onClick={() => useUi.getState().closeSettings()}>
          <Icon name="back" />
          <span className="nm">Back to mail</span>
        </button>
        {/* Under 600px the list of pages is this box. */}
        <select
          className="inp spage"
          aria-label="Settings page"
          value={section}
          onChange={(e) => useUi.getState().openSettings(e.target.value as SettingsSection, null)}
        >
          {NAV.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <input
          ref={field}
          type="search"
          className="inp ssearch"
          aria-label="Search settings"
          placeholder="Search settings"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onFieldKey}
        />
        {NAV.map(([id, label, icon]) => (
          <button
            key={id}
            type="button"
            className={`srow inset-focus ${id === section ? 'sel' : ''}`}
            aria-current={id === section ? 'page' : undefined}
            onClick={() => useUi.getState().openSettings(id, null)}
          >
            <Icon name={icon} />
            <span className="nm">{label}</span>
          </button>
        ))}
      </nav>
      <div
        className="scont"
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !searching) return;
          e.preventDefault();
          clear();
        }}
      >
        <div className={`sin ${section === 'rules' && !searching ? 'wide' : ''}`}>
          {searching ? (
            <SearchResults query={query} pageName={pageName} onChoose={choose} onClear={clear} />
          ) : section === 'accounts' ? (
            accountId ? <AccountSettings accountId={accountId} /> : <AccountsList />
          ) : section === 'general' ? (
            <General />
          ) : section === 'appearance' ? (
            <Appearance />
          ) : section === 'reading' ? (
            <Reading />
          ) : section === 'writing' ? (
            <Writing />
          ) : section === 'privacy' ? (
            <Privacy />
          ) : section === 'storage' ? (
            <Storage />
          ) : section === 'rules' ? (
            <div data-setting="rules">
              <RulesPage />
            </div>
          ) : section === 'notifications' ? (
            <Notifications />
          ) : section === 'keys' ? (
            <Advanced />
          ) : section === 'shortcuts' ? (
            <Shortcuts />
          ) : (
            <About />
          )}
        </div>
      </div>
    </div>
  );
}

export { DefaultAppRow } from './GeneralPage';
export { PasswordDialog } from './PasswordDialog';
