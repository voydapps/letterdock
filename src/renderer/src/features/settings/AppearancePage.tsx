import { Checkbox, Radio } from '../../components/ui';
import { useApp } from '../../store/app';
import { useUi } from '../../store/ui';
import { useThemeState } from '../../lib/hooks';
import { accentVars, isGrey } from '../../lib/accent';
import { Setting, useSetting } from './common';

// ---------- Appearance ----------
/** One line when the Windows color is not used as it is. */
function AccentNote({ color, dark }: { color: string; dark: boolean }) {
  const used = accentVars(color, dark)?.['--accent'];
  if (used === color.toLowerCase()) return null;
  const text = used
    ? `Letterdock makes this color a little ${dark ? 'lighter' : 'darker'} so that text stays readable.`
    : isGrey(color)
      ? 'This color is too grey. Letterdock uses its own blue.'
      : 'Your Windows color is hard to read in this theme, so Letterdock keeps its blue.';
  return (
    <p className="hint indent" role="status">
      {text}
    </p>
  );
}

export function Appearance() {
  const settings = useApp((s) => s.settings);
  const density = useUi((s) => s.density);
  const showAccountBadge = useUi((s) => s.showAccountBadge);
  const showStatusBar = useUi((s) => s.showStatusBar);
  const emailDarkMode = useUi((s) => s.emailDarkMode);
  const dark = useThemeState((s) => s.dark);
  const set = useSetting();
  if (!settings) return null;
  return (
    <>
      <h1>Appearance</h1>
      <h2 id="h-theme">THEME</h2>
      <Setting id="theme">
        <div role="radiogroup" aria-labelledby="h-theme">
          <Radio name="theme" checked={settings.theme === 'system'} onChange={() => void set({ theme: 'system' })} label="Use system setting" />
          <Radio name="theme" checked={settings.theme === 'light'} onChange={() => void set({ theme: 'light' })} label="Light" />
          <Radio name="theme" checked={settings.theme === 'dark'} onChange={() => void set({ theme: 'dark' })} label="Dark" />
        </div>
      </Setting>
      <Setting id="accent">
        <Checkbox
          checked={settings.useWindowsAccent}
          label="Use Windows accent color"
          onChange={(v) => void set({ useWindowsAccent: v })}
        />
        {settings.useWindowsAccent && settings.windowsAccent ? <AccentNote color={settings.windowsAccent} dark={dark} /> : null}
      </Setting>
      <h2>WINDOW</h2>
      <Setting id="status-bar">
        <Checkbox
          checked={showStatusBar}
          label="Show status bar"
          onChange={(v) => useUi.setState({ showStatusBar: v })}
        />
        <p className="hint indent">Shows sync status, message counts and updates at the bottom of the window.</p>
      </Setting>
      <h2 id="h-density">DENSITY</h2>
      <Setting id="density">
        <div role="radiogroup" aria-labelledby="h-density" style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
          <Radio name="density" checked={density === 'compact'} onChange={() => useUi.setState({ density: 'compact' })} label="Compact" />
          <Radio name="density" checked={density === 'comfortable'} onChange={() => useUi.setState({ density: 'comfortable' })} label="Comfortable" />
          <Radio name="density" checked={density === 'roomy'} onChange={() => useUi.setState({ density: 'roomy' })} label="Roomy" />
        </div>
        <p className="hint" style={{ marginTop: 4 }}>
          Compact fits more messages on the screen. Roomy gives each message more space.
        </p>
      </Setting>
      <h2>MESSAGE LIST</h2>
      <Setting id="account-badge">
        <Checkbox
          checked={showAccountBadge}
          label="Always show account badge"
          onChange={(v) => useUi.setState({ showAccountBadge: v })}
        />
        <p className="hint indent">
          Show the account letter on every message. When off, it shows only in combined views with 2 or more accounts.
        </p>
      </Setting>
      <h2 id="h-edm">EMAIL CONTENT IN DARK MODE</h2>
      <Setting id="dark-mail">
        <div role="radiogroup" aria-labelledby="h-edm">
          <Radio
            name="emailDarkMode"
            checked={emailDarkMode === 'auto'}
            disabled={!dark}
            onChange={() => useUi.setState({ emailDarkMode: 'auto' })}
            label="Auto (recommended)"
          />
          <div className="hint rad-hint">
            Plain emails follow the dark theme. Designed emails are adjusted when it is safe.
          </div>
          <Radio
            name="emailDarkMode"
            checked={emailDarkMode === 'light'}
            disabled={!dark}
            onChange={() => useUi.setState({ emailDarkMode: 'light' })}
            label="Always light background"
          />
        </div>
        {!dark ? <div className="hint">Only applies in the dark theme.</div> : null}
      </Setting>
    </>
  );
}
