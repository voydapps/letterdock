// "Clean up this sender" (DESIGN-SPEC 0.8 C1): remove their mail and decide what happens to the next.
import { useEffect, useId, useRef, useState } from 'react';
import type {
  CleanupPreview,
  CleanupTargets,
  SenderChoice,
  SenderUnsubscribe,
} from '../../../../shared/ipc';
import { personAddress, personName } from '../../../../shared/personName';
import { Icon } from '../../components/Icon';
import { Button, Checkbox, Dialog } from '../../components/ui';
import { call } from '../../lib/api';
import { jobBusy, watchJob } from '../../lib/bulk';
import { useAccountColor } from '../../lib/hooks';
import { useApp } from '../../store/app';
import { useList } from '../../store/list';
import { countMessages } from '../../store/undo';
import { toast, toastError, useToasts } from '../../store/toasts';
import type { CleanupDialogRequest } from '../../store/cleanup';
import { runCleanup, wordsOf } from './cleanupRun';
import { useCounted } from './useCounted';
import { accountName, directMethod, openPage, outcomeWords, unsubscribeAll } from './unsubscribe';
import { CHOICES, alsoWords, choiceKey, choiceValue, day, num, type ChoiceKey } from './words';
import './senders.css';

type One = Extract<CleanupDialogRequest, { kind: 'one' }>;

export function CleanupDialog({ req, onClose }: { req: One; onClose: () => void }) {
  const address = req.address;
  const accounts = useApp((s) => s.accounts);
  const online = useApp((s) => s.online);
  const colorOf = useAccountColor();
  const descId = useId();

  /** Accounts the user unticked. */
  const [off, setOff] = useState<string[]>([]);
  const [picked, setPicked] = useState<ChoiceKey | null>(req.preset === 'trash' ? 'trash' : null);
  const [moveTick, setMoveTick] = useState<boolean | null>(null);
  const [unsubTick, setUnsubTick] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** Bumped after a server search: count again. */
  const [round, setRound] = useState(0);

  // The choice that exists already (null: none; undefined: not asked yet).
  const [existing, setExisting] = useState<SenderChoice | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    call('senderChoice.list').then(
      (list) => alive && setExisting(list.find((c) => c.address === address) ?? null),
      () => alive && setExisting(null),
    );
    return () => {
      alive = false;
    };
  }, [address]);
  const choice: ChoiceKey = picked ?? choiceKey(existing ?? null);
  const ageChoice = choice === '3' || choice === '7' || choice === '30';
  /** These two choices move older mail anyway, so "move now" cannot be off. */
  const forced = choice === 'newest' || ageChoice;

  const targets: CleanupTargets = {
    addresses: [address],
    ...(choice === 'newest' ? { keepNewest: true } : {}),
    ...(ageChoice ? { olderThanDays: Number(choice) as 3 | 7 | 30 } : {}),
  };
  // Every account, for the check boxes and their numbers.
  const all = useCounted<CleanupPreview>(JSON.stringify([targets, round]), () =>
    call('cleanup.preview', targets),
  );
  const inAccounts = all.data?.perAccount ?? [];
  const ticked = inAccounts.map((a) => a.accountId).filter((id) => !off.includes(id));
  const someOff = ticked.length < inAccounts.length;
  // Only the ticked accounts (same question, so the numbers are the ones that will be moved).
  const some = useCounted<CleanupPreview>(
    someOff && ticked.length > 0 ? JSON.stringify([targets, ticked, round]) : null,
    () => call('cleanup.preview', { ...targets, accountIds: ticked }),
  );
  const view: CleanupPreview | null = !someOff
    ? all.data
    : ticked.length === 0 && all.data
      ? {
          ...all.data,
          total: 0,
          perAccount: [],
          kept: { flaggedPinned: 0, snoozed: 0 },
          oldestMs: null,
        }
      : some.data;
  const counting =
    all.busy || (someOff && ticked.length > 0 && some.busy) || existing === undefined;
  const error = all.error ?? (someOff ? some.error : null);

  const sender = all.data?.perSender[0];
  const name = personName({ name: sender?.name ?? req.name, address });
  const shownAddress = personAddress(address);
  const isPerson = !!sender?.protected;
  const total = view?.total ?? 0;
  const move = forced ? true : (moveTick ?? !isPerson);
  const moving = move && total > 0;

  // How to unsubscribe, per account.
  const info = useCounted<SenderUnsubscribe[]>(online ? address : null, () =>
    call('senders.unsubscribeInfo', { addresses: [address] }),
  );
  // The first count also finds which mail has a way to unsubscribe: ask again when it ends.
  const { retry: askAgain } = info;
  useEffect(
    () =>
      window.api.on((e) => {
        if (e.type === 'senders:progress' && e.done >= e.total) askAgain();
      }),
    [askAgain],
  );
  const unsub = (info.data ?? []).filter((u) => !off.includes(u.accountId));
  const direct = unsub.filter((u) => directMethod(u));
  const pageOnly =
    direct.length === 0
      ? unsub.find((u) => u.info.auth === 'verified' && u.info.available)
      : undefined;
  const unsure =
    direct.length === 0 && !pageOnly
      ? unsub.find((u) => u.info.auth === 'unknown' && u.info.available)
      : undefined;
  const already = unsub
    .map((u) => u.info.previouslyUnsubscribedAt ?? u.info.previous?.at)
    .find(Boolean);
  const unsubscribing = unsubTick && direct.length > 0;

  const choiceChanged = existing !== undefined && choice !== choiceKey(existing);
  const canRun = !counting && !error && (moving || unsubscribing || choiceChanged);
  const extras = [
    unsubscribing ? 'you will be unsubscribed' : '',
    choiceChanged ? alsoWords(choice) : '',
  ].filter(Boolean);
  const server = useServerSearch(address, someOff ? ticked : undefined, () =>
    setRound((r) => r + 1),
  );
  const noTrash = (view?.perAccount ?? []).filter((a) => a.noTrash);

  async function run(): Promise<void> {
    // Checked before anything happens: the dialog stays, so nothing of it is lost.
    if (moving && jobBusy()) return;
    const value = choiceValue(choice);
    const before = existing ?? null;
    const accountIds = someOff ? ticked : undefined;
    const asOf = view?.asOf;
    onClose();
    // Order: unsubscribe, move, choice (DESIGN-SPEC 0.8 C1).
    let extra: string | undefined;
    if (unsubscribing) {
      const busy = toast('Unsubscribing...', { duration: 0 });
      const outcome = await unsubscribeAll(direct);
      useToasts.getState().dismiss(busy);
      extra = outcomeWords(outcome);
      const page = direct.find(
        (u) => outcome.failed.length > 0 && u.info.methods.some((m) => m.kind === 'page'),
      );
      if (outcome.failed.length > 0) {
        toastError(
          extra,
          page ? { actionLabel: 'Open page', onAction: () => void openPage(page) } : {},
        );
      }
    }
    if (choiceChanged && !value) {
      try {
        await call('senderChoice.remove', { addresses: [address] });
      } catch (e) {
        toastError(wordsOf(e));
      }
    }
    if (moving) {
      await runCleanup({
        req: {
          addresses: [address],
          ...(accountIds ? { accountIds } : {}),
          ...(targets.keepNewest ? { keepNewest: true } : {}),
          ...(targets.olderThanDays ? { olderThanDays: targets.olderThanDays } : {}),
          ...(asOf ? { asOf } : {}),
          includeProtected: isPerson,
          ...(choiceChanged && value ? { choice: value } : {}),
        },
        total,
        from: `from ${name}`,
        ...(extra ? { extra } : {}),
        ...(unsubscribing ? { afterUndo: 'You are still unsubscribed.' } : {}),
      });
      return;
    }
    if (choiceChanged) await saveChoiceOnly(address, value, before, isPerson, extra);
    else if (extra && !extra.startsWith("Couldn't")) toast(extra);
  }

  if (confirming) {
    return (
      <Dialog
        title="Move new mail from a person you write to?"
        size="sm"
        onClose={() => setConfirming(false)}
        initialFocus=".foot .btn:not(.primary)"
      >
        <p className="dlg-p">Mail from {shownAddress} will go to Trash without asking.</p>
        {moving ? (
          <p className="dlg-p">
            <b>{countMessages(total)}</b> {total === 1 ? 'moves' : 'move'} to Trash now.
          </p>
        ) : null}
        <div className="foot">
          <Button onClick={() => setConfirming(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => void run()}>
            Move their new mail
          </Button>
        </div>
      </Dialog>
    );
  }

  const label = moving
    ? choiceChanged && choice !== 'none'
      ? `Save and move ${num(total)}`
      : `Move ${num(total)} to Trash`
    : choiceChanged
      ? 'Save'
      : unsubscribing
        ? 'Unsubscribe'
        : 'Move to Trash';
  const known = !!view && !error;
  const reason =
    !canRun && !counting && !error
      ? total === 0
        ? 'Choose what happens to new mail.'
        : 'Nothing is selected.'
      : '';
  const kept = view
    ? [
        view.kept.flaggedPinned ? `${num(view.kept.flaggedPinned)} flagged or pinned` : '',
        view.kept.snoozed ? `${num(view.kept.snoozed)} snoozed` : '',
      ]
        .filter(Boolean)
        .join(' and ')
    : '';
  const undoLine = !moving
    ? ''
    : unsubscribing
      ? 'You can undo the move, not unsubscribe.'
      : 'You can undo this.';
  const onlyNames = inAccounts
    .filter((a) => ticked.includes(a.accountId))
    .map((a) => accountName(a.accountId));
  const headline = error
    ? ''
    : !view
      ? 'Counting...'
      : total === 0
        ? 'No messages to move'
        : moving
          ? `Move ${countMessages(total)} to Trash`
          : `${countMessages(total)} can move to Trash`;
  return (
    <Dialog
      title="Clean up this sender"
      className="cl-dlg"
      onClose={onClose}
      initialFocus=".foot .btn:not(.primary)"
      describedBy={descId}
    >
      <div className="cl-body scroll">
        <div id={descId}>
          <div className="cl-name">{name}</div>
          <div className="cl-addr">{shownAddress}</div>
        </div>
        {isPerson ? (
          <p className="cl-person">
            <Icon name="person" />
            You write to this address. Check before you move mail.
          </p>
        ) : null}

        <div className="cl-counts">
          {error ? (
            <p className="cl-error" role="alert">
              Couldn&apos;t count the mail.{' '}
              <button
                type="button"
                className="link"
                onClick={() => (all.error ? all.retry() : some.retry())}
              >
                Try again
              </button>
            </p>
          ) : (
            <div className="cl-total" aria-busy={!view}>
              {headline}
              {view && counting ? <i className="spin" aria-label="Counting" /> : null}
            </div>
          )}
          <p className="cl-kept">
            {[
              known && kept ? `${kept} will stay.` : '',
              known && view.total === 0 ? 'You can still choose what happens to new mail.' : '',
              undoLine,
            ]
              .filter(Boolean)
              .join(' ')}
          </p>
          <div className="sr-only" role="status">
            {known && !counting ? headline : ''}
          </div>
        </div>

        {someOff && onlyNames.length > 0 ? (
          <p className="cl-line">From: {onlyNames.join(' and ')} only</p>
        ) : null}
        {noTrash.map((a) => (
          <p className="cl-line" key={a.accountId}>
            {accountName(a.accountId)} has no Trash folder. Nothing is moved there.
          </p>
        ))}
        {!online ? (
          <p className="cl-line">You&apos;re offline. Only mail on this PC is counted.</p>
        ) : null}
        <ServerProblems server={server} />

        <details className="cl-details">
          <summary>Details (all mail on this PC)</summary>
          {view && view.total > 0 ? <Places view={view} /> : null}
          {inAccounts.length > 1 ? (
            <div className="cl-accounts" role="group" aria-label="Accounts">
              <span className="cl-from">From:</span>
              {inAccounts.map((a) => (
                <Checkbox
                  key={a.accountId}
                  checked={!off.includes(a.accountId)}
                  onChange={(on) =>
                    setOff((o) => (on ? o.filter((x) => x !== a.accountId) : [...o, a.accountId]))
                  }
                  label={
                    <span className="cl-acc">
                      <span
                        className="cl-dot"
                        style={{ ['--ac' as string]: colorOf(a.accountId) }}
                        aria-hidden="true"
                      />
                      {accounts.find((x) => x.id === a.accountId)?.displayName ?? 'Account'}{' '}
                      {num(a.total)}
                    </span>
                  }
                />
              ))}
            </div>
          ) : null}
          <div className="cl-notes">
            {view?.oldestMs ? <p>Since {day(view.oldestMs)}.</p> : null}
            <ServerLink server={server} />
            <p>Sent, Drafts, Spam and Trash are not touched.</p>
            <p>Your mail provider may empty Trash after some time.</p>
          </div>
        </details>

        <div className="cl-options">
          {/* The two rows keep their place while the count and the sender check arrive. */}
          <div className="cl-move">
            {known && total > 0 ? (
              <Checkbox
                checked={move}
                disabled={forced}
                onChange={setMoveTick}
                label={total === 1 ? 'Move it now' : 'Move them now'}
              />
            ) : null}
          </div>
          <div className="cl-unsub">
            {direct.length > 0 ? (
              <>
                <Checkbox checked={unsubTick} onChange={setUnsubTick} label="Also unsubscribe" />
                {unsubTick ? <p className="cl-help">{unsubHelp(direct)}</p> : null}
              </>
            ) : pageOnly ? (
              <p className="cl-line">
                <button
                  type="button"
                  className="link"
                  onClick={() =>
                    void openPage(pageOnly).then(
                      (ok) => ok && toast('Finish unsubscribing in your browser.'),
                    )
                  }
                >
                  Unsubscribe on their web page
                </button>
              </p>
            ) : unsure ? (
              <p className="cl-line">
                We can&apos;t confirm who sent this.{' '}
                <button
                  type="button"
                  className="link"
                  onClick={() => void unsubscribeUnsure(unsure, onClose)}
                >
                  Unsubscribe...
                </button>
              </p>
            ) : null}
            {already ? <p className="cl-line">You unsubscribed on {day(already)}.</p> : null}
          </div>

          <label className="cl-choice">
            <span>New mail from them:</span>
            <select
              className="inp"
              value={choice}
              onChange={(e) => setPicked(e.target.value as ChoiceKey)}
            >
              <option value="none">{existing ? 'Remove the choice' : 'Do nothing'}</option>
              {CHOICES.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {choice !== 'none' ? (
            <p className="cl-help">
              Inbox only, while Letterdock is open.
              {forced ? ' This choice also moves older mail.' : ''}
            </p>
          ) : null}
        </div>
      </div>

      <p className="cl-also" aria-live="polite">
        {moving && extras.length > 0 ? `Also: ${extras.join(', and ')}.` : ''}
      </p>
      {reason ? (
        <p className="cl-reason" id={`${descId}-why`}>
          {reason}
        </p>
      ) : null}
      <div className="foot">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          className="cl-go"
          disabled={!canRun}
          aria-describedby={reason ? `${descId}-why` : undefined}
          onClick={() => {
            if (isPerson && choiceChanged && choice !== 'none') setConfirming(true);
            else void run();
          }}
        >
          {label}
        </Button>
      </div>
    </Dialog>
  );
}

/** Where the messages are. */
function Places({ view }: { view: CleanupPreview }) {
  const inbox = view.perAccount.reduce((n, a) => n + a.inbox, 0);
  const archive = view.perAccount.reduce((n, a) => n + a.archive, 0);
  const folders = view.perAccount.flatMap((a) => a.folders);
  const other = folders.reduce((n, f) => n + f.count, 0);
  const byName = new Map<string, number>();
  for (const f of folders) byName.set(f.name, (byName.get(f.name) ?? 0) + f.count);
  return (
    <ul className="cl-places">
      {inbox > 0 ? <Place name="Inbox" count={inbox} /> : null}
      {archive > 0 ? <Place name="Archive" count={archive} /> : null}
      {other > 0 ? (
        <Place
          name="Other folders"
          count={other}
          detail={[...byName].map(([n, c]) => `${n} ${num(c)}`).join(', ')}
        />
      ) : null}
    </ul>
  );
}

function Place({ name, count, detail }: { name: string; count: number; detail?: string }) {
  return (
    <li>
      <span className="cl-place">{name}</span>
      <span className="cl-num">{num(count)}</span>
      {detail ? (
        <span className="cl-detail" title={detail}>
          ({detail})
        </span>
      ) : null}
    </li>
  );
}

function unsubHelp(list: SenderUnsubscribe[]): string {
  const mail = list.filter((u) => directMethod(u) === 'mailto');
  if (mail.length > 0) {
    return `Letterdock sends a short email from ${mail.map((u) => accountName(u.accountId)).join(' and ')}. This cannot be undone.`;
  }
  const host = list[0]!.info.methods.find((m) => m.kind === 'one-click')?.host;
  return `Letterdock asks ${host ?? 'the sender'} to stop. This cannot be undone.`;
}

/** The sender check could not confirm the mail: the extra question of 3.13.1, on the newest message. */
async function unsubscribeUnsure(u: SenderUnsubscribe, onClose: () => void): Promise<void> {
  onClose();
  try {
    const [header] = await call('messages.getHeaders', { messageIds: [u.messageId] });
    if (!header) return;
    const flow = await import('../light/unsubscribeFlow');
    flow.beginUnsubscribe({
      header,
      info: u.info,
      onBusy: () => undefined,
      onDone: () => undefined,
    });
  } catch (e) {
    toastError(wordsOf(e));
  }
}

/** Nothing is moved: only the choice for new mail changes. Undo puts the old one back. */
async function saveChoiceOnly(
  address: string,
  value: ReturnType<typeof choiceValue>,
  before: SenderChoice | null,
  personOk: boolean,
  extra: string | undefined,
): Promise<void> {
  try {
    let text = 'Choice removed.';
    if (value) {
      const res = await call('senderChoice.set', {
        addresses: [address],
        choice: value,
        ...(personOk ? { personOk } : {}),
      });
      if (res.set.length === 0) {
        toastError('The choice for new mail was not saved.');
        return;
      }
      text = 'Choice for new mail saved.';
    }
    const undo = async () => {
      try {
        // `restore` keeps a choice that exists: take the new one away first.
        await call('senderChoice.remove', { addresses: [address] });
        if (before) await call('senderChoice.restore', { choices: [before] });
      } catch (e) {
        toastError(wordsOf(e));
      }
    };
    toast(extra ? `${extra} ${text}` : text, {
      actionLabel: 'Undo',
      onAction: () => void undo(),
      duration: 10_000,
    });
  } catch (e) {
    toastError(wordsOf(e));
  }
}

/** "Look on the server too": older mail that was never downloaded. */
function useServerSearch(address: string, accountIds: string[] | undefined, onFound: () => void) {
  const [state, setState] = useState<
    | { status: 'idle' }
    | { status: 'busy' }
    | { status: 'done'; found: number; more: boolean; failed: string[] }
    | { status: 'error'; message: string }
  >({ status: 'idle' });
  const job = useRef<{ id: string; stop: () => void } | null>(null);
  const cancel = () => {
    if (!job.current) return;
    void call('job.cancel', { jobId: job.current.id }).catch(() => undefined);
    job.current.stop();
    job.current = null;
  };
  // Closing the dialog stops the search.
  useEffect(() => () => cancel(), []);

  const search = async () => {
    const jobId = crypto.randomUUID();
    const stop = watchJob(jobId, () => undefined);
    job.current = { id: jobId, stop };
    setState({ status: 'busy' });
    try {
      const res = await call('cleanup.searchServer', {
        jobId,
        addresses: [address],
        ...(accountIds ? { accountIds } : {}),
      });
      if (job.current?.id !== jobId) return;
      setState({
        status: 'done',
        found: res.found,
        more: res.perAccount.some((a) => a.more),
        failed: res.perAccount.filter((a) => a.error).map((a) => accountName(a.accountId)),
      });
      if (res.found > 0) {
        onFound();
        void useList.getState().refresh();
      }
    } catch (e) {
      if (job.current?.id === jobId) setState({ status: 'error', message: wordsOf(e) });
    } finally {
      stop();
      if (job.current?.id === jobId) job.current = null;
    }
  };

  return {
    state,
    search: () => void search(),
    cancel: () => {
      cancel();
      setState({ status: 'idle' });
    },
  };
}

type Server = ReturnType<typeof useServerSearch>;

/** What must be seen with Details closed. */
function ServerProblems({ server }: { server: Server }) {
  const s = server.state;
  const again = (
    <button type="button" className="link" onClick={server.search}>
      Try again
    </button>
  );
  return (
    <div role="status">
      {s.status === 'error' ? (
        <p className="cl-line">
          Couldn&apos;t look on the server. {s.message} {again}
        </p>
      ) : null}
      {s.status === 'done'
        ? s.failed.map((a) => (
            <p className="cl-line" key={a}>
              Couldn&apos;t check {a}. {again}
            </p>
          ))
        : null}
      {s.status === 'done' && s.more ? (
        <p className="cl-line">There is more on the server. Run Clean up again after this.</p>
      ) : null}
    </div>
  );
}

function ServerLink({ server }: { server: Server }) {
  const online = useApp((s) => s.online);
  const s = server.state;
  return (
    <div className="cl-server" role="status">
      {s.status === 'busy' ? (
        <p>
          <i className="spin" /> Looking on the server...{' '}
          <button type="button" className="link" onClick={server.cancel}>
            Cancel
          </button>
        </p>
      ) : s.status === 'done' ? (
        <p>
          {s.found > 0
            ? `Found ${num(s.found)} more on the server.`
            : 'Nothing more on the server.'}
        </p>
      ) : (
        <p>
          <button type="button" className="link" disabled={!online} onClick={server.search}>
            Look on the server too
          </button>
        </p>
      )}
    </div>
  );
}
