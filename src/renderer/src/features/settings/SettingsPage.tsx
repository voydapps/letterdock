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

export function SettingsPage() {
  const section = useUi((s) => s.settingsSection);
  const accountId = useUi((s) => s.settingsAccountId);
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
      <div className="scont">
        <div className={`sin ${section === 'rules' ? 'wide' : ''}`}>
          {section === 'accounts' ? (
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
