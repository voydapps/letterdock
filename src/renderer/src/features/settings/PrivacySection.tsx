import { useEffect, useState } from 'react';
import { personAddress } from '../../../../shared/personName';
import { Button, Checkbox, Dialog, Radio } from '../../components/ui';
import { useApp } from '../../store/app';
import { asAppError, call } from '../../lib/api';
import { toast, toastError } from '../../store/toasts';
import { Setting, useSetting } from './common';

// ---------- Privacy (DESIGN-SPEC 3.13.7, 3.13.1) ----------
export function Privacy() {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  const [confirm, setConfirm] = useState(false);
  if (!settings) return null;
  return (
    <>
      <h1>Privacy</h1>
      <h2 id="h-img">REMOTE IMAGES</h2>
      <Setting id="remote-images">
        <div role="radiogroup" aria-labelledby="h-img">
          <Radio name="img" checked={settings.remoteImages === 'block'} onChange={() => void set({ remoteImages: 'block' })} label="Ask me for each message (recommended)" />
          <p className="hint rad-hint">Images stay blocked until you press Load images. Loading images can tell the sender you opened the message.</p>
          <Radio name="img" checked={settings.remoteImages === 'allowKnownSenders'} onChange={() => void set({ remoteImages: 'allowKnownSenders' })} label="Load images from senders I allowed" />
        </div>
      </Setting>
      <Setting id="allowed-senders">
        <AllowedSenders active={settings.remoteImages === 'allowKnownSenders'} />
      </Setting>
      <h2>TRACKERS AND UNSUBSCRIBE</h2>
      <Setting id="tracker-note">
        <Checkbox
          checked={settings.showTrackerNotice}
          label="Show a note when trackers are blocked"
          onChange={(v) => void set({ showTrackerNotice: v })}
        />
        <p className="hint rad-hint">
          Tracking images are always blocked, even after you load images. This only decides whether a short note tells you.
        </p>
      </Setting>
      <Setting id="unsubscribe-history">
        <Button onClick={() => setConfirm(true)}>Forget my unsubscribe history</Button>
        {confirm ? (
          <Dialog title="Forget your unsubscribe history?" size="sm" onClose={() => setConfirm(false)} initialFocus=".foot .btn:not(.danger)">
            <p>Letterdock will no longer remember which senders you unsubscribed from. This cannot be undone.</p>
            <div className="foot">
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button
                variant="danger"
                onClick={() => {
                  setConfirm(false);
                  call('unsubscribe.forgetHistory')
                    .then(() => toast('Unsubscribe history cleared.'))
                    .catch((e) => toastError(asAppError(e).message));
                }}
              >
                Forget
              </Button>
            </div>
          </Dialog>
        ) : null}
      </Setting>
    </>
  );
}

export function AllowedSenders({ active }: { active: boolean }) {
  const [list, setList] = useState<string[] | null>(null);
  const reload = () => {
    call('senders.listAllowed')
      .then((l) => setList([...l].sort()))
      .catch(() => setList([]));
  };
  useEffect(reload, []);
  return (
    <div className="indent">
      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }} id="allowed-title">Allowed senders</div>
      <p className="hint" style={{ marginBottom: 6 }}>
        {active
          ? 'Images from these senders load by themselves.'
          : 'These senders are saved, but their images only load by themselves when you choose "Load images from senders I allowed".'}
      </p>
      {list === null ? (
        <div className="hint">Loading...</div>
      ) : list.length === 0 ? (
        <div className="hint">
          None yet. Press &ldquo;Always load from...&rdquo; on a message to add a sender.
        </div>
      ) : (
        <ul className="allowed scroll" role="region" tabIndex={0} aria-labelledby="allowed-title">
          {list.map((addr) => (
            <li key={addr}>
              <span>{personAddress(addr)}</span>
              <Button
                size="sm"
                variant="subtle"
                aria-label={`Remove ${personAddress(addr)}`}
                onClick={() =>
                  call('senders.allowImages', { address: addr, allow: false })
                    .then(reload)
                    .catch((e) => toastError(asAppError(e).message))
                }
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
