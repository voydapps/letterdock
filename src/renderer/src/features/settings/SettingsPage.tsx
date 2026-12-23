import { Icon } from '../../components/Icon';
import { useUi, type SettingsSection } from '../../store/ui';
import { RulesPage } from '../rules/RulesPage';
import { MailSettings } from './MailPage';
import { AccountsList, AccountSettings } from './AccountsPages';
import { General } from './GeneralPage';
import { Shortcuts } from './ShortcutsPage';
import { Appearance } from './AppearancePage';
import { Notifications } from './NotificationsPage';
import { Advanced } from './AdvancedPage';
import { About } from './AboutPage';

const NAV: [SettingsSection, string][] = [
  ['accounts', 'Accounts'],
  ['general', 'General'],
  ['appearance', 'Appearance'],
  ['mail', 'Mail'],
  ['rules', 'Rules'],
  ['notifications', 'Notifications'],
  ['keys', 'Advanced'],
  ['shortcuts', 'Shortcuts'],
  ['about', 'About'],
];

export function SettingsPage() {
  const section = useUi((s) => s.settingsSection);
  const accountId = useUi((s) => s.settingsAccountId);
  return (
    <div className="sbody">
      <nav className="snav" aria-label="Settings">
        <button type="button" className="srow inset-focus" style={{ marginBottom: 8 }} onClick={() => useUi.getState().closeSettings()}>
          <Icon name="back" />
          <span className="nm">Back to mail</span>
        </button>
        {NAV.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`srow inset-focus ${id === section ? 'sel' : ''}`}
            aria-current={id === section ? 'page' : undefined}
            onClick={() => useUi.getState().openSettings(id, null)}
          >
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
          ) : section === 'mail' ? (
            <MailSettings />
          ) : section === 'rules' ? (
            <RulesPage />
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
