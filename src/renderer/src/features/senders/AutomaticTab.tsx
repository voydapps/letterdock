// "Automatic": the choices for new mail, one per sender (DESIGN-SPEC 0.8 C3).
import { useEffect, useState } from 'react';
import type { SenderChoice } from '../../../../shared/ipc';
import { personAddress, personName } from '../../../../shared/personName';
import { Button, Dialog, EmptyState } from '../../components/ui';
import { call } from '../../lib/api';
import { toast, toastError } from '../../store/toasts';
import { wordsOf } from './cleanupRun';
import { useCounted } from './useCounted';
import { CHOICES, choiceKey, choiceValue, day, num, type ChoiceKey } from './words';

export function AutomaticTab() {
  const [version, setVersion] = useState(0);
  const list = useCounted<SenderChoice[]>(String(version), () => call('senderChoice.list'));
  const [find, setFind] = useState('');
  const [ask, setAsk] = useState<{ choice: SenderChoice; key: ChoiceKey } | null>(null);
  // The end of the first count too: names come from what is counted.
  useEffect(
    () =>
      window.api.on((e) => {
        if (e.type === 'senders:changed' || (e.type === 'senders:progress' && e.done >= e.total))
          setVersion((v) => v + 1);
      }),
    [],
  );

  const set = async (c: SenderChoice, key: ChoiceKey, personOk: boolean) => {
    const value = choiceValue(key);
    if (!value) return;
    try {
      const res = await call('senderChoice.set', {
        addresses: [c.address],
        choice: value,
        ...(personOk ? { personOk } : {}),
      });
      if (res.set.length === 0) toastError('The choice was not saved.');
      else toast('Saved.');
      setVersion((v) => v + 1);
    } catch (e) {
      toastError(wordsOf(e));
    }
  };

  const remove = async (c: SenderChoice) => {
    try {
      await call('senderChoice.remove', { addresses: [c.address] });
      setVersion((v) => v + 1);
      toast(`Choice removed for ${personName(c)}.`, {
        actionLabel: 'Undo',
        duration: 10_000,
        onAction: () =>
          void call('senderChoice.restore', { choices: [c] }).then(
            () => setVersion((v) => v + 1),
            (e) => toastError(wordsOf(e)),
          ),
      });
    } catch (e) {
      toastError(wordsOf(e));
    }
  };

  const words = find.trim().toLowerCase();
  const all = list.data ?? [];
  const shown = all.filter((c) => `${c.name ?? ''} ${c.address}`.toLowerCase().includes(words));

  return (
    <>
      <p className="snd-intro">
        What happens to new mail from these senders. Only while Letterdock is running, only mail in
        the Inbox.
      </p>
      {all.length > 0 ? (
        <div className="snd-filters">
          <input
            className="inp snd-find"
            type="search"
            aria-label="Find a sender"
            placeholder="Find a sender"
            value={find}
            onChange={(e) => setFind(e.target.value)}
          />
        </div>
      ) : null}
      <div className="snd-scroll-page scroll">
        {list.error ? (
          <EmptyState
            icon="warn"
            title="Couldn't load the choices"
            text={list.error}
            action={
              <Button size="sm" onClick={list.retry}>
                Try again
              </Button>
            }
          />
        ) : !list.data ? (
          <p className="snd-intro" aria-busy="true">
            Loading...
          </p>
        ) : all.length === 0 ? (
          <EmptyState
            icon="broom"
            title="No automatic choices"
            text="Use Clean up on a sender to add one."
          />
        ) : shown.length === 0 ? (
          <EmptyState icon="search" title={`No sender called "${find.trim()}"`} />
        ) : (
          <ul className="snd-items">
            {shown.map((c) => {
              const name = personName(c);
              return (
                <li key={c.address} className="snd-item">
                  <div className="snd-who">
                    <b title={personAddress(c.address)}>{name}</b>
                    <span>
                      {c.paused
                        ? 'Paused: you write to them.'
                        : `since ${day(c.createdAt, false)} · moved ${num(c.moved)}`}
                    </span>
                  </div>
                  <select
                    className="inp"
                    aria-label={`New mail from ${name}`}
                    value={choiceKey(c)}
                    onChange={(e) => {
                      const key = e.target.value as ChoiceKey;
                      if (c.paused) setAsk({ choice: c, key });
                      else void set(c, key, c.personOk);
                    }}
                  >
                    {CHOICES.map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <div className="snd-item-actions">
                    {c.paused ? (
                      <Button size="sm" onClick={() => setAsk({ choice: c, key: choiceKey(c) })}>
                        Turn on anyway
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="subtle"
                      aria-label={`Remove the choice for ${name}`}
                      onClick={() => void remove(c)}
                    >
                      Remove
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {ask ? (
        <Dialog
          title="Move new mail from a person you write to?"
          size="sm"
          onClose={() => setAsk(null)}
          initialFocus=".foot .btn:not(.primary)"
        >
          <p className="dlg-p">Mail from {personAddress(ask.choice.address)} will go to Trash without asking.</p>
          <div className="foot">
            <Button onClick={() => setAsk(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                setAsk(null);
                void set(ask.choice, ask.key, true);
              }}
            >
              Move their new mail
            </Button>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}
