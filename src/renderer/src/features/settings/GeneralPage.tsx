import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/Icon';
import { Button, Checkbox } from '../../components/ui';
import { useApp } from '../../store/app';
import { call } from '../../lib/api';
import { reportActionError } from '../../store/toasts';
import { useUpdates } from '../../store/updates';
import { updateLine } from '../../lib/updateText';
import { Setting, useSetting } from './common';

// ---------- General ----------
type DefaultAppState = 'default' | 'other' | 'unknown';

/** Settings > General > Default email app (DESIGN-SPEC 3.4.1). Windows decides; we only open its page. */
export function DefaultAppRow({
  status,
  announce,
  onOpenWindowsSettings,
}: {
  status: DefaultAppState;
  /** Spoken once when the status changed to "default" while the page is open. */
  announce?: string;
  onOpenWindowsSettings: () => void;
}) {
  const text =
    status === 'default'
      ? 'Letterdock is your default email app.'
      : status === 'other'
        ? 'Letterdock is not your default email app.'
        : "We can't tell which app opens email links.";
  return (
    <div className="dapp" role="group" aria-labelledby="dapp-title">
      <div className="dt">
        <div className="dl" id="dapp-title">Default email app</div>
        <div className={`ds ${status === 'default' ? 'good' : ''}`}>
          <Icon name={status === 'default' ? 'check' : 'info'} />
          <span>{text}</span>
        </div>
        <div className="hint dc">
          Windows only lets you choose this yourself. Press the button, then pick Letterdock in the list that opens.
        </div>
      </div>
      <Button variant={status === 'default' ? 'secondary' : 'primary'} onClick={onOpenWindowsSettings}>
        {status === 'default' ? 'Open Windows Default apps' : 'Make Letterdock the default email app'}
      </Button>
      <span className="sr-only" role="status">{announce ?? ''}</span>
    </div>
  );
}

function useDefaultApp(): { status: DefaultAppState; announce: string } {
  const [status, setStatus] = useState<DefaultAppState>('unknown');
  const [announce, setAnnounce] = useState('');
  const last = useRef<DefaultAppState | null>(null);
  useEffect(() => {
    let alive = true;
    const check = () => {
      call('app.mailtoStatus')
        .then((r) => {
          if (!alive) return;
          const next: DefaultAppState = r.isDefault === true ? 'default' : r.isDefault === false ? 'other' : 'unknown';
          if (last.current !== null && last.current !== 'default' && next === 'default') {
            setAnnounce('Letterdock is now your default email app.');
          }
          last.current = next;
          setStatus(next);
        })
        .catch(() => {
          if (alive) setStatus('unknown');
        });
    };
    check();
    window.addEventListener('focus', check); // the user may have changed it in Windows Settings
    return () => {
      alive = false;
      window.removeEventListener('focus', check);
    };
  }, []);
  return { status, announce };
}

export function General() {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  const defaultApp = useDefaultApp();
  const update = useUpdates((s) => s.status);
  useEffect(() => {
    // The live status also arrives as "update:status" events (see useAppEvents).
    call('updates.status')
      .then((s) => useUpdates.getState().setStatus(s))
      .catch(() => undefined);
  }, []);
  if (!settings) return null;
  const unavailable = update?.state === 'unavailable';
  const busy = update?.state === 'checking' || update?.state === 'downloading';
  return (
    <>
      <h1>General</h1>
      <h2>STARTUP</h2>
      <Setting id="launch-at-login">
        <Checkbox checked={settings.launchAtLogin} label="Start Letterdock when I sign in to Windows" onChange={(v) => void set({ launchAtLogin: v })} />
      </Setting>
      <Setting id="start-hidden">
        <Checkbox
          checked={settings.startMinimizedToTray}
          disabled={!settings.launchAtLogin}
          label="Start hidden in the background"
          onChange={(v) => void set({ startMinimizedToTray: v })}
        />
        <p className="hint indent">
          Start hidden when Windows starts. This only works together with &ldquo;Start Letterdock when I sign in to Windows&rdquo;.
        </p>
      </Setting>
      <Setting id="close-to-tray">
        <Checkbox checked={settings.closeToTray} label="Keep running in the background when I close the window" onChange={(v) => void set({ closeToTray: v })} />
        <p className="hint indent">
          Letterdock keeps checking for mail and shows notifications. To close it fully, use Quit in the menu of its icon near the clock.
        </p>
      </Setting>

      <h2>DEFAULT EMAIL APP</h2>
      <Setting id="default-app">
        <DefaultAppRow
          status={defaultApp.status}
          announce={defaultApp.announce}
          onOpenWindowsSettings={() => void call('app.openDefaultAppsSettings').catch((e) => reportActionError(e))}
        />
      </Setting>

      <h2>UPDATES</h2>
      <Setting id="updates">
        <Checkbox
          checked={settings.autoUpdateCheck}
          disabled={unavailable}
          label="Check for updates automatically"
          onChange={(v) => void set({ autoUpdateCheck: v })}
        />
        {unavailable ? (
          <p className="hint indent">Updates work in the installed app. This is a development run.</p>
        ) : (
          <div className="btn-row" style={{ marginTop: 8 }}>
            {update?.state === 'ready' ? (
              <Button
                variant="primary"
                onClick={() => void call('updates.install').catch((e) => reportActionError(e))}
              >
                Restart now
              </Button>
            ) : (
              <Button
                loading={update?.state === 'checking'}
                disabled={busy}
                onClick={() =>
                  void call('updates.check')
                    .then((s) => useUpdates.getState().setStatus(s))
                    .catch((e) => reportActionError(e))
                }
              >
                {update?.state === 'checking' ? 'Checking...' : 'Check now'}
              </Button>
            )}
            <span className="hint" role="status" aria-live="polite">
              {updateLine(update)}
            </span>
          </div>
        )}
      </Setting>
    </>
  );
}
