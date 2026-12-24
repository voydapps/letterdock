import { SelectField, Switch, TextField } from '../../components/ui';
import { useApp } from '../../store/app';
import { MAIL_TEXT_SIZES, type MailTextSize } from '../../../../shared/ipc';
import { Setting, useSetting } from './common';

// ---------- Reading ----------
export function Reading() {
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
  return (
    <>
      <h1>Reading</h1>
      <h2>MESSAGES</h2>
      <Setting id="text-size">
        <SelectField
          label="Text size of messages"
          value={String(settings.mailTextSize)}
          onChange={(e) => void set({ mailTextSize: Number(e.target.value) as MailTextSize })}
          style={{ maxWidth: 260 }}
          help="Changes how mail looks when you read it. Wide newsletters may grow less, or not at all. Ctrl and + still makes the whole app bigger."
        >
          {MAIL_TEXT_SIZES.map((n, i) => (
            <option key={n} value={n}>
              {['Small', 'Normal', 'Large', 'Very large', 'Largest'][i]} ({n})
            </option>
          ))}
        </SelectField>
      </Setting>
      <Setting id="mark-read">
        <SelectField
          label="Mark a message as read"
          value={String(settings.markReadDelayMs)}
          onChange={(e) => void set({ markReadDelayMs: Number(e.target.value) })}
          style={{ maxWidth: 260 }}
        >
          {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </SelectField>
      </Setting>
      <Setting id="after-remove">
        <SelectField
          label="After deleting or archiving"
          value={settings.afterRemove}
          onChange={(e) => void set({ afterRemove: e.target.value as 'stay' | 'next' })}
          style={{ maxWidth: 260 }}
        >
          <option value="stay">Stay on the list</option>
          <option value="next">Open the next message</option>
        </SelectField>
      </Setting>
      <Setting id="conversations">
        <Switch
          checked={settings.groupConversations}
          onChange={(v) => void set({ groupConversations: v })}
          label="Group messages into conversations"
          describedBy="conv-help"
        />
        <p className="hint rad-hint" id="conv-help">
          Shows replies to the same subject as one row. Messages you sent are included. Turn it off to see every message by itself.
        </p>
      </Setting>
      <Setting id="cleanup-offer">
        <Switch
          checked={settings.offerCleanup}
          onChange={(v) => void set({ offerCleanup: v })}
          label="Offer to clean up a sender"
          describedBy="offer-help"
        />
        <p className="hint rad-hint" id="offer-help">
          Asks when you delete 3 unopened messages from one sender. At most once a day.
        </p>
      </Setting>
      <h2>SNOOZE</h2>
      <Setting id="snooze-times">
        <p className="hint set-lead">
          The times behind the Snooze menu. Snooze works on this PC only. The message stays in your Inbox on the server, so other apps still show it there.
        </p>
        <div className="snz-times">
          <TimeSetting label="Morning" value={settings.snoozeTimes.morning} onChange={(v) => void set({ snoozeTimes: { ...settings.snoozeTimes, morning: v } })} />
          <TimeSetting label="Evening" value={settings.snoozeTimes.evening} onChange={(v) => void set({ snoozeTimes: { ...settings.snoozeTimes, evening: v } })} />
          <TimeSetting label="Weekend morning" value={settings.snoozeTimes.weekendMorning} onChange={(v) => void set({ snoozeTimes: { ...settings.snoozeTimes, weekendMorning: v } })} />
        </div>
      </Setting>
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
