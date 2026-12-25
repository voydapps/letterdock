import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { MAX_SCHEDULED, type Account, type Address, type AppError, type ComposeDraft, type DraftAttachment, type PrepareComposeReq, type SendReq } from '../../../../shared/ipc';
import { subjectLine } from '../../../../shared/personName';
import { Icon } from '../../components/Icon';
import { AccountBadge, Banner, Button, Dialog, IconButton, MenuHost, ToastHost, openMenuAt, useMenu } from '../../components/ui';
import { useApp } from '../../store/app';
import { syncKindOf } from '../../components/Sync';
import { useAccountColor, useThemeEffect } from '../../lib/hooks';
import { asAppError, call, logRenderer } from '../../lib/api';
import { fileSize } from '../../lib/format';
import { keepForRescue } from '../../lib/composeRescue';
import { CLOSE_SAVE_TIMEOUT_MS, createDraftSaver, withTimeout, type DraftSaver } from '../../lib/draftSaver';
import {
  MAX_ATTACH_BYTES,
  WARN_ATTACH_BYTES,
  addAddresses,
  isValidAddress,
  resolvePending,
  mentionsAttachment,
  normalizeUrl,
  signatureHtml,
} from '../../lib/compose';
import { toast, toastError } from '../../store/toasts';
import { RecipientField, type RecipientKind } from './RecipientField';
import { SendButton, type SendButtonHandle } from './SendButton';
import { SchedulePickerDialog } from '../scheduled/SchedulePickerDialog';

// The quick replies menu loads the first time it opens (DESIGN-SPEC 3.13.4).
const QuickReplyMenu = lazy(() => import('../light/QuickReplyMenu'));
import { MISSING_HELP, missingFilesText, stillMissing, withHave } from '../../../../shared/missingFiles';
import { whenText } from '../../lib/schedule';
import { FormatBar, RichEditor, type RichEditorHandle, type ToolbarState } from './RichEditor';

const AUTOSAVE_MS = 10_000;
const ADDING = 'Adding file...';
const NOT_SENT = 'Not sent yet';

/** Entry component of the compose window: loads what it needs, then shows the form. */
export function ComposeApp({ request }: { request: PrepareComposeReq }) {
  useThemeEffect();
  const [draft, setDraft] = useState<ComposeDraft | null>(null);
  const [error, setError] = useState<AppError | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [accounts, statuses, settings] = await Promise.all([
          call('accounts.list'),
          call('accounts.statuses'),
          call('settings.get'),
        ]);
        useApp.setState({
          accounts,
          statuses: Object.fromEntries(statuses.map((s) => [s.accountId, s])),
          settings,
          loaded: true,
        });
        const d = await call('compose.prepare', request);
        if (alive) setDraft(d);
      } catch (e) {
        if (alive) setError(asAppError(e));
      }
    })();
    const off = window.api.on((e) => useApp.getState().handleEvent(e));
    return () => {
      alive = false;
      off();
    };
  }, [request]);

  useEffect(() => {
    document.title = error ? 'Message' : 'New message';
  }, [error]);

  if (error) {
    return (
      <div className="app cmp">
        <header className="titlebar ctitle">
          <b>Message</b>
        </header>
        <div className="cfail">
          <Banner tone="danger">{error.message}</Banner>
          <Button onClick={() => window.close()}>Close</Button>
        </div>
      </div>
    );
  }
  if (!draft) {
    return (
      <div className="app cmp" aria-busy="true">
        <header className="titlebar ctitle">
          <b>New message</b>
        </header>
        <div className="cfail">
          <i className="spin big" />
        </div>
        <ToastHost />
      </div>
    );
  }
  return <ComposeForm draft={draft} request={request} />;
}

type Confirm = 'subject' | 'attach' | 'discard' | 'leave' | null;

/** The questions before sending that were answered already. */
interface SkipQuestions {
  subject?: boolean;
  attach?: boolean;
}

function usable(a: Account, kindBad: boolean): boolean {
  return a.enabled && !kindBad;
}

function ComposeForm({ draft, request }: { draft: ComposeDraft; request: PrepareComposeReq }) {
  const accounts = useApp((s) => s.accounts);
  const statuses = useApp((s) => s.statuses);
  const online = useApp((s) => s.online);
  const colorOf = useAccountColor();

  const [accountId, setAccountId] = useState(draft.accountId);
  const [to, setTo] = useState<Address[]>(draft.to);
  const [cc, setCc] = useState<Address[]>(draft.cc);
  const [bcc, setBcc] = useState<Address[]>(draft.bcc);
  // Addresses already in To, Cc or Bcc are not suggested again.
  const excluded = useMemo(() => [...to, ...cc, ...bcc].map((a) => a.address.toLowerCase()), [to, cc, bcc]);
  // Cc / Bcc rows (DESIGN-SPEC 3.7): shown when they have recipients, when the user asks, or always (setting).
  const alwaysShow = useApp((s) => s.settings?.alwaysShowCcBcc ?? false);
  const [wantCc, setShowCc] = useState(draft.cc.length > 0);
  const [wantBcc, setShowBcc] = useState(draft.bcc.length > 0);
  const [anim, setAnim] = useState({ cc: false, bcc: false });
  const showCc = alwaysShow || wantCc;
  const showBcc = alwaysShow || wantBcc;
  const [subject, setSubject] = useState(draft.subject);
  const [atts, setAtts] = useState<DraftAttachment[]>(draft.attachments);
  // Files on their way in (a slow disk, the network), by a key of their own. `adding` is what counts, `pending` are the
  // ones to show. `cancel` lets the reading go; what still comes of it is dropped.
  const [pending, setPending] = useState<string[]>([]);
  const adding = useRef(new Map<string, { cancel: () => void; choosing?: () => void }>());
  /** Files that closing has to wait for. (Not those that the user is still choosing in the window of Windows: `choosing`
      is what to call when that is over.) */
  const coming = () => [...adding.current.values()].some((a) => !a.choosing);
  const addNo = useRef(0);
  /** Who waits until every file is in (true) or one failed (false). */
  const filesWait = useRef<((allIn: boolean) => void)[]>([]);
  /** Send was pressed while a file was on its way: what to go on with. `mail` is the message without its files, to see an edit.
      `asked`: "This message is not sent yet." is open, its answer comes first. */
  const sendWait = useRef<{ skip: SkipQuestions; sendAt: number | null; mail: string; asked?: boolean } | null>(null);
  const [waiting, setWaiting] = useState(false);
  /** A Send that waited was stopped: said until the next Send, also beside "Draft saved". */
  const [notSent, setNotSent] = useState(false);
  const [fmt, setFmt] = useState<ToolbarState>({});
  const [status, setStatus] = useState('');
  const [sending, setSending] = useState(false);
  const [sentDone, setSentDone] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  // Files that could not come along (Forward, a reopened draft). Said from the start, less what the user adds. The first
  // Send is refused with the same words and what to do: that is `missingHelp`, so nothing is said twice. Null: closed by hand.
  const [couldNotCome] = useState(() => withHave(draft.missingAttachments ?? [], draft.attachments));
  const [missingHelp, setMissingHelp] = useState<string | null>('');
  const [toError, setToError] = useState<string | null>(null);
  const [fixError, setFixError] = useState<{ kind: RecipientKind; text: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [linkDlg, setLinkDlg] = useState<{ hasSelection: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [quick, setQuick] = useState<{ x: number; y: number } | null>(null);
  // Send later (DESIGN-SPEC 3.11): the date and time dialog, how many are scheduled already, and the
  // time of a message that was being edited (the engine keeps it on the draft as `pausedSendAt`).
  const [pickOpen, setPickOpen] = useState(false);
  const [scheduledTotal, setScheduledTotal] = useState(0);
  const [pausedFor] = useState<number | null>(() => draft.pausedSendAt ?? null);
  const [doneText, setDoneText] = useState('Message sent. You can close this window.');
  const sendBtn = useRef<SendButtonHandle>(null);
  const pendingSendAt = useRef<number | null>(null);

  const editor = useRef<RichEditorHandle>(null);
  const toInput = useRef<HTMLInputElement>(null);
  const ccInput = useRef<HTMLInputElement>(null);
  const bccInput = useRef<HTMLInputElement>(null);
  const subjectInput = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sent = useRef(false);
  /** A send is under way (`sending` is only true after the next drawing). */
  const sendingNow = useRef(false);
  const handled = useRef(false);
  const initialSnap = useRef('');
  // Why the close stopped: the draft could not be saved (null = no dialog).
  const [saveFail, setSaveFail] = useState<{ reason: string | null; file?: boolean } | null>(null);
  // The close that is under way (saving, or its dialog is open), so a second Esc or X does nothing.
  const closing = useRef<{ mail: string } | null>(null);
  /** Something was changed by the user (cheaper than comparing snapshots on every key). */
  const touched = useRef(false);
  /** The save the dialog is still waiting for, if it was only slow. */
  const lateSave = useRef<Promise<unknown> | null>(null);
  const dragDepth = useRef(0);
  const reopened = !!(request.draftId || request.draftMessageId);

  const account = accounts.find((a) => a.id === accountId);
  const total = atts.reduce((n, a) => n + a.size, 0);
  const missingText = missingFilesText(stillMissing(couldNotCome, atts));

  // Text typed in a recipient box but not yet a chip. A complete address counts as a recipient when
  // saving or sending; anything else is never stored as one (and blocks Send).
  const pendingText = useRef({ to: '', cc: '', bcc: '' });
  const withPending = useCallback(
    (kind: RecipientKind, list: Address[]) => resolvePending(list, pendingText.current[kind]),
    [],
  );

  const snapshot = useCallback(
    (withFiles = true) =>
      JSON.stringify({
        accountId,
        to: withPending('to', to).list,
        cc: withPending('cc', cc).list,
        bcc: withPending('bcc', bcc).list,
        subject,
        // (Without the files it only serves to see an edit: a half typed address is one too.)
        ...(withFiles
          ? { atts: atts.map((a) => a.tokenId) }
          : { half: withPending('to', to).bad || withPending('cc', cc).bad || withPending('bcc', bcc).bad }),
        html: editor.current?.getHtml() ?? '',
      }),
    [accountId, to, cc, bcc, subject, atts, withPending],
  );
  // The snapshot closure goes stale; the save code reads the latest through this ref.
  const snapRef = useRef(snapshot);
  useEffect(() => {
    snapRef.current = snapshot;
  });

  const buildReq = useCallback(
    (): SendReq => ({
      draftId: draft.draftId,
      accountId,
      to: withPending('to', to).list,
      cc: withPending('cc', cc).list,
      bcc: withPending('bcc', bcc).list,
      subject,
      html: editor.current?.getHtml() ?? '',
      attachmentTokens: atts.map((a) => a.tokenId),
    }),
    [draft.draftId, accountId, to, cc, bcc, subject, atts, withPending],
  );
  const reqRef = useRef(buildReq);
  useEffect(() => {
    reqRef.current = buildReq;
  });

  const isMeaningful = () => reopened || snapRef.current() !== initialSnap.current;

  useEffect(() => {
    // The strip below was read once into state; the engine can forget the old time now.
    if (pausedFor !== null) call('compose.clearPaused', { draftId: draft.draftId }).catch(() => undefined);
    call('scheduled.count')
      .then((c) => setScheduledTotal(c.total))
      .catch(() => undefined);
  }, [draft.draftId, pausedFor]);

  useEffect(() => {
    // The editor fills itself in its own effect, which runs before this one.
    initialSnap.current = snapRef.current();
    if (reopened) saver().markSaved(initialSnap.current);
    if (draft.to.length === 0) toInput.current?.focus();
    else editor.current?.focusStart();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const saverRef = useRef<DraftSaver | null>(null);
  const saver = (): DraftSaver =>
    (saverRef.current ??= createDraftSaver({
      snapshot: () => snapRef.current(),
      // Without the editor there is no body to read: never overwrite a draft with an empty one.
      write: () => (editor.current ? call('compose.saveDraft', reqRef.current()) : Promise.reject(new Error('The editor is closed.'))),
      onSaved: (savedAt) =>
        setStatus(`Draft saved ${new Date(savedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`),
      onFailed: (e) => {
        setStatus("Couldn't save the draft");
        const message = asAppError(e).message;
        logRenderer('warn', `draft save failed: ${message}`);
        return message;
      },
    }));

  /** Autosave, Ctrl+S and the Save button. True when the draft on screen is stored. */
  const save = useCallback(async (): Promise<boolean> => {
    if (sent.current || handled.current) return false;
    if (!isMeaningful()) return false;
    return (await saver().save()).ok;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** A copy outside React, for the screen shown if this one breaks (see ComposeCrash). */
  const keepCopy = useCallback(() => {
    if (!editor.current) return;
    keepForRescue({
      req: reqRef.current(),
      typed: { ...pendingText.current },
      worthSaving: reopened || touched.current,
      idle: () => saver().idle(),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    keepCopy();
  });

  // Windows is about to sign out: there is no time for the 10 seconds below.
  useEffect(
    () =>
      window.api.on((e) => {
        if (e.type === 'app:saveDrafts') void save();
      }),
    [save],
  );

  /** Send no longer waits for a file: nothing goes out until Send is pressed again. */
  const stopWaiting = useCallback(() => {
    if (!sendWait.current) return;
    sendWait.current = null;
    setWaiting(false);
    setNotSent(true);
    setStatus((t) => (t === ADDING ? '' : t));
  }, []);
  /** The user goes on with the message: a Send or a close that waits for a file must not take the window away. */
  const goesOn = useCallback(() => {
    stopWaiting();
    if (!document.querySelector('.modal')) closing.current = null; // (a question about closing has its own answers)
  }, [stopWaiting]);

  // Autosave 10 seconds after the last change.
  const changed = useCallback(() => {
    touched.current = true;
    keepCopy();
    // An edit stops a Send or a close that waits for a file. (Looked at a moment later: text in To that becomes a
    // recipient is no edit.)
    if (sendWait.current || (closing.current && coming()))
      setTimeout(() => {
        const was = sendWait.current ?? (coming() ? closing.current : null);
        if (was && was.mail !== snapRef.current(false)) goesOn();
      }, 0);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void save();
    }, AUTOSAVE_MS);
  }, [save, keepCopy, goesOn]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const onPending = useCallback(
    (kind: RecipientKind, text: string) => {
      if (pendingText.current[kind] === text) return;
      pendingText.current[kind] = text;
      changed();
    },
    [changed],
  );
  // Any field change schedules an autosave (the editor calls `changed` itself).
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    changed();
  }, [accountId, to, cc, bcc, subject, atts, changed]);

  const title = subjectLine(subject, 'New message');
  useEffect(() => {
    document.title = title;
  }, [title]);

  // ----- leaving -----
  const closeNow = () => {
    handled.current = true;
    lateSave.current = null;
    window.close();
  };

  /** The close `me` waits for the files. False: it must not go on (one failed, or it takes long and a dialog asks). */
  const filesIn = async (me: object): Promise<boolean> => {
    setStatus(ADDING);
    const files = new Promise<boolean>((r) => filesWait.current.push(r));
    const r = await withTimeout(files, CLOSE_SAVE_TIMEOUT_MS);
    if (handled.current || closing.current !== me) return false;
    if (r === true) return true;
    if (r === false) {
      closing.current = null; // the window stays, with the reason on it
      return false;
    }
    setSaveFail({ reason: null, file: true });
    void files.then((allIn) => {
      if (handled.current || closing.current !== me) return;
      leaveDialog();
      if (allIn) void closeRef.current();
    });
    return false;
  };

  /**
   * Closes the window, but never with unsaved text: if the save fails or does not answer, the window
   * stays and a dialog asks what to do. A save that is only slow still closes the window when it ends.
   * Files that are still being read are waited for in the same way (the text is saved before that).
   */
  const closeWindow = useCallback(async () => {
    if (sent.current) {
      closeNow();
      return;
    }
    if (closing.current) return;
    if (sendWait.current) {
      sendWait.current.asked = true;
      setConfirm('leave');
      return;
    }
    if (timer.current) clearTimeout(timer.current);
    const me = (closing.current = { mail: snapRef.current(false) });
    setSaveFail(null);
    // Saved, and nothing was typed or added while saving? Else save once more.
    for (;;) {
      if (!isMeaningful()) {
        if (!coming()) {
          void call('compose.discard', { draftId: draft.draftId }).catch(() => undefined);
          closeNow();
          return;
        }
        if (!(await filesIn(me))) return;
        continue;
      }
      if (!saver().isClean()) setStatus('Saving draft...');
      const attempt = saver().save();
      const r = await withTimeout(attempt, CLOSE_SAVE_TIMEOUT_MS);
      if (handled.current) return;
      if (closing.current !== me) {
        if (r === 'timeout' || !r.ok) changed(); // the user goes on: autosave tries again later
        return;
      }
      if (r === 'timeout') {
        lateSave.current = attempt;
        setSaveFail({ reason: 'Saving is taking too long. It may still finish.' });
        void attempt.then((late) => {
          // Still on the dialog of this attempt: the save made it after all.
          if (lateSave.current !== attempt || !late.ok || !saver().isClean()) return;
          leaveDialog();
          void closeRef.current(); // (it waits for a file that was dropped meanwhile)
        });
        return;
      }
      if (!r.ok) {
        setSaveFail({ reason: r.reason });
        return;
      }
      if (coming()) {
        if (!(await filesIn(me))) return;
      } else if (saver().isClean()) {
        closeNow();
        return;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.draftId]);

  const leaveDialog = () => {
    lateSave.current = null;
    closing.current = null;
    setSaveFail(null);
  };
  const keepEditing = () => {
    leaveDialog();
    changed(); // autosave tries again later
  };
  const closeRef = useRef(closeWindow);
  useEffect(() => {
    closeRef.current = closeWindow;
  });

  // The X of the title bar (and quitting) ends up here: hold the window while the draft is saved.
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (sent.current || handled.current) return;
      if (!isMeaningful() && !coming() && !sendWait.current) {
        void call('compose.discard', { draftId: draft.draftId }).catch(() => undefined);
        return;
      }
      if (saver().isClean() && !coming() && !sendWait.current) return;
      e.preventDefault();
      e.returnValue = '';
      void closeRef.current();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.draftId]);

  // ----- attachments -----
  const startAdding = () => {
    const key = `f${++addNo.current}`;
    const gone = new Promise<null>((r) => adding.current.set(key, { cancel: () => r(null) }));
    return { key, gone };
  };
  /** Every file is in: the Send that waited goes on, if the message is still the same and nothing lies on top of it. */
  const sendOn = useCallback(() => {
    const go = sendWait.current;
    if (!go || adding.current.size > 0) return;
    if (go.asked) return; // (keepWaiting comes back here)
    if (go.mail !== snapRef.current(false) || document.querySelector('.modal, .qr-pop') || useMenu.getState().menu) {
      stopWaiting();
      return;
    }
    sendWait.current = null;
    setWaiting(false);
    void trySendRef.current(go.skip, go.sendAt);
  }, [stopWaiting]);
  /** A file is in, failed, or was removed. After the last one, Send or the close that waited for it goes on. */
  const endAdding = useCallback(
    (key: string, files: DraftAttachment[] = [], failed = false) => {
      if (!adding.current.has(key)) return;
      // (Drawn at once: whoever goes on below must see the file.)
      flushSync(() => {
        if (files.length > 0) setAtts((a) => [...a, ...files]);
        setPending((p) => p.filter((k) => k !== key));
      });
      adding.current.delete(key);
      if (failed) stopWaiting();
      const allIn = adding.current.size === 0;
      if (allIn) setStatus((t) => (t === ADDING ? '' : t));
      if (!allIn && !failed) return;
      sendOn();
      for (const r of filesWait.current.splice(0)) r(!failed);
    },
    [stopWaiting, sendOn],
  );
  const removeAdding = (key: string) => {
    goesOn();
    adding.current.get(key)?.cancel();
    endAdding(key);
  };

  const addFiles = useCallback(
    async (files: File[]) => {
      goesOn();
      const batch: { f: File; key: string; gone: Promise<null> }[] = [];
      for (const f of files) {
        if (f.size > MAX_ATTACH_BYTES) toastError(`"${f.name}" is larger than 25 MB, so it cannot be attached.`);
        else batch.push({ f, ...startAdding() });
      }
      setPending((p) => [...p, ...batch.map((b) => b.key)]);
      for (const { f, key, gone } of batch) {
        if (!adding.current.has(key)) continue;
        try {
          const data = await Promise.race([f.arrayBuffer(), gone]);
          if (!data) continue;
          const att = await Promise.race([
            call('compose.attachData', {
              filename: f.name || 'attachment',
              contentType: f.type || 'application/octet-stream',
              data: new Uint8Array(data),
            }),
            gone,
          ]);
          if (att) endAdding(key, [att]);
        } catch (e) {
          toastError(asAppError(e).message);
          endAdding(key, [], true);
        }
      }
    },
    [goesOn, endAdding],
  );

  const pickFiles = useCallback(async () => {
    goesOn();
    // The chosen files are copied after their window is closed, which can take a while. Send waits from the start; closing
    // waits, and the file shows, when this window is in use again (a little later, for Cancel ends at once).
    const { key, gone } = startAdding();
    let show: ReturnType<typeof setTimeout> | undefined;
    let removed = false;
    void gone.then(() => (removed = true));
    const back = () => {
      window.removeEventListener('focus', back);
      const mine = adding.current.get(key);
      if (!mine?.choosing) return; // (given up meanwhile)
      mine.choosing = undefined;
      show = setTimeout(() => adding.current.has(key) && setPending((p) => [...p, key]), 300);
    };
    adding.current.get(key)!.choosing = back;
    window.addEventListener('focus', back);
    const end = (files?: DraftAttachment[], failed?: boolean) => {
      window.removeEventListener('focus', back);
      clearTimeout(show);
      endAdding(key, files, failed);
    };
    try {
      end((await call('compose.pickFiles')).attachments);
    } catch (e) {
      if (!removed) toastError(asAppError(e).message);
      end([], true);
    }
  }, [goesOn, endAdding]);

  // ----- sending -----
  const trySend = useCallback(
    async (skip: SkipQuestions = {}, sendAt: number | null = null) => {
      if (sendingNow.current || sent.current) return;
      if (sendWait.current) {
        stopWaiting();
        if (sendAt === null) return; // (a chosen time takes its place)
      }
      setNotSent(false);
      // The two questions below ask again through this function: keep the chosen time.
      pendingSendAt.current = sendAt;
      setBanner(null);
      setToError(null);
      setFixError(null);
      const rt = withPending('to', to);
      const rc = withPending('cc', cc);
      const rb = withPending('bcc', bcc);
      const all: [RecipientKind, Address[], boolean][] = [['to', rt.list, rt.bad], ['cc', rc.list, rc.bad], ['bcc', rb.list, rb.bad]];
      // Typed text that is not a real address counts as an invalid address.
      const count = (l: Address[], bad: boolean) => l.filter((a) => !isValidAddress(a)).length + (bad ? 1 : 0);
      const invalid = all.reduce((n, [, l, bad]) => n + count(l, bad), 0);
      if (invalid > 0) {
        const kind = all.find(([, l, bad]) => count(l, bad) > 0)![0];
        if (kind === 'cc') setShowCc(true);
        if (kind === 'bcc') setShowBcc(true);
        setFixError({ kind, text: invalid === 1 ? 'Fix 1 invalid address' : `Fix ${invalid} invalid addresses` });
        return;
      }
      if (rt.list.length + rc.list.length + rb.list.length === 0) {
        setToError('Add at least one recipient');
        toInput.current?.focus();
        return;
      }
      if (total > MAX_ATTACH_BYTES) {
        setBanner(`The attachments are ${fileSize(total)}. Messages over 25 MB are rejected by most providers. Remove some files.`);
        return;
      }
      if (!skip.subject && !subject.trim()) {
        setConfirm('subject');
        return;
      }
      // (with a missing file the engine asks, and it knows the name)
      if (!skip.attach && !missingText && atts.length === 0 && adding.current.size === 0 && mentionsAttachment(editor.current?.getOwnText() ?? '')) {
        setConfirm('attach');
        return;
      }
      if (adding.current.size > 0) {
        // Goes on by itself when the files are in (endAdding). A close that waits for them too gives way.
        lateSave.current = null;
        closing.current = null;
        setSaveFail(null);
        setConfirm(null);
        sendWait.current = { skip, sendAt, mail: snapRef.current(false) };
        for (const a of adding.current.values()) a.choosing?.(); // (Send was pressed, so nobody is choosing files any more)
        setWaiting(true);
        setStatus(ADDING);
        return;
      }
      if (timer.current) clearTimeout(timer.current);
      sendingNow.current = true;
      setSending(true);
      try {
        if (sendAt !== null) {
          // Kept on this PC and sent at that time. The engine takes it out of Drafts: no discard needed.
          await call('scheduled.create', { draftId: draft.draftId, sendAt, draft: buildReq() });
          setDoneText(`Message scheduled for ${whenText(sendAt)}. You can close this window.`);
        } else {
          await call('compose.send', buildReq());
        }
        sent.current = true;
        handled.current = true;
        setSentDone(true);
        window.close();
      } catch (e) {
        sendingNow.current = false;
        setSending(false);
        const err = asAppError(e);
        const refused = err.message.endsWith(MISSING_HELP);
        if (err.message === missingText + MISSING_HELP) setMissingHelp(MISSING_HELP);
        else {
          setBanner(err.message);
          if (refused) setMissingHelp(null); // the engine knows of more files (one was lost since): only its words
        }
      }
    },
    [to, cc, bcc, total, missingText, subject, atts.length, buildReq, withPending, stopWaiting, draft.draftId],
  );
  const trySendRef = useRef(trySend);
  useEffect(() => {
    trySendRef.current = trySend;
  });
  // The message must not leave from behind one of these, and the window must not close.
  useEffect(() => {
    if (!linkDlg && !quick && !pickOpen && confirm !== 'discard') return;
    stopWaiting();
    closing.current = null;
  }, [linkDlg, quick, pickOpen, confirm, stopWaiting]);
  const keepWaiting = () => {
    flushSync(() => setConfirm(null));
    if (sendWait.current) sendWait.current.asked = false;
    sendOn(); // (the file may have come while the question was open)
  };
  const saveNow = useCallback(
    async () => {
      if (await save()) toast(coming() ? 'Draft saved. The file is still being added.' : 'Draft saved.');
    },
    [save],
  );

  // ----- discard -----
  const doDiscard = async () => {
    handled.current = true;
    if (timer.current) clearTimeout(timer.current);
    try {
      await call('compose.discard', { draftId: draft.draftId });
    } catch {
      /* the draft is gone from the screen anyway */
    }
    window.close();
  };
  const askDiscard = () => {
    const hasText = (editor.current?.getOwnText().trim().length ?? 0) > 0;
    const typed = pendingText.current.to.trim() || pendingText.current.cc.trim() || pendingText.current.bcc.trim();
    if (hasText || subject.trim() || atts.length > 0 || adding.current.size > 0 || typed || to.length + cc.length + bcc.length > 0) setConfirm('discard');
    else void doDiscard();
  };

  // ----- link -----
  const askLink = () => {
    editor.current?.saveSelection();
    setLinkDlg({ hasSelection: (editor.current?.selectedText().length ?? 0) > 0 });
  };

  // ----- quick replies (DESIGN-SPEC 3.13.4) -----
  const openQuick = () => {
    editor.current?.saveSelection();
    // The button is inside "..." in a very narrow window: anchor the menu to "..." then.
    const r = [...document.querySelectorAll('.ctool [data-quick], .ctool [data-more]')]
      .map((el) => el.getBoundingClientRect())
      .find((x) => x.width > 0);
    setQuick(r ? { x: r.left, y: r.bottom + 2 } : { x: 120, y: 90 });
  };
  const openQuickRef = useRef(openQuick);
  useEffect(() => {
    openQuickRef.current = openQuick;
  });
  const insertQuick = (text: string) => {
    setQuick(null);
    editor.current?.insertText(text);
  };

  // ----- Cc / Bcc rows -----
  const revealRow = useCallback((k: 'cc' | 'bcc') => {
    (k === 'cc' ? setShowCc : setShowBcc)(true);
    setAnim((a) => ({ ...a, [k]: true }));
    setTimeout(() => (k === 'cc' ? ccInput : bccInput).current?.focus(), 0);
  }, []);
  const hideRow = (k: 'cc' | 'bcc') => {
    (k === 'cc' ? setShowCc : setShowBcc)(false);
    setTimeout(() => toInput.current?.focus(), 0);
  };
  const toggleRow = (k: 'cc' | 'bcc') => {
    const shown = k === 'cc' ? showCc : showBcc;
    const has = (k === 'cc' ? cc : bcc).length > 0;
    if (!shown) revealRow(k);
    else if (has) (k === 'cc' ? ccInput : bccInput).current?.focus();
    else hideRow(k);
  };

  // ----- shortcuts -----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey && k === 'enter') || (e.altKey && !e.ctrlKey && k === 's')) {
        e.preventDefault();
        if (document.querySelector('.modal')) return; // (the message does not go from behind a question)
        if (e.ctrlKey && e.shiftKey) sendBtn.current?.openMenu();
        else if (!e.repeat) void trySendRef.current();
      } else if (e.ctrlKey && !e.shiftKey && k === 's') {
        e.preventDefault();
        void saveNow();
      } else if (e.ctrlKey && !e.shiftKey && k === 'k') {
        e.preventDefault();
        askLink();
      } else if (e.ctrlKey && e.shiftKey && k === 'q') {
        e.preventDefault();
        openQuickRef.current();
      } else if (e.ctrlKey && e.shiftKey && k === 'h') {
        e.preventDefault();
        void pickFiles();
      } else if (e.ctrlKey && e.shiftKey && k === 'c') {
        e.preventDefault();
        revealRow('cc');
      } else if (e.ctrlKey && e.shiftKey && k === 'b') {
        e.preventDefault();
        revealRow('bcc');
      } else if (e.key === 'Escape' && !document.querySelector('.modal, .qr-pop') && !useMenu.getState().menu) {
        e.preventDefault();
        void closeWindow();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveNow, pickFiles, closeWindow, revealRow]);

  // ----- From picker -----
  const changeFrom = (next: Account) => {
    if (next.id === accountId) return;
    const old = accounts.find((a) => a.id === accountId);
    editor.current?.swapSignature(signatureHtml(old?.signature), signatureHtml(next.signature));
    setAccountId(next.id);
  };
  const openFromMenu = (el: HTMLElement) =>
    openMenuAt(
      el,
      accounts.map((a) => {
        const kind = syncKindOf(statuses[a.id], false, online);
        const bad = kind === 'auth';
        return {
          label: `${a.displayName} <${a.email}>${bad ? ' (sign in again)' : !a.enabled ? ' (turned off)' : ''}`,
          disabled: !usable(a, bad),
          onSelect: () => changeFrom(a),
        };
      }),
    );

  const move = (a: Address, from: RecipientKind, target: RecipientKind) => {
    const set = { to: setTo, cc: setCc, bcc: setBcc };
    const cur = { to, cc, bcc };
    set[from](cur[from].filter((x) => x !== a));
    set[target](addAddresses(cur[target], [a]));
    if (target === 'cc') setShowCc(true);
    if (target === 'bcc') setShowBcc(true);
  };

  const accountBad = useMemo(
    () => (account ? syncKindOf(statuses[account.id], false, online) === 'auth' : false),
    [account, statuses, online],
  );

  return (
    <div
      className="app cmp"
      onDragEnter={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        dragDepth.current++;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        dragDepth.current = 0;
        setDragging(false);
        // (Dropped on the text: the editor took them already.)
        if (e.dataTransfer.files.length > 0 && !e.defaultPrevented) {
          e.preventDefault();
          void addFiles(Array.from(e.dataTransfer.files));
        }
      }}
    >
      <header className="titlebar ctitle" role="banner">
        <span className="appico" aria-hidden="true">
          <Icon name="edit" />
        </span>
        <b><bdi>{title}</bdi></b>
        <span className="cstatus" role="status">
          {[notSent ? NOT_SENT : '', status].filter(Boolean).join('. ')}
        </span>
      </header>

      <div className="ctool" role="toolbar" aria-label="Message actions">
        <SendButton
          ref={sendBtn}
          busy={sending}
          waiting={waiting ? ADDING : null}
          disabled={sentDone || accountBad}
          sameTime={pausedFor}
          limitReached={scheduledTotal >= MAX_SCHEDULED}
          onSend={() => void trySend()}
          onSendLater={(at) => void trySend({}, at)}
          onPick={() => setPickOpen(true)}
        />
        <Button variant="subtle" icon="clip" className="c-attach" aria-label="Attach" onClick={() => void pickFiles()} title="Attach files (Ctrl+Shift+H)">
          <span className="lbl">Attach</span>
        </Button>
        <Button
          variant="subtle"
          icon="msg-text"
          className="c-quick"
          aria-label="Quick replies"
          aria-haspopup="menu"
          aria-expanded={quick !== null}
          data-quick=""
          title="Quick replies (Ctrl+Shift+Q)"
          onMouseDown={() => editor.current?.saveSelection()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setQuick({ x: r.left, y: r.bottom + 2 });
          }}
        >
          <span className="lbl">Quick replies</span>
        </Button>
        <span style={{ marginLeft: 'auto' }} />
        <Button variant="subtle" icon="trash" className="c-discard" aria-label="Discard" onClick={askDiscard} title="Discard this message">
          <span className="lbl">Discard</span>
        </Button>
        <Button
          variant="subtle"
          icon="save"
          className="c-save"
          aria-label="Save"
          onClick={() => void saveNow()}
          title="Save draft (Ctrl+S)"
        >
          <span className="lbl">Save</span>
        </Button>
        <IconButton
          icon="more"
          label="More actions"
          className="c-more"
          data-more=""
          aria-haspopup="menu"
          onMouseDown={() => editor.current?.saveSelection()}
          onClick={(e) =>
            openMenuAt(e.currentTarget, [
              { label: 'Quick replies', icon: 'msg-text', hint: 'Ctrl+Shift+Q', onSelect: () => openQuickRef.current() },
              { label: 'Discard', icon: 'trash', onSelect: askDiscard },
            ])
          }
        />
      </div>

      {pausedFor !== null ? (
        <div className="cstrip" role="status">
          <Icon name="clock" />
          <span>
            This message was scheduled for {whenText(pausedFor)}. Scheduling is paused while you edit. Send it now, or use Send later.
          </span>
        </div>
      ) : null}
      {banner ? (
        <Banner tone="danger" onDismiss={() => setBanner(null)} className="cbanner">
          {banner}
        </Banner>
      ) : null}
      {missingText && missingHelp !== null && !sentDone ? (
        <Banner tone="danger" onDismiss={() => setMissingHelp(null)} className="cbanner">
          <div className="cb-files">{missingText}</div>
          {missingHelp}
        </Banner>
      ) : null}
      {accountBad && account ? (
        <Banner tone="warning" className="cbanner">
          {account.displayName} needs you to sign in again before it can send mail. Choose another account in From, or sign in again from the main window.
        </Banner>
      ) : null}
      {total > WARN_ATTACH_BYTES && total <= MAX_ATTACH_BYTES ? (
        <Banner tone="warning" className="cbanner">
          Attachments are {fileSize(total)}. Some providers reject files over 25 MB.
        </Banner>
      ) : null}

      <div className="cfields">
        <div className="crow">
          <label id="from-lbl">From</label>
          {accounts.length > 1 ? (
            <button
              type="button"
              className="fromsel"
              aria-haspopup="menu"
              aria-labelledby="from-lbl from-val"
              onClick={(e) => openFromMenu(e.currentTarget)}
            >
              {account ? <AccountBadge color={colorOf(account.id)} name={account.displayName} letter={account.badge} /> : null}
              <span id="from-val" className="fv">
                {account ? `${account.displayName} <${account.email}>` : 'Choose an account'}
              </span>
              <Icon name="chev-d" />
            </button>
          ) : (
            <div className="fromsel static" id="from-val">
              {account ? <AccountBadge color={colorOf(account.id)} name={account.displayName} letter={account.badge} /> : null}
              <span className="fv">{account ? `${account.displayName} <${account.email}>` : ''}</span>
            </div>
          )}
        </div>
        <RecipientField
          kind="to"
          onPending={onPending}
          value={to}
          onChange={(v) => {
            setTo(v);
            setToError(null);
          }}
          onMove={(a, k) => move(a, 'to', k)}
          inputRef={toInput}
          accountId={accountId}
          exclude={excluded}
          error={toError ?? (fixError?.kind === 'to' ? fixError.text : null)}
          extra={
            alwaysShow ? null : (
              <span className="cc">
                <button
                  type="button"
                  className="cbtn"
                  aria-pressed={showCc}
                  aria-label="Add Cc recipients"
                  title="Add Cc (Ctrl+Shift+C)"
                  onClick={() => toggleRow('cc')}
                >
                  Cc
                </button>
                <button
                  type="button"
                  className="cbtn"
                  aria-pressed={showBcc}
                  aria-label="Add Bcc (hidden copy) recipients"
                  aria-describedby="bcc-explain"
                  title="Add Bcc - hidden copy. Other recipients can't see these addresses. (Ctrl+Shift+B)"
                  onClick={() => toggleRow('bcc')}
                >
                  Bcc
                </button>
                <span id="bcc-explain" className="sr-only">
                  Hidden copy: other recipients can&apos;t see these addresses.
                </span>
              </span>
            )
          }
        />
        {showCc ? (
          <RecipientField kind="cc" onPending={onPending} className={anim.cc ? 'crow-in' : undefined} onHide={alwaysShow ? undefined : () => hideRow('cc')} value={cc} onChange={setCc} onMove={(a, k) => move(a, 'cc', k)} inputRef={ccInput} accountId={accountId} exclude={excluded} error={fixError?.kind === 'cc' ? fixError.text : null} />
        ) : null}
        {showBcc ? (
          <RecipientField kind="bcc" onPending={onPending} className={anim.bcc ? 'crow-in' : undefined} placeholder="Hidden copy: other recipients can't see these addresses" onHide={alwaysShow ? undefined : () => hideRow('bcc')} value={bcc} onChange={setBcc} onMove={(a, k) => move(a, 'bcc', k)} inputRef={bccInput} accountId={accountId} exclude={excluded} error={fixError?.kind === 'bcc' ? fixError.text : null} />
        ) : null}
        <div className="crow">
          <label htmlFor="subject">Subject</label>
          <input
            id="subject"
            ref={subjectInput}
            className="subj"
            value={subject}
            autoComplete="off"
            onChange={(e) => setSubject(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                editor.current?.focusStart();
              }
            }}
          />
        </div>
      </div>

      <FormatBar state={fmt} onExec={(c) => editor.current?.exec(c)} onLink={askLink} />
      <div className="ebox scroll" onClick={(e) => { if (e.target === e.currentTarget) editor.current?.focus(); }}>
        <RichEditor
          ref={editor}
          initialHtml={draft.html}
          label="Message body"
          onChange={changed}
          onFiles={(f) => void addFiles(f)}
          onToolbarState={setFmt}
        />
      </div>

      {atts.length > 0 || pending.length > 0 ? (
        <div className="catts" role="list" aria-label="Attachments">
          {atts.map((a) => (
            <span key={a.tokenId} className="catt" role="listitem">
              <Icon name="file" />
              <span className="n" title={a.filename}>{a.filename}</span>
              <span className="z">{fileSize(a.size)}</span>
              <IconButton
                icon="x"
                label={`Remove ${a.filename}`}
                size="xs"
                onClick={() => {
                  goesOn();
                  setAtts((l) => l.filter((x) => x.tokenId !== a.tokenId));
                }}
              />
            </span>
          ))}
          {pending.map((k) => (
            <span key={k} className="catt" role="listitem" aria-busy="true">
              <i className="spin" />
              <span className="n">{ADDING}</span>
              <IconButton icon="x" label="Remove the file that is being added" size="xs" onClick={() => removeAdding(k)} />
            </span>
          ))}
        </div>
      ) : null}

      {dragging ? (
        <div className="cdrop" aria-hidden="true">
          <div>Drop files to attach</div>
        </div>
      ) : null}

      {confirm === 'subject' ? (
        <Dialog title="Send without a subject?" size="sm" onClose={() => setConfirm(null)} initialFocus=".foot .btn:not(.primary)">
          <p>This message has no subject.</p>
          <div className="foot">
            <Button onClick={() => { setConfirm(null); subjectInput.current?.focus(); }}>Cancel</Button>
            <Button variant="primary" onClick={() => { setConfirm(null); void trySend({ subject: true }, pendingSendAt.current); }}>
              Send anyway
            </Button>
          </div>
        </Dialog>
      ) : null}
      {confirm === 'attach' ? (
        <Dialog title="Forgot the attachment?" size="sm" onClose={() => setConfirm(null)} initialFocus=".foot .btn:not(.primary)">
          <p>You wrote &ldquo;attached&rdquo; but there is no attachment.</p>
          <div className="foot">
            <Button onClick={() => { setConfirm(null); void pickFiles(); }}>Attach a file</Button>
            <Button variant="primary" onClick={() => { setConfirm(null); void trySend({ attach: true }, pendingSendAt.current); }}>
              Send anyway
            </Button>
          </div>
        </Dialog>
      ) : null}
      {confirm === 'discard' ? (
        <Dialog title="Discard this message?" size="sm" onClose={() => setConfirm(null)} initialFocus=".foot .btn:not(.danger)">
          <p>The draft will be deleted for good. This cannot be undone.</p>
          <div className="foot">
            <Button onClick={() => setConfirm(null)}>Keep editing</Button>
            <Button variant="danger" onClick={() => { setConfirm(null); void doDiscard(); }}>
              Discard
            </Button>
          </div>
        </Dialog>
      ) : null}
      {confirm === 'leave' && waiting ? (
        <Dialog title="This message is not sent yet." size="sm" onClose={keepWaiting} initialFocus=".foot .btn.primary">
          <p>A file is still being added. If you close now, the message stays in Drafts.</p>
          <div className="foot">
            <Button onClick={() => { setConfirm(null); stopWaiting(); void closeWindow(); }}>Close without sending</Button>
            <Button variant="primary" onClick={keepWaiting}>
              Keep waiting
            </Button>
          </div>
        </Dialog>
      ) : null}
      {saveFail?.file ? (
        <Dialog title="A file is still being added." size="md" onClose={keepEditing} initialFocus=".foot .btn.primary">
          <p>If you close now, it is not attached.</p>
          <div className="foot">
            <Button
              onClick={() => {
                leaveDialog();
                for (const k of [...adding.current.keys()]) removeAdding(k);
                void closeWindow();
              }}
            >
              Close without the file
            </Button>
            <Button onClick={keepEditing}>Keep editing</Button>
            <Button
              variant="primary"
              onClick={() => {
                leaveDialog();
                void closeWindow();
              }}
            >
              Keep waiting
            </Button>
          </div>
        </Dialog>
      ) : null}
      {saveFail && !saveFail.file ? (
        <Dialog title="This draft could not be saved." size="md" onClose={keepEditing} initialFocus=".foot .btn.primary">
          {saveFail.reason ? <p>{saveFail.reason}</p> : null}
          <div className="foot">
            <Button onClick={closeNow}>
              Close without saving
            </Button>
            <Button onClick={keepEditing}>Keep editing</Button>
            <Button
              variant="primary"
              onClick={() => {
                leaveDialog();
                void closeWindow();
              }}
            >
              Try again
            </Button>
          </div>
        </Dialog>
      ) : null}
      {pickOpen ? (
        <SchedulePickerDialog
          mode="schedule"
          initial={pausedFor}
          total={scheduledTotal}
          onClose={() => setPickOpen(false)}
          onConfirm={(at) => {
            setPickOpen(false);
            void trySend({}, at);
          }}
        />
      ) : null}
      {linkDlg ? (
        <LinkDialog
          hasSelection={linkDlg.hasSelection}
          onClose={() => {
            setLinkDlg(null);
            editor.current?.focus();
          }}
          onInsert={(url, text) => {
            setLinkDlg(null);
            editor.current?.insertLink(url, text);
          }}
        />
      ) : null}
      {sentDone ? (
        <div className="cdrop on-sent" role="status">
          <div>{doneText}</div>
        </div>
      ) : null}
      {quick ? (
        <Suspense fallback={null}>
          <QuickReplyMenu
            accountId={accountId}
            x={quick.x}
            y={quick.y}
            onPick={insertQuick}
            onClose={() => {
              setQuick(null);
              editor.current?.focus();
            }}
          />
        </Suspense>
      ) : null}
      <MenuHost />
      <ToastHost />
    </div>
  );
}

function LinkDialog({
  hasSelection,
  onClose,
  onInsert,
}: {
  hasSelection: boolean;
  onClose: () => void;
  onInsert: (url: string, text?: string) => void;
}) {
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const submit = () => {
    const u = normalizeUrl(url);
    if (!u) {
      setErr('Enter a web address (like example.com) or an email address.');
      return;
    }
    onInsert(u, text);
  };
  return (
    <Dialog title="Insert link" size="sm" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="field">
          <label htmlFor="link-url">Web address</label>
          <input id="link-url" className={`inp ${err ? 'err' : ''}`} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" autoComplete="off" aria-invalid={err ? true : undefined} />
          {err ? <div className="bad"><Icon name="warn" />{err}</div> : null}
        </div>
        {!hasSelection ? (
          <div className="field">
            <label htmlFor="link-text">Text to show (optional)</label>
            <input id="link-text" className="inp" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" />
          </div>
        ) : null}
        <div className="foot">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!url.trim()}>
            Insert
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
