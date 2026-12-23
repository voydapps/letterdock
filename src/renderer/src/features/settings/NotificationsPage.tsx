import { useEffect, useState } from 'react';
import { AccountAvatar, Button, Checkbox } from '../../components/ui';
import { useApp } from '../../store/app';
import { useAccountColor } from '../../lib/hooks';
import { badgeOf } from '../../lib/format';
import { asAppError, call } from '../../lib/api';
import { toast, toastError } from '../../store/toasts';
import { useSetting } from './common';

// ---------- Notifications ----------
export function Notifications() {
  const settings = useApp((s) => s.settings);
  const accounts = useApp((s) => s.accounts);
  const colorOf = useAccountColor();
  const set = useSetting();
  const [testBusy, setTestBusy] = useState(false);
  useEffect(() => {
    if (!testBusy) return;
    const t = window.setTimeout(() => setTestBusy(false), 2000);
    return () => window.clearTimeout(t);
  }, [testBusy]);
  if (!settings) return null;
  const n = settings.notifications;
  const toggleAccount = (id: string, notify: boolean) => {
    const rest = n.mutedAccountIds.filter((x) => x !== id);
    void set({ notifications: { ...n, mutedAccountIds: notify ? rest : [...rest, id] } });
  };
  return (
    <>
      <h1>Notifications</h1>
      <Checkbox checked={n.enabled} label="Show a notification for new mail" onChange={(v) => void set({ notifications: { ...n, enabled: v } })} />
      <div className="indent">
        <Checkbox checked={n.showPreview} disabled={!n.enabled} label="Show the sender and subject" onChange={(v) => void set({ notifications: { ...n, showPreview: v } })} />
        <Checkbox checked={n.sound} disabled={!n.enabled} label="Play a sound" onChange={(v) => void set({ notifications: { ...n, sound: v } })} />
        <Checkbox
          checked={settings.notifyActions}
          disabled={!n.enabled}
          label="Show action buttons on notifications"
          onChange={(v) => void set({ notifyActions: v })}
        />
        <p className="hint rad-hint">Mark as read, Archive and Delete. Only on notifications for one message.</p>
        <Checkbox
          checked={settings.notifySnoozeReturn}
          disabled={!n.enabled}
          label="Notify when snoozed mail comes back"
          onChange={(v) => void set({ notifySnoozeReturn: v })}
        />
      </div>
      <Checkbox
        checked={settings.badgeTaskbar}
        label="Show the unread count on the taskbar icon"
        onChange={(v) => void set({ badgeTaskbar: v })}
      />
      <p className="hint rad-hint">
        A red number on the Letterdock button. Windows can hide it: Settings &gt; Personalization &gt; Taskbar &gt;
        Taskbar behaviors &gt; Show badges on taskbar apps.
      </p>
      <Checkbox
        checked={settings.badgeTray}
        label="Show a dot on the tray icon when there is unread mail"
        onChange={(v) => void set({ badgeTray: v })}
      />
      <p className="hint rad-hint">A small red dot on the Letterdock icon in the notification area.</p>
      <div style={{ marginTop: 12 }}>
        <Button
          disabled={testBusy}
          onClick={() => {
            setTestBusy(true);
            call('notifications.test')
              .then(() => toast('Test notification sent.'))
              .catch((e) => toastError(asAppError(e).message));
          }}
        >
          Show a test notification
        </Button>
        <p className="hint rad-hint">See how notifications look. The buttons on the test do nothing.</p>
      </div>
      {accounts.length > 0 ? (
        <>
          <h2 id="h-notify-acc">NOTIFY FOR THESE ACCOUNTS</h2>
          <div className="mute-list" role="group" aria-labelledby="h-notify-acc">
            {accounts.map((a) => (
              <Checkbox
                key={a.id}
                checked={!n.mutedAccountIds.includes(a.id)}
                disabled={!n.enabled}
                label={
                  <span className="acc-lbl">
                    <AccountAvatar color={colorOf(a.id)} letter={badgeOf(a)} />
                    {a.displayName}
                    <span className="hint">{a.email}</span>
                  </span>
                }
                onChange={(v) => toggleAccount(a.id, v)}
              />
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}
