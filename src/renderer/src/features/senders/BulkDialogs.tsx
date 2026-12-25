// The questions for several senders at once (DESIGN-SPEC 0.8 C2): move, unsubscribe, always to Trash.
import { useMemo, useRef, useState } from 'react';
import type { CleanupPreview, SenderRow, SenderUnsubscribe } from '../../../../shared/ipc';
import { personAddress, personName } from '../../../../shared/personName';
import { Button, Checkbox, Dialog } from '../../components/ui';
import { call } from '../../lib/api';
import { jobBusy } from '../../lib/bulk';
import { useApp } from '../../store/app';
import { countMessages } from '../../store/undo';
import { toast, toastError } from '../../store/toasts';
import type { CleanupDialogRequest } from '../../store/cleanup';
import { runCleanup, wordsOf } from './cleanupRun';
import { useCounted } from './useCounted';
import { accountName, directMethod, openPage, unsubscribeAll } from './unsubscribe';
import { num, people, periodWords, senders } from './words';
import './senders.css';

/** Unsubscribe takes at most this many senders in one go. */
export const UNSUBSCRIBE_MAX = 25;

type Move = Extract<CleanupDialogRequest, { kind: 'move' }>;
type Many = Extract<CleanupDialogRequest, { kind: 'unsubscribe' | 'always' }>;

function usePreview(addresses: string[], period: Move['period']) {
  return useCounted<CleanupPreview>(JSON.stringify([addresses, period]), () =>
    call('cleanup.preview', { addresses, period }),
  );
}

/** Title, one list, one or two buttons: the same shape in every state. */
function CountError({ retry }: { retry: () => void }) {
  return (
    <p className="cl-error" role="alert">
      Couldn&apos;t count the mail.{' '}
      <button type="button" className="link" onClick={retry}>
        Try again
      </button>
    </p>
  );
}

export function BulkMoveDialog({ req, onClose }: { req: Move; onClose: () => void }) {
  const preview = usePreview(req.addresses, req.period);
  const [withPeople, setWithPeople] = useState(false);
  const data = preview.data;
  const per = useMemo(
    () => (data?.perSender ?? []).filter((s) => s.count > 0).sort((a, b) => b.count - a.count),
    [data],
  );
  const persons = per.filter((s) => s.protected);
  const included = per.filter((s) => withPeople || !s.protected);
  const count = included.reduce((n, s) => n + s.count, 0);
  const ready = !!data && !preview.busy && !preview.error;

  const onlyPeople = ready && count === 0 && persons.length > 0;

  const run = () => {
    if (jobBusy()) return;
    onClose();
    const one = included.length === 1 ? included[0]! : null;
    void runCleanup({
      req: {
        addresses: req.addresses,
        period: req.period,
        ...(data ? { asOf: data.asOf } : {}),
        includeProtected: withPeople,
      },
      total: count,
      from: `from ${one ? personName(one) : senders(included.length)}`,
    });
  };

  return (
    <Dialog
      title={ready && count > 0 ? `Move ${countMessages(count)} to Trash?` : 'Move mail to Trash?'}
      className="cl-bulk"
      onClose={onClose}
      initialFocus=".foot .btn:not(.primary)"
    >
      {preview.error ? <CountError retry={preview.retry} /> : null}
      {!data && !preview.error ? (
        <p className="dlg-p" aria-busy="true">
          Counting...
        </p>
      ) : null}
      {data ? (
        <>
          <p className="dlg-p">
            {onlyPeople
              ? 'You write to the people you selected.'
              : `From ${senders(included.length)}, ${periodWords[req.period]}, on this PC.`}
          </p>
          <ul className="cl-list scroll" tabIndex={0} aria-label="Senders">
            {included.map((s) => (
              <li key={s.address}>
                <span title={personAddress(s.address)}>{personName(s)}</span>
                <span className="cl-num">{num(s.count)}</span>
              </li>
            ))}
          </ul>
          {persons.length > 0 ? (
            <Checkbox
              checked={withPeople}
              onChange={setWithPeople}
              label={`${included.length > 0 ? 'Also move' : 'Move'} mail from ${people(persons.length)} you write to`}
            />
          ) : null}
          <p className="cl-help">Not included: flagged, pinned, snoozed.</p>
        </>
      ) : null}
      {ready && count === 0 ? <p className="cl-reason">Nothing is selected.</p> : null}
      <div className="foot">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" className="cl-go" disabled={!ready || count === 0} onClick={run}>
          {ready && count > 0 ? `Move ${num(count)} to Trash` : 'Move to Trash'}
        </Button>
      </div>
    </Dialog>
  );
}

export function AlwaysDialog({ req, onClose }: { req: Many; onClose: () => void }) {
  const persons = req.rows.filter((r) => r.protected);
  const [withPeople, setWithPeople] = useState(false);
  const [alsoMove, setAlsoMove] = useState(true);
  const chosen = req.rows.filter((r) => withPeople || !r.protected);
  const addresses = chosen.map((r) => r.address);
  // All their mail: the choice itself is not limited to the period of the page.
  const preview = usePreview(addresses.length > 0 ? addresses : ['nobody@invalid'], req.period);
  const counting = preview.busy && addresses.length > 0;
  // The last number stays while the next one is counted, so nothing jumps.
  const count = addresses.length > 0 ? (preview.data?.total ?? 0) : 0;
  const moving = alsoMove && count > 0;

  const save = async () => {
    if (moving && jobBusy()) return;
    onClose();
    const one = chosen.length === 1 ? chosen[0]! : null;
    const who = one ? personName(one) : senders(chosen.length);
    if (moving) {
      await runCleanup({
        req: {
          addresses,
          period: req.period,
          ...(preview.data ? { asOf: preview.data.asOf } : {}),
          includeProtected: withPeople,
          choice: { mode: 'trash' },
        },
        total: count,
        from: `from ${who}`,
        extra: 'New mail goes to Trash too.',
      });
      return;
    }
    try {
      const res = await call('senderChoice.set', {
        addresses,
        choice: { mode: 'trash' },
        ...(withPeople ? { personOk: true } : {}),
      });
      const made = res.set.map((c) => c.address);
      toast(`New mail from ${senders(made.length)} goes to Trash.`, {
        actionLabel: 'Undo',
        duration: 10_000,
        onAction: () =>
          void call('senderChoice.remove', { addresses: made }).catch((e) =>
            toastError(wordsOf(e)),
          ),
      });
    } catch (e) {
      toastError(wordsOf(e));
    }
  };

  return (
    <Dialog
      title="Always move new mail to Trash?"
      className="cl-bulk"
      onClose={onClose}
      initialFocus=".foot .btn:not(.primary)"
    >
      <p className="dlg-p">For {senders(chosen.length)}. Only while Letterdock is running.</p>
      {preview.error ? <CountError retry={preview.retry} /> : null}
      {count > 0 ? (
        <Checkbox
          checked={alsoMove}
          onChange={setAlsoMove}
          label={
            count === 1
              ? 'Also move their 1 message now'
              : `Also move their ${num(count)} messages now`
          }
        />
      ) : null}
      {counting && count === 0 ? (
        <p className="dlg-p" aria-busy="true">
          Counting...
        </p>
      ) : null}
      {persons.length > 0 ? (
        <Checkbox
          checked={withPeople}
          onChange={setWithPeople}
          label={`Include ${people(persons.length)} you write to`}
        />
      ) : null}
      {chosen.length === 0 ? <p className="cl-reason">Nothing is selected.</p> : null}
      <div className="foot">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          className="cl-go"
          disabled={chosen.length === 0 || counting}
          onClick={() => void save()}
        >
          {moving ? `Save and move ${num(count)}` : 'Save'}
        </Button>
      </div>
    </Dialog>
  );
}

interface Group {
  row: SenderRow;
  accounts: SenderUnsubscribe[];
}

export function UnsubscribeDialog({ req, onClose }: { req: Many; onClose: () => void }) {
  const online = useApp((s) => s.online);
  const tooMany = req.rows.length > UNSUBSCRIBE_MAX;
  const info = useCounted<SenderUnsubscribe[]>(
    tooMany || !online ? null : JSON.stringify(req.rows.map((r) => r.address)),
    () => call('senders.unsubscribeInfo', { addresses: req.rows.map((r) => r.address) }),
  );
  const groups: Group[] = req.rows.map((row) => ({
    row,
    accounts: (info.data ?? []).filter((u) => u.address === row.address),
  }));
  const direct = groups.filter((g) => g.accounts.some((u) => directMethod(u)));
  const page = groups.filter(
    (g) =>
      !direct.includes(g) && g.accounts.some((u) => u.info.available && u.info.auth === 'verified'),
  );
  const cannot = groups.filter((g) => !direct.includes(g) && !page.includes(g));
  const [off, setOff] = useState<string[]>([]);
  const [alsoMove, setAlsoMove] = useState(false);
  const chosen = direct.filter((g) => !off.includes(g.row.address));
  const [run, setRun] = useState<{
    done: number;
    failed: Group[];
    total: number;
    finished: boolean;
    stopped: boolean;
  } | null>(null);
  const [showFailed, setShowFailed] = useState(false);
  const stop = useRef(false);
  const ready = !!info.data && !info.busy;
  const label = (g: Group) => personName(g.row);
  const theirs = chosen.map((g) => g.row.address);
  const found = useCounted<CleanupPreview>(
    theirs.length > 0 && !run ? JSON.stringify([theirs, req.period]) : null,
    () => call('cleanup.preview', { addresses: theirs, period: req.period }),
  );
  // The last number stays while the next one is counted; the button waits for the new one.
  const movable =
    theirs.length > 0
      ? (found.data?.perSender ?? []).filter((s) => !s.protected).reduce((n, s) => n + s.count, 0)
      : 0;
  const moving = alsoMove && movable > 0;

  const start = async (list: Group[]) => {
    // Before anything that cannot be undone: the move must be able to run afterwards.
    if (alsoMove && jobBusy()) return;
    stop.current = false;
    setShowFailed(false);
    const failed: Group[] = [];
    let done = 0;
    for (const g of list) {
      if (stop.current) break;
      setRun({ done, failed, total: list.length, finished: false, stopped: false });
      const res = await unsubscribeAll(g.accounts);
      // A sender counts as done only when all its accounts succeeded.
      if (res.failed.length > 0) failed.push(g);
      done++;
    }
    setRun({ done, failed, total: list.length, finished: true, stopped: stop.current });
    const ok = list.slice(0, done).filter((g) => !failed.includes(g));
    if (alsoMove && ok.length > 0) {
      const addresses = ok.map((g) => g.row.address);
      try {
        const p = await call('cleanup.preview', { addresses, period: req.period });
        const count = p.perSender.filter((s) => !s.protected).reduce((n, s) => n + s.count, 0);
        if (count > 0) {
          await runCleanup({
            req: { addresses, period: req.period, asOf: p.asOf, includeProtected: false },
            total: count,
            from: `from ${ok.length === 1 ? label(ok[0]!) : senders(ok.length)}`,
            afterUndo: 'You are still unsubscribed.',
          });
        }
      } catch (e) {
        toastError(wordsOf(e));
      }
    }
  };

  let body;
  if (tooMany) body = <p className="dlg-p">Select {UNSUBSCRIBE_MAX} or fewer to unsubscribe.</p>;
  else if (!online)
    body = <p className="dlg-p">You&apos;re offline. Try again when you are connected.</p>;
  else if (info.error) {
    body = (
      <p className="cl-error" role="alert">
        Couldn&apos;t check the senders.{' '}
        <button type="button" className="link" onClick={info.retry}>
          Try again
        </button>
      </p>
    );
  } else if (run) {
    const bad = run.failed.length;
    body = (
      <div role="status">
        <p className="dlg-p">
          {run.finished
            ? `Unsubscribed from ${num(run.done - bad)}.${bad ? ` ${num(bad)} failed.` : ''}${run.stopped ? ' Stopped.' : ''}`
            : `Unsubscribing... ${num(run.done + 1)} of ${num(run.total)}`}
        </p>
        {run.finished && bad > 0 ? (
          showFailed ? (
            <ul className="cl-list scroll">
              {run.failed.map((g) => (
                <li key={g.row.address}>
                  <span>{label(g)}</span>
                  <button type="button" className="link" onClick={() => void start([g])}>
                    Try again
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <button type="button" className="link" onClick={() => setShowFailed(true)}>
              Show
            </button>
          )
        ) : null}
      </div>
    );
  } else if (!ready)
    body = (
      <p className="dlg-p" aria-busy="true">
        Checking...
      </p>
    );
  else {
    body = (
      <>
        <p className="dlg-p">
          Unsubscribe cannot be undone. Some senders get a short email from your address.
        </p>
        <div className="cl-groups scroll">
          {direct.length > 0 ? (
            <div role="group" aria-label="Can unsubscribe now">
              <div className="cl-group">Can unsubscribe now ({direct.length})</div>
              {direct.map((g) => (
                <Checkbox
                  key={g.row.address}
                  checked={!off.includes(g.row.address)}
                  onChange={(on) =>
                    setOff((o) =>
                      on ? o.filter((x) => x !== g.row.address) : [...o, g.row.address],
                    )
                  }
                  label={
                    <span className="cl-acc" title={personAddress(g.row.address)}>
                      {label(g)}
                    </span>
                  }
                />
              ))}
            </div>
          ) : null}
          {page.length > 0 ? (
            <div>
              <div className="cl-group">Need their web page ({page.length})</div>
              {page.map((g) => {
                const u = g.accounts.find((x) => x.info.available && x.info.auth === 'verified')!;
                return (
                  <div key={g.row.address} className="cl-pageline">
                    <span title={personAddress(g.row.address)}>{label(g)}</span>
                    <button
                      type="button"
                      className="link"
                      aria-label={`Open the unsubscribe page of ${label(g)}, ${accountName(u.accountId)}`}
                      onClick={() =>
                        void openPage(u).then((ok) =>
                          ok
                            ? toast('Finish unsubscribing in your browser.')
                            : toastError("Couldn't open the page."),
                        )
                      }
                    >
                      Open page
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}
          {cannot.length > 0 ? (
            <div>
              <div className="cl-group">
                Cannot ({cannot.length}): no unsubscribe link, or we can&apos;t confirm who sent it
              </div>
              <p className="cl-help">{cannot.map(label).join(', ')}</p>
            </div>
          ) : null}
        </div>
        {movable > 0 ? (
          <Checkbox
            checked={alsoMove}
            onChange={setAlsoMove}
            label={`Also move their ${countMessages(movable)} to Trash`}
          />
        ) : null}
      </>
    );
  }

  const running = !!run && !run.finished;
  return (
    <Dialog
      title="Unsubscribe"
      className="cl-bulk"
      onClose={running ? () => (stop.current = true) : onClose}
      initialFocus=".foot .btn:not(.primary)"
    >
      {body}
      {ready && !run && !tooMany && online && chosen.length === 0 ? (
        <p className="cl-reason">
          {direct.length > 0 ? 'Nothing is selected.' : 'None of these can be unsubscribed here.'}
        </p>
      ) : null}
      <div className="foot">
        {running ? (
          <Button onClick={() => (stop.current = true)}>Stop</Button>
        ) : run || tooMany || !online ? (
          <Button onClick={onClose}>Close</Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              className="cl-go"
              disabled={!ready || chosen.length === 0 || (alsoMove && found.busy)}
              onClick={() => void start(chosen)}
            >
              {!ready || chosen.length === 0
                ? 'Unsubscribe'
                : moving
                  ? `Unsubscribe ${num(chosen.length)} and move ${num(movable)}`
                  : `Unsubscribe ${num(chosen.length)}`}
            </Button>
          </>
        )}
      </div>
    </Dialog>
  );
}
