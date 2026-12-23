// The list behind "Search settings" (DESIGN-SPEC 0.9 G). Written by hand, in page order. Each id is a
// data-setting on its page (tests/renderer/settingsSearch.test.ts fails if one is missing).
import type { Account } from '../../../../shared/ipc';
import type { SettingsSection } from '../../store/ui';

export interface SettingEntry {
  id: string;
  section: SettingsSection;
  title: string;
  /** Other words people may type for it. */
  keywords: string;
  /** A setting of one account: choosing it opens that account's page. */
  accountId?: string;
}

const s = (section: SettingsSection, id: string, title: string, keywords: string): SettingEntry => ({ section, id, title, keywords });

export const SETTINGS_INDEX: SettingEntry[] = [
  s('accounts', 'add-account', 'Add or change an account', 'sync server color badge remove delete folders login sign in email address mailbox'),
  s('general', 'launch-at-login', 'Start Letterdock when I sign in to Windows', 'startup boot autostart login open automatically'),
  s('general', 'start-hidden', 'Start hidden in the background', 'minimized tray startup'),
  s('general', 'close-to-tray', 'Keep running in the background when I close the window', 'tray quit exit close minimize'),
  s('general', 'default-app', 'Default email app', 'mailto links open program'),
  s('general', 'updates', 'Check for updates', 'upgrade new version automatic'),
  s('appearance', 'theme', 'Theme', 'dark light black white night mode colors'),
  s('appearance', 'accent', 'Use Windows accent color', 'colour theme blue purple highlight'),
  s('appearance', 'status-bar', 'Show status bar', 'bottom sync line footer'),
  s('appearance', 'density', 'Density', 'compact comfortable roomy row height spacing bigger smaller list'),
  s('appearance', 'account-badge', 'Always show account badge', 'letter square color list'),
  s('appearance', 'dark-mail', 'Email content in dark mode', 'white background night colors mail body'),
  s('reading', 'text-size', 'Text size of messages', 'mails font zoom bigger smaller larger letters read'),
  s('reading', 'mark-read', 'Mark a message as read', 'unread seen seconds delay'),
  s('reading', 'after-remove', 'After deleting or archiving', 'trash delete archive next message stay'),
  s('reading', 'conversations', 'Group messages into conversations', 'thread threads replies'),
  s('reading', 'cleanup-offer', 'Offer to clean up a sender', 'cleanup delete newsletters junk'),
  s('reading', 'snooze-times', 'Snooze times', 'later remind morning evening weekend clock'),
  s('writing', 'undo-send', 'Time to undo a sent message', 'undo send delay cancel wait'),
  s('writing', 'cc-bcc', 'Always show Cc and Bcc', 'copy hidden recipients'),
  s('writing', 'compose-window', 'Remember the size and position of the new mail window', 'compose new message window place'),
  s('writing', 'suggestions', 'Suggest addresses from all my accounts', 'autocomplete contacts recipients to'),
  s('writing', 'quick-replies', 'Quick replies', 'templates canned answers snippets text reuse'),
  s('privacy', 'remote-images', 'Remote images', 'pictures photos load block tracking tracker'),
  s('privacy', 'allowed-senders', 'Allowed senders', 'pictures images always load trusted'),
  s('privacy', 'tracker-note', 'Show a note when trackers are blocked', 'tracking pixel spy'),
  s('privacy', 'unsubscribe-history', 'Forget my unsubscribe history', 'newsletter mailing list clear'),
  s('storage', 'mail-cache-size', 'Largest size of downloaded mail on this PC', 'disk space cache limit storage'),
  s('storage', 'prefetch', 'Download new mail in the background', 'offline days sync ahead'),
  s('storage', 'image-cache-size', 'Largest size of the image cache', 'pictures disk space limit'),
  s('storage', 'image-cache-age', 'Remove images not viewed for', 'pictures cache days old delete'),
  s('storage', 'clear-images', 'Clear image cache', 'pictures delete free disk space empty'),
  s('rules', 'rules', 'Mail rules', 'filter filters move automatically sort folder'),
  s('notifications', 'notify', 'Show a notification for new mail', 'notifications alert popup toast mute'),
  s('notifications', 'notify-preview', 'Show the sender and subject', 'notification preview private'),
  s('notifications', 'notify-sound', 'Play a sound', 'notification audio noise quiet mute'),
  s('notifications', 'notify-actions', 'Show action buttons on notifications', 'mark as read archive delete toast'),
  s('notifications', 'notify-snooze', 'Notify when snoozed mail comes back', 'snooze return reminder'),
  s('notifications', 'taskbar-count', 'Show the unread count on the taskbar icon', 'badge number red'),
  s('notifications', 'tray-dot', 'Show a dot on the tray icon when there is unread mail', 'badge red clock area'),
  s('notifications', 'test-notification', 'Show a test notification', 'try alert'),
  s('notifications', 'notify-accounts', 'Notify for these accounts', 'notification mute account'),
  s('shortcuts', 'key-style', 'Keyboard shortcuts', 'keys hotkeys gmail outlook'),
  s('keys', 'microsoft-key', 'Microsoft sign-in key', 'application client id oauth outlook'),
  s('keys', 'tenant', 'Tenant', 'microsoft work account organization oauth'),
  s('keys', 'verbose-logs', 'Write detailed logs', 'troubleshooting debug problem log'),
  s('keys', 'log-folder', 'Open log folder', 'logs troubleshooting debug files'),
  s('about', 'version', 'Version and data file', 'about database location path electron'),
];

/**
 * Signature, password and name exist once per account. With several accounts each result names its account.
 * An account that signs in with Microsoft has no password here.
 */
export function accountEntries(accounts: Account[]): SettingEntry[] {
  return accounts.flatMap((a) => {
    const of = accounts.length > 1 ? ` (${a.displayName || a.email})` : '';
    const entry = (id: string, title: string, keywords: string): SettingEntry => ({
      ...s('accounts', id, title + of, `${keywords} ${a.email}`),
      accountId: a.id,
    });
    return [
      entry('account-name', 'Account name', 'rename title'),
      entry('signature', 'Signature', 'footer sign end of mail'),
      ...(a.authType === 'oauth2' ? [] : [entry('password', 'Change password', 'login sign in app password')]),
    ];
  });
}

/**
 * Every typed word must be part of the name, the page name or the keywords. Entries whose name has all the
 * words come first; the rest keep page order.
 */
export function searchSettings(query: string, pageName: (section: SettingsSection) => string, accounts: Account[] = []): SettingEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const found = [...accountEntries(accounts), ...SETTINGS_INDEX].filter((e) => has(`${e.title} ${pageName(e.section)} ${e.keywords}`));
  return [...found.filter((e) => has(e.title)), ...found.filter((e) => !has(e.title))];
}
