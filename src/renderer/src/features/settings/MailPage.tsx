import { Suspense, lazy } from 'react';
import { Checkbox, Radio, SelectField, Switch, TextField } from '../../components/ui';
import { useApp } from '../../store/app';
import { useSetting } from './common';
import { PrivacySettings, AllowedSenders } from './PrivacySection';
import { MailStorage, ImageCache } from './StorageSections';

// Quick replies (DESIGN-SPEC 3.13.4) load when the Mail page is opened.
const QuickRepliesSettings = lazy(() => import('../light/QuickRepliesSettings'));

// ---------- Mail ----------
export function MailSettings() {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  if (!settings) return null;
  const opts: [number, string][] = [
    [0, 'Immediately'],
    [1000, 'After 1 second'],
    [2000, 'After 2 seconds'],
    [5000, 'After 5 seconds'],
    [-1, 'Never'],
  ];
  if (!opts.some(([v]) => v === settings.markReadDelayMs)) {
    opts.splice(1, 0, [settings.markReadDelayMs, `After ${settings.markReadDelayMs / 1000} seconds`]);
  }
  const undoOpts: [number, string][] = [
    [0, 'Off (send right away)'],
    [5000, '5 seconds'],
    [10000, '10 seconds'],
    [30000, '30 seconds'],
  ];
  return (
    <>
      <h1>Mail</h1>
      <h2>READING</h2>
      <SelectField
        label="Mark a message as read"
        value={String(settings.markReadDelayMs)}
        onChange={(e) => void set({ markReadDelayMs: Number(e.target.value) })}
        style={{ maxWidth: 260 }}
      >
        {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </SelectField>
      <SelectField
        label="After deleting or archiving"
        value={settings.afterRemove}
        onChange={(e) => void set({ afterRemove: e.target.value as 'stay' | 'next' })}
        style={{ maxWidth: 260 }}
      >
        <option value="stay">Stay on the list</option>
        <option value="next">Open the next message</option>
      </SelectField>
      <div style={{ margin: '4px 0 2px' }}>
        <Switch
          checked={settings.groupConversations}
          onChange={(v) => void set({ groupConversations: v })}
          label="Group messages into conversations"
          describedBy="conv-help"
        />
      </div>
      <p className="hint rad-hint" id="conv-help">
        Shows replies to the same subject as one row. Messages you sent are included. Turn it off to see every message by itself.
      </p>
      <div style={{ margin: '4px 0 2px' }}>
        <Switch
          checked={settings.offerCleanup}
          onChange={(v) => void set({ offerCleanup: v })}
          label="Offer to clean up a sender"
          describedBy="offer-help"
        />
      </div>
      <p className="hint rad-hint" id="offer-help">
        Asks once after you delete 3 messages you did not open.
      </p>
      <h2>SENDING</h2>
      <SelectField
        label="Time to undo a sent message"
        value={String(settings.undoSendDelayMs)}
        onChange={(e) => void set({ undoSendDelayMs: Number(e.target.value) })}
        style={{ maxWidth: 260 }}
      >
        {undoOpts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </SelectField>
      <p className="hint" style={{ marginTop: -6 }}>
        After you press Send, the message waits this long. Until then you can take it back with Undo.
      </p>
      <p className="hint" style={{ marginTop: 0 }}>
        Send later keeps the message on this PC. Letterdock must be running to send it.
      </p>
      <h2>WRITING</h2>
      <Checkbox
        checked={settings.alwaysShowCcBcc}
        label="Always show Cc and Bcc"
        onChange={(v) => void set({ alwaysShowCcBcc: v })}
      />
      <p className="hint rad-hint">
        When this is off, you add Cc and Bcc with the buttons next to the To line (or Ctrl+Shift+C and Ctrl+Shift+B). Bcc is a hidden copy: the other people can&apos;t see who is in it.
      </p>
      <Checkbox
        checked={settings.rememberComposeBounds}
        label="Remember the size and position of the new mail window"
        onChange={(v) => void set({ rememberComposeBounds: v })}
      />
      <p className="hint rad-hint">
        When this is off, every new mail window opens in the middle of the screen at the standard size.
      </p>
      <Checkbox
        checked={settings.suggestFromAllAccounts}
        label="Suggest addresses from all my accounts"
        onChange={(v) => void set({ suggestFromAllAccounts: v })}
      />
      <p className="hint rad-hint">
        Addresses from the account you write from come first. Addresses you know from your other accounts follow, marked with that account&apos;s letter.
      </p>
      <h2>SNOOZE</h2>
      <p className="hint" style={{ marginTop: 0 }}>
        The times behind the Snooze menu. Snooze works on this PC only. The message stays in your Inbox on the server, so other apps still show it there.
      </p>
      <div className="snz-times">
        <TimeSetting label="Morning" value={settings.snoozeTimes.morning} onChange={(v) => void set({ snoozeTimes: { ...settings.snoozeTimes, morning: v } })} />
        <TimeSetting label="Evening" value={settings.snoozeTimes.evening} onChange={(v) => void set({ snoozeTimes: { ...settings.snoozeTimes, evening: v } })} />
        <TimeSetting label="Weekend morning" value={settings.snoozeTimes.weekendMorning} onChange={(v) => void set({ snoozeTimes: { ...settings.snoozeTimes, weekendMorning: v } })} />
      </div>
      <h2 id="h-img">REMOTE IMAGES</h2>
      <div role="radiogroup" aria-labelledby="h-img">
        <Radio name="img" checked={settings.remoteImages === 'block'} onChange={() => void set({ remoteImages: 'block' })} label="Ask me for each message (recommended)" />
        <p className="hint rad-hint">Images stay blocked until you press Load images. Loading images can tell the sender you opened the message.</p>
        <Radio name="img" checked={settings.remoteImages === 'allowKnownSenders'} onChange={() => void set({ remoteImages: 'allowKnownSenders' })} label="Load images from senders I allowed" />
      </div>
      <AllowedSenders active={settings.remoteImages === 'allowKnownSenders'} />
      <PrivacySettings />
      <MailStorage />
      <ImageCache />
      <Suspense fallback={null}>
        <QuickRepliesSettings />
      </Suspense>
    </>
  );
}

function TimeSetting({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <TextField
      label={label}
      type="time"
      value={value}
      onChange={(e) => {
        if (/^\d{2}:\d{2}$/.test(e.target.value)) onChange(e.target.value);
      }}
      style={{ maxWidth: 140 }}
    />
  );
}
