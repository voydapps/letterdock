import { memo, useEffect, useRef, useState } from 'react';
import type { AppError, MessageBody, MessageHeader } from '../../../../shared/ipc';
import { personAddress, subjectLine } from '../../../../shared/personName';
import { Icon } from '../../components/Icon';
import { Banner, Button, Dialog, Skeleton } from '../../components/ui';
import { neverUnread, useApp } from '../../store/app';
import { tipOfThisStart, tips } from './tips';
import { openIdOf, useList, type ListItem } from '../../store/list';
import { useUi } from '../../store/ui';
import { useAccountColor } from '../../lib/hooks';
import { useFileMode } from './fileMode';
import { useColorChoice, type ColorToggle } from './colorChoice';
import { applyToMessages, deleteMessages, roleOf } from '../../lib/actions';
import { registerPrintSource } from '../../lib/print';
import { asAppError, call } from '../../lib/api';
import { reportActionError, toast } from '../../store/toasts';
import { folderLabel } from '../sidebar/Sidebar';
import { ConversationPane, ConversationView } from './ConversationView';
import { isHeld, releaseOnInput, useCountOpenOnRelease } from '../../lib/autoOpen';
import { MutedNotice, RepliedNote, SnoozedBanner, UnsubscribeMemory, useUnsubscribe } from './notices';
import { Toolbar } from './Toolbar';
import { HeaderBlock } from './HeaderBlock';
import { BodyView } from './BodyView';
import { Attachments } from './Attachments';
import { senderName } from '../../lib/format';

type BodyState =
  | { status: 'loading' }
  | { status: 'error'; error: AppError }
  | { status: 'ready'; body: MessageBody };

// The pane reads only what it shows: a change to another row of the list, or a window being resized, does not
// draw the open mail again.
export const ReadingPane = memo(function ReadingPane() {
  const selectedIds = useList((s) => s.selectedIds);
  // While rows are ticked the pane keeps showing what it showed; the list's bar says what is ticked.
  const boxMode = useList((s) => s.boxMode);
  const heldId = useList((s) => s.heldId);
  const openId = openIdOf({ selectedIds, boxMode, heldId });
  const several = !boxMode && selectedIds.length >= 2;
  const preset = useApp((s) => (s.settings?.shortcutPreset === 'gmail' ? 'gmail' : 'outlook'));
  const mode = useUi((s) => s.mode);
  const readerOpen = useUi((s) => s.readerOpen);

  const header = useList((s) => (openId === null ? undefined : s.items.find((m) => m.id === openId)));
  const items = useList((s) => (several ? s.items : null));
  const search = useList((s) => s.search !== null);
  const groupSetting = useApp((s) => !!s.settings?.groupConversations);

  let content;
  if (items) content = <MultiCard ids={selectedIds} items={items} />;
  else if (openId === null || !header) {
    content = (
      <div className="empty" style={{ height: '100%' }}>
        <Icon name="mail" size={48} />
        <h3>Select a message to read it</h3>
        <p className="tip">{tips(preset)[tipOfThisStart()]}</p>
      </div>
    );
  } else if (header.conv) content = <ConversationPane key={header.conv.threadId} item={header} />;
  else if (search && groupSetting && header.threadId) content = <SearchMessage key={openId} header={header} />;
  else content = <MessageView key={openId} header={header} />;

  return (
    <main
      className="reading"
      aria-label="Message"
      id="pane-reading"
      style={{ containerType: 'inline-size' }}
      onPointerDownCapture={releaseOnInput}
      onKeyDownCapture={releaseOnInput}
      onWheelCapture={releaseOnInput}
    >
      {mode === 'narrow' && readerOpen && !several ? (
        <div style={{ padding: '4px 8px', borderBottom: '1px solid var(--border)' }}>
          <button type="button" className="tbtn" onClick={() => useUi.setState({ readerOpen: false })}>
            <Icon name="back" size={20} /> Back
          </button>
        </div>
      ) : null}
      {content}
    </main>
  );
});

/** A search result with "Show conversation (N)" under the subject (DESIGN-SPEC 3.10.5). */
function SearchMessage({ header }: { header: MessageHeader }) {
  const [count, setCount] = useState<number | null>(null);
  const [showing, setShowing] = useState(false);
  const threadId = header.threadId;
  useEffect(() => {
    if (!threadId) return;
    let alive = true;
    call('conversations.get', { threadId, accountId: header.accountId })
      .then((r) => alive && setCount(r.count))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [threadId, header.accountId]);
  if (showing && threadId) {
    return <ConversationView threadId={threadId} accountId={header.accountId} foundIn={header.folderId} onBack={() => setShowing(false)} />;
  }
  return (
    <MessageView
      header={header}
      underSubject={
        count !== null && count > 1 ? (
          <Button size="sm" variant="subtle" icon="stack" onClick={() => setShowing(true)}>
            Show conversation ({count})
          </Button>
        ) : null
      }
    />
  );
}

function MultiCard({ ids, items }: { ids: number[]; items: ListItem[] }) {
  const grouped = useList((s) => s.grouped);
  const sel = items.filter((m) => ids.includes(m.id));
  const sameAccount = new Set(sel.map((m) => m.accountId)).size <= 1;
  const allRead = sel.every((m) => m.seen);
  const own = sel.length > 0 && sel.every((m) => m.draft || neverUnread(m.folderId));
  const allFlagged = sel.every((m) => m.flagged);
  return (
    <div className="empty" style={{ height: '100%' }}>
      <Icon name="stack" size={48} />
      <h3>
        {ids.length} {grouped ? 'conversations' : 'messages'} selected
      </h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', marginTop: 8 }}>
        <Button icon="trash" onClick={() => deleteMessages(ids)}>Delete</Button>
        <Button icon="archive" onClick={() => void applyToMessages(ids, { type: 'archive' })}>Archive</Button>
        <Button icon="folder" disabled={!sameAccount} onClick={() => useUi.getState().set({ moveDialog: ids })}>
          Move
        </Button>
        {own ? null : (
          <Button icon="unread" onClick={() => void applyToMessages(ids, { type: 'markRead', read: !allRead })}>
            {allRead ? 'Mark unread' : 'Mark read'}
          </Button>
        )}
        <Button icon="flag" onClick={() => void applyToMessages(ids, { type: 'flag', flagged: !allFlagged })}>
          {allFlagged ? 'Unflag' : 'Flag'}
        </Button>
        <Button variant="subtle" onClick={() => useList.getState().clearSelection()}>Clear selection</Button>
      </div>
      {!sameAccount ? <p>Messages are in different accounts, so they cannot be moved together.</p> : null}
    </div>
  );
}

/**
 * One message: toolbar, header, body, attachments. Used by the reading pane and by the message window
 * (`windowMode`, DESIGN-SPEC 3.9). In the window, `gone` means the message was moved or deleted elsewhere.
 */
export function MessageView({
  header,
  windowMode = false,
  gone = false,
  underSubject = null,
}: {
  header: MessageHeader;
  windowMode?: boolean;
  gone?: boolean;
  /** Something small shown under the subject (the "Show conversation" button of a search result). */
  underSubject?: React.ReactNode;
}) {
  const accounts = useApp((s) => s.accounts);
  const folders = useApp((s) => s.folders);
  const markDelaySetting = useApp((s) => s.settings?.markReadDelayMs ?? 1500);
  // A message window marks the message as read at once, unless the setting is "Never".
  const markDelay = windowMode && markDelaySetting >= 0 ? 0 : markDelaySetting;
  const epoch = useApp((s) => s.epoch);
  const colorOf = useAccountColor();
  const file = useFileMode();
  const [state, setState] = useState<BodyState>(file ? { status: 'ready', body: file.message.body } : { status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [details, setDetails] = useState(false);
  const [imagesLoaded, setImagesLoaded] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const remoteImages = useApp((s) => s.settings?.remoteImages ?? 'block');
  const [showSource, setShowSource] = useState(false);
  // A new message starts fresh (keyed view).
  const { colorOverride, autoFallback, setAutoFallback, setColorInfo, toggle: toggleColors } = useColorChoice();
  const account = accounts.find((a) => a.id === header.accountId);
  const folder = folders.find((f) => f.id === header.folderId);
  // Unsubscribe options come from the stored headers when the message opens (DESIGN-SPEC 3.13.1). Not for Sent, Drafts or the message window.
  const mailRole = folder?.role;
  const outgoing = header.draft || mailRole === 'drafts' || mailRole === 'sent';
  const unsub = useUnsubscribe(header, !windowMode && !outgoing && state.status === 'ready');
  // Gives Ctrl+P and the Print buttons the sanitized light body of the message on screen.
  const printRef = useRef<() => string | undefined | null>(() => null);
  useEffect(
    () => registerPrintSource({ messageId: header.id, ...(file ? { emlToken: file.token } : {}), getBodyHtml: () => printRef.current() }),
    [header.id, file],
  );

  useEffect(() => {
    if (file) return; // a file message arrives with the window
    let alive = true;
    call('messages.get', { messageId: header.id, ...(isHeld(header.id) ? { auto: true } : {}) })
      .then((body) => alive && setState({ status: 'ready', body }))
      .catch((e) => alive && setState({ status: 'error', error: asAppError(e) }));
    return () => {
      alive = false;
    };
  }, [header.id, attempt, epoch, file]);

  // Mark as read after the delay from Settings (-1 = never, 0 = right away).
  // The timer starts once, when the message is opened (or has loaded). It does not start again when the seen flag
  // changes, so "Mark as unread" on the open message stays. Opening a message anew remounts this view (keyed).
  const seen = header.seen;
  const ready = state.status === 'ready';
  // Opened by itself after a delete ("Open the next message"): no timer until the user touches it.
  const held = useList((s) => s.autoId === header.id) && !windowMode;
  useCountOpenOnRelease(header.id, held);
  const seenRef = useRef(seen);
  // The flag went from read to unread while this message was open: the user did it, so do not read it again by timer.
  const markedUnreadRef = useRef(false);
  const autoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (seenRef.current && !seen) markedUnreadRef.current = true;
    seenRef.current = seen;
    // The user (or another window) changed the flag while the timer was waiting: drop the timer.
    if (autoTimer.current !== null) {
      clearTimeout(autoTimer.current);
      autoTimer.current = null;
    }
  }, [seen]);
  useEffect(() => {
    if (!ready || held || markDelay < 0 || seenRef.current || markedUnreadRef.current) return;
    const h = setTimeout(() => {
      autoTimer.current = null;
      void applyToMessages([header.id], { type: 'markRead', read: true });
    }, markDelay);
    autoTimer.current = h;
    return () => {
      clearTimeout(h);
      autoTimer.current = null;
    };
  }, [ready, held, markDelay, header.id]);

  const body = state.status === 'ready' ? state.body : null;
  // Images load by themselves for senders the user allowed, when Settings says so.
  const autoImages = !!body?.senderImagesAllowed && remoteImages === 'allowKnownSenders';
  // "Always load from sender" is for mailbox mail; a file only has "Load images" (this window).
  const senderAddress = file ? null : (header.from?.address ?? null);

  const alwaysLoad = async () => {
    if (!senderAddress) return;
    try {
      await call('senders.allowImages', { address: senderAddress, allow: true });
      if (remoteImages === 'block') await useApp.getState().updateSettings({ remoteImages: 'allowKnownSenders' });
      setImagesLoaded(true);
      toast(`Images from ${personAddress(senderAddress)} will load automatically. Change this in Settings, Privacy.`);
    } catch (e) {
      reportActionError(e);
    }
  };

  const notices = (
    <>
      {windowMode ? null : <UnsubscribeMemory header={header} u={unsub} />}
      <MutedNotice header={header} />
    </>
  );

  return (
    <>
      <Toolbar
        header={header}
        unsub={unsub}
        onSource={() => setShowSource(true)}
        colorToggle={toggleColors}
        windowMode={windowMode}
        gone={gone}
        file={file}
      />
      {gone ? (
        <div className="rbanner gone" role="status">
          <span className="ic"><Icon name="info" size={20} /></span>
          <div style={{ flex: 1 }}>This message was moved or deleted.</div>
        </div>
      ) : null}
      <div className="rbody">
        <div className="rin centered">
          <div className="rsub"><bdi>{subjectLine(header.subject)}</bdi></div>
          {underSubject ? <div className="rsub-extra">{underSubject}</div> : null}
          <HeaderBlock
            header={header}
            body={body}
            account={account}
            folderName={folder ? folderLabel(folder) : ''}
            color={account ? colorOf(account.id) : 'var(--accent)'}
            details={details}
            onToggle={() => setDetails((d) => !d)}
            unsub={windowMode ? null : unsub}
          />
          {outgoing ? null : <RepliedNote answered={header.answered} forwarded={header.forwarded} />}
          {header.snoozedUntil ? <SnoozedBanner header={header} /> : null}
          {state.status !== 'ready' ? notices : null}
          {state.status === 'loading' ? (
            <div className="mbody-skel" aria-busy="true" aria-label="Loading message">
              {[90, 100, 80, 95, 60, 85].map((w, i) => (
                <Skeleton key={i} w={`${w}%`} h={12} />
              ))}
            </div>
          ) : state.status === 'error' ? (
            <div style={{ marginTop: 16 }}>
              <Banner
                tone="danger"
                actions={
                  <>
                    <Button size="sm" onClick={() => { setState({ status: 'loading' }); setAttempt((n) => n + 1); }}>Retry</Button>
                    <button type="button" className="link" onClick={() => setShowSource(true)}>
                      View source
                    </button>
                  </>
                }
              >
                {state.error.code === 'HOST_UNREACHABLE' || state.error.code === 'TIMEOUT'
                  ? "This message isn't available offline. Connect to the internet to read it."
                  : `Couldn't load this message. ${state.error.message}`}
              </Banner>
            </div>
          ) : (
            <BodyView
              body={state.body}
              imagesLoaded={imagesLoaded || autoImages}
              bannerDismissed={bannerDismissed}
              senderAddress={senderAddress}
              onLoadImages={() => setImagesLoaded(true)}
              onAlways={() => void alwaysLoad()}
              onDismiss={() => setBannerDismissed(true)}
              colorOverride={colorOverride}
              autoFallback={autoFallback}
              onAutoFallback={() => setAutoFallback(true)}
              onColorInfo={setColorInfo}
              onToggleColors={toggleColors?.button ? toggleColors.run : null}
              printRef={printRef}
              toggleLabel={toggleColors?.button ? { label: toggleColors.label, icon: toggleColors.icon } : null}
              notices={notices}
              trackerNote={!outgoing}
            />
          )}
          {body ? <Attachments list={body.attachments.filter((a) => !a.inline)} sender={file || !header.from ? null : senderName(header.from)} /> : null}
        </div>
      </div>
      {showSource ? <SourceDialog id={header.id} onClose={() => setShowSource(false)} /> : null}
    </>
  );
}

export function SourceDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const file = useFileMode();
  const [src, setSrc] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    (file ? call('eml.rawSource', { token: file.token }) : call('messages.rawSource', { messageId: id }))
      .then((r) => setSrc(r.source))
      .catch((e) => setErr(asAppError(e).message));
  }, [id, file]);
  return (
    <Dialog title="Message source" size="lg" onClose={onClose}>
      {err ? (
        <Banner tone="danger">{err}</Banner>
      ) : src === null ? (
        <Skeleton h={160} />
      ) : (
        <pre
          tabIndex={0}
          style={{ fontFamily: 'var(--mono)', fontSize: 12, maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', background: 'var(--bg-alt)', padding: 12, borderRadius: 8 }}
        >
          {src.slice(0, 200_000)}
        </pre>
      )}
      <div className="foot">
        <Button onClick={onClose}>Close</Button>
      </div>
    </Dialog>
  );
}

/**
 * A loaded message body with its own state for images and dark-mode colors, and its attachments.
 * Used by the cards of a conversation and by the read-only view of a scheduled message.
 */
export function BodyPanel({ body, senderAddress, sender = null, attachments, trackerNote = true, colorRef }: { body: MessageBody; senderAddress: string | null; sender?: string | null; attachments?: React.ReactNode; trackerNote?: boolean; colorRef?: React.RefObject<ColorToggle | null> }) {
  const remoteImages = useApp((s) => s.settings?.remoteImages ?? 'block');
  const [imagesLoaded, setImagesLoaded] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const { colorOverride, autoFallback, setAutoFallback, setColorInfo, toggle: toggleColors } = useColorChoice();
  const printRef = useRef<() => string | undefined | null>(() => null);
  // The "..." menu of a conversation card reads the choice when it opens.
  useEffect(() => {
    if (colorRef) colorRef.current = toggleColors;
  });
  const autoImages = !!body.senderImagesAllowed && remoteImages === 'allowKnownSenders';
  const alwaysLoad = async () => {
    if (!senderAddress) return;
    try {
      await call('senders.allowImages', { address: senderAddress, allow: true });
      if (remoteImages === 'block') await useApp.getState().updateSettings({ remoteImages: 'allowKnownSenders' });
      setImagesLoaded(true);
      toast(`Images from ${personAddress(senderAddress)} will load automatically. Change this in Settings, Privacy.`);
    } catch (e) {
      reportActionError(e);
    }
  };
  return (
    <>
      <BodyView
        body={body}
        imagesLoaded={imagesLoaded || autoImages}
        bannerDismissed={bannerDismissed}
        senderAddress={senderAddress}
        onLoadImages={() => setImagesLoaded(true)}
        onAlways={() => void alwaysLoad()}
        onDismiss={() => setBannerDismissed(true)}
        colorOverride={colorOverride}
        autoFallback={autoFallback}
        onAutoFallback={() => setAutoFallback(true)}
        onColorInfo={setColorInfo}
        onToggleColors={toggleColors?.button ? toggleColors.run : null}
        printRef={printRef}
        toggleLabel={toggleColors?.button ? { label: toggleColors.label, icon: toggleColors.icon } : null}
        trackerNote={trackerNote}
      />
      {attachments ?? <Attachments list={body.attachments.filter((a) => !a.inline)} sender={sender} />}
    </>
  );
}

/**
 * The body of one open card in a conversation (DESIGN-SPEC 3.10.4): the same picture, images and
 * attachments as a single message, without the toolbar and the subject (the card has its own header).
 */
export function CardBody({ header, held = false, colorRef }: { header: MessageHeader; held?: boolean; colorRef?: React.RefObject<ColorToggle | null> }) {
  const epoch = useApp((s) => s.epoch);
  const [state, setState] = useState<BodyState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const heldRef = useRef(held);
  useEffect(() => {
    heldRef.current = held;
  }, [held]);
  useCountOpenOnRelease(header.id, held);

  useEffect(() => {
    let alive = true;
    call('messages.get', { messageId: header.id, ...(heldRef.current ? { auto: true } : {}) })
      .then((body) => alive && setState({ status: 'ready', body }))
      .catch((e) => alive && setState({ status: 'error', error: asAppError(e) }));
    return () => {
      alive = false;
    };
  }, [header.id, attempt, epoch]);

  if (state.status === 'loading')
    return (
      <div className="mbody-skel" aria-busy="true" aria-label="Loading message">
        {[90, 100, 80, 95, 60, 85].map((w, i) => (
          <Skeleton key={i} w={`${w}%`} h={12} />
        ))}
      </div>
    );
  if (state.status === 'error')
    return (
      <div style={{ marginTop: 12 }}>
        <Banner
          tone="danger"
          actions={
            <Button size="sm" onClick={() => { setState({ status: 'loading' }); setAttempt((n) => n + 1); }}>
              Retry
            </Button>
          }
        >
          {state.error.code === 'HOST_UNREACHABLE' || state.error.code === 'TIMEOUT'
            ? "This message isn't available offline. Connect to the internet to read it."
            : `Couldn't load this message. ${state.error.message}`}
        </Banner>
      </div>
    );
  const role = roleOf(header);
  return <BodyPanel colorRef={colorRef} body={state.body} senderAddress={header.from?.address ?? null} sender={header.from ? senderName(header.from) : null} trackerNote={role !== 'sent' && role !== 'drafts' && !header.draft} />;
}

export { cleanUpEntry } from './Toolbar';
