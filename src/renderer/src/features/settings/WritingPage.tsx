import { Suspense, lazy } from 'react';
import { Checkbox, SelectField } from '../../components/ui';
import { useApp } from '../../store/app';
import { Setting, useSetting } from './common';

// Quick replies (DESIGN-SPEC 3.13.4) load when the Writing page is opened.
const QuickRepliesSettings = lazy(() => import('../light/QuickRepliesSettings'));

// ---------- Writing ----------
export function Writing() {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  if (!settings) return null;
  const undoOpts: [number, string][] = [
    [0, 'Off (send right away)'],
    [5000, '5 seconds'],
    [10000, '10 seconds'],
    [30000, '30 seconds'],
  ];
  return (
    <>
      <h1>Writing</h1>
      <h2>SENDING</h2>
      <Setting id="undo-send">
        <SelectField
          label="Time to undo a sent message"
          value={String(settings.undoSendDelayMs)}
          onChange={(e) => void set({ undoSendDelayMs: Number(e.target.value) })}
          style={{ maxWidth: 260 }}
          help="After you press Send, the message waits this long. Until then you can take it back with Undo."
        >
          {undoOpts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </SelectField>
        <p className="hint">Send later keeps the message on this PC. Letterdock must be running to send it.</p>
      </Setting>
      <h2>NEW MESSAGES</h2>
      <Setting id="cc-bcc">
        <Checkbox
          checked={settings.alwaysShowCcBcc}
          label="Always show Cc and Bcc"
          onChange={(v) => void set({ alwaysShowCcBcc: v })}
        />
        <p className="hint rad-hint">
          When this is off, you add Cc and Bcc with the buttons next to the To line (or Ctrl+Shift+C and Ctrl+Shift+B). Bcc is a hidden copy: the other people can&apos;t see who is in it.
        </p>
      </Setting>
      <Setting id="compose-window">
        <Checkbox
          checked={settings.rememberComposeBounds}
          label="Remember the size and position of the new mail window"
          onChange={(v) => void set({ rememberComposeBounds: v })}
        />
        <p className="hint rad-hint">
          When this is off, every new mail window opens in the middle of the screen at the standard size.
        </p>
      </Setting>
      <Setting id="suggestions">
        <Checkbox
          checked={settings.suggestFromAllAccounts}
          label="Suggest addresses from all my accounts"
          onChange={(v) => void set({ suggestFromAllAccounts: v })}
        />
        <p className="hint rad-hint">
          Addresses from the account you write from come first. Addresses you know from your other accounts follow, marked with that account&apos;s letter.
        </p>
      </Setting>
      <Setting id="quick-replies">
        <Suspense fallback={null}>
          <QuickRepliesSettings />
        </Suspense>
      </Setting>
    </>
  );
}
