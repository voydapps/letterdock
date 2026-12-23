import { useEffect, useState } from 'react';
import { Button, Checkbox, Dialog } from '../../components/ui';
import { useApp } from '../../store/app';
import { asAppError, call } from '../../lib/api';
import { toast, toastError } from '../../store/toasts';
import { useSetting } from './common';

/** Settings > Mail > PRIVACY (DESIGN-SPEC 3.13.7, 3.13.1). */
export function PrivacySettings() {
  const settings = useApp((s) => s.settings);
  const set = useSetting();
  const [confirm, setConfirm] = useState(false);
  if (!settings) return null;
  return (
    <>
      <h2>PRIVACY</h2>
      <Checkbox
        checked={settings.showTrackerNotice}
        label="Show a note when trackers are blocked"
        onChange={(v) => void set({ showTrackerNotice: v })}
      />
      <p className="hint rad-hint">
        Tracking images are always blocked, even after you load images. This only decides whether a short note tells you.
      </p>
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
    <div style={{ margin: '12px 0 0 28px' }}>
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
              <span>{addr}</span>
              <Button
                size="sm"
                variant="subtle"
                aria-label={`Remove ${addr}`}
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
