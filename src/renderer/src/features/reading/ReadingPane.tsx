import { useEffect, useMemo, useRef, useState } from 'react';
import type { Account, AppError, AttachmentInfo, MessageBody, MessageHeader } from '../../../../shared/ipc';
import { displayFileName, fileRisk } from '../../../../shared/fileName';
import { windowsExtension } from '../../../../shared/attachmentTypes';
import { Icon } from '../../components/Icon';
import { MiddleEllipsis } from '../../components/MiddleEllipsis';
import {
  AccountBadge,
  Banner,
  Button,
  Dialog,
  IconButton,
  Skeleton,
  openMenuAt,
  useMenu,
  type MenuEntry,
} from '../../components/ui';
import { useApp } from '../../store/app';
import { openIdOf, useList, type ListItem } from '../../store/list';
import { useUi } from '../../store/ui';
import { useAccountColor, useThemeState } from '../../lib/hooks';
import { useFileMode, type FileMode } from './fileMode';
import { applyToMessages, composeFrom, composeFromEml, deleteMessages, editDraft, openInWindow, roleOf, saveAsEml } from '../../lib/actions';
import { printOpenMessage, registerPrintSource } from '../../lib/print';
import { asAppError, call } from '../../lib/api';
import { fileKind, fileSize, fullDate, initials, senderName } from '../../lib/format';
import { buildSrcdoc, cidRefs, loadTrackerLib, sanitizeEmailHtml, trackerLibIfLoaded, type SanitizedHtml, type TrackerApi } from '../../lib/sanitize';
import { showClippedContent } from '../../lib/frameFit';
import { isLinkMismatch, linkTargetText, safeHref, shortenMiddle } from '../../lib/links';
import { hideLinkTarget, watchLinks } from '../../lib/linkLine';
import { stripInvisible } from '../../../../shared/safety';
import { planBody, verifyContrast, type RenderPlan } from '../../lib/emailTheme';
import { QUOTE_HIDE, QUOTE_SHOW, QUOTE_TOGGLE_ATTR, foldQuotedHtml, setQuoteOpen, splitQuotedText } from '../../lib/quotes';
import { linkify } from '../../lib/linkify';
import { reportActionError, toast, toastError } from '../../store/toasts';
import { folderLabel } from '../sidebar/Sidebar';
import { matchShortcut, type ShortcutId } from '../../lib/shortcuts';
import { activePreset } from '../../store/app';
import { ConversationPane, ConversationView } from './ConversationView';
import { DeleteButton, toolbarFolded, toolbarKeys } from './toolbarBits';
import { cleanUpSender, senderOfRow } from '../../store/cleanup';
import { isHeld, releaseAutoOpen, releaseOnInput, useCountOpenOnRelease } from '../../lib/autoOpen';
import { canMakeRuleFrom, createRuleFromSender } from '../rules/ruleActions';
import { AddressButton, AddressLinks } from '../../components/ContactPopover';
import { canMute, canSnoozeRole, openSnoozeMenu, setMuted, setPinned, snoozeMenuEntries } from '../../lib/light';
import { canPinHere } from '../../lib/pinRules';
import {
  MutedNotice,
  RepliedNote,
  SnoozedBanner,
  UNSUBSCRIBE_UNAVAILABLE_TIP,
  UnsubscribeButton,
  UnsubscribeMemory,
  unsubscribeMenuState,
  useUnsubscribe,
  type UnsubscribeState,
} from './notices';
import { copyText } from '../../lib/clipboard';

type BodyState =
  | { status: 'loading' }
  | { status: 'error'; error: AppError }
  | { status: 'ready'; body: MessageBody };

export function ReadingPane() {
  const selectedIds = useList((s) => s.selectedIds);
  const items = useList((s) => s.items);
  // While rows are ticked the pane keeps showing what it showed; the list's bar says what is ticked.
  const boxMode = useList((s) => s.boxMode);
  const heldId = useList((s) => s.heldId);
  const openId = openIdOf({ selectedIds, boxMode, heldId });
  const several = !boxMode && selectedIds.length >= 2;
  const mode = useUi((s) => s.mode);
  const readerOpen = useUi((s) => s.readerOpen);

  const header = openId !== null ? items.find((m) => m.id === openId) : undefined;
  const search = useList((s) => s.search !== null);
  const groupSetting = useApp((s) => !!s.settings?.groupConversations);

  let content;
  if (several) content = <MultiCard ids={selectedIds} items={items} />;
  else if (openId === null || !header) {
    content = (
      <div className="empty" style={{ height: '100%' }}>
        <Icon name="mail" size={48} />
        <h3>Select a message to read it</h3>
        <p>Tip: press Ctrl+N to write a new message</p>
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
}

/** "Clean up this sender..." in a "..." menu. */
export function cleanUpEntry(m: ListItem): MenuEntry[] {
  const s = senderOfRow(m);
  return s ? [{ label: 'Clean up this sender...', icon: 'broom', onSelect: () => cleanUpSender(s.address, s.name) }] : [];
}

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
    return <ConversationView threadId={threadId} accountId={header.accountId} onBack={() => setShowing(false)} />;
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
        <Button icon="unread" onClick={() => void applyToMessages(ids, { type: 'markRead', read: !allRead })}>
          {allRead ? 'Mark unread' : 'Mark read'}
        </Button>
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
  // Dark theme colors for Designed mail (DESIGN-SPEC 3.6.1 E). Memory only; a new message starts fresh (keyed view).
  const [colorOverride, setColorOverride] = useState<'original' | 'dark' | null>(null);
  const [autoFallback, setAutoFallback] = useState(false);
  const [colorInfo, setColorInfo] = useState<{ dark: boolean } | null>(null);
  const toggleColors = colorInfo
    ? {
        label: colorInfo.dark ? 'Show original colors' : 'Show in dark mode',
        icon: (colorInfo.dark ? 'sun' : 'moon') as 'sun' | 'moon',
        run: () => setColorOverride(colorInfo.dark ? 'original' : 'dark'),
      }
    : null;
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
      toast(`Images from ${senderAddress} will load automatically. Change this in Settings, Mail.`);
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
          <div className="rsub">{header.subject || '(no subject)'}</div>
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
              onToggleColors={toggleColors?.run ?? null}
              printRef={printRef}
              toggleLabel={toggleColors ? { label: toggleColors.label, icon: toggleColors.icon } : null}
              notices={notices}
              trackerNote={!outgoing}
            />
          )}
          {body ? <Attachments list={body.attachments.filter((a) => !a.inline)} /> : null}
        </div>
      </div>
      {showSource ? <SourceDialog id={header.id} onClose={() => setShowSource(false)} /> : null}
    </>
  );
}

function Toolbar({
  header,
  unsub,
  onSource,
  colorToggle,
  windowMode,
  gone,
  file,
}: {
  header: MessageHeader;
  file: FileMode | null;
  unsub: UnsubscribeState;
  onSource: () => void;
  colorToggle: { label: string; icon: 'sun' | 'moon'; run: () => void } | null;
  windowMode: boolean;
  gone: boolean;
}) {
  const inJunk = roleOf(header) === 'junk';
  const isDraft = header.draft || roleOf(header) === 'drafts';
  const print = () => printOpenMessage(header.id);
  if (file) return <FileToolbar file={file} onSource={onSource} onPrint={print} />;
  const readIcon = header.seen ? 'unread' : 'mail-open';
  const role = roleOf(header);
  const snoozeable = !isDraft && (canSnoozeRole(role) || header.snoozedUntil !== undefined);
  const mutable = !isDraft && role !== 'sent';
  const unsubState = unsubscribeMenuState(unsub.info);
  // Pin, Snooze, Mute and Unsubscribe (DESIGN-SPEC 3.13.8).
  const lightItems = (): MenuEntry[] => {
    const ui = useUi.getState();
    const out: MenuEntry[] = [];
    if (!isDraft && canPinHere(ui.view, ui.unreadOnly)) {
      out.push({ label: header.pinned ? 'Unpin' : 'Pin to top', icon: 'pin', hint: 'Alt+P', onSelect: () => void setPinned([header.id], !header.pinned) });
    }
    if (snoozeable) {
      out.push({ label: 'Snooze', icon: 'alarm', hint: 'H', onSelect: () => undefined, children: snoozeMenuEntries([header.id], header.snoozedUntil !== undefined) });
    }
    if (mutable) {
      const ok = canMute(header);
      out.push({
        label: header.muted ? 'Unmute conversation' : 'Mute conversation',
        icon: 'bell-off',
        hint: 'Alt+M',
        disabled: !ok && !header.muted,
        ...(!ok && !header.muted ? { title: "This message isn't part of a conversation." } : {}),
        onSelect: () => void setMuted([header.id], !header.muted),
      });
    }
    if (unsubState === 'ok') {
      out.push({ label: 'Unsubscribe', icon: 'bell-off', onSelect: unsub.start });
    } else if (unsubState === 'failed') {
      out.push({ label: 'Unsubscribe unavailable', icon: 'bell-off', disabled: true, title: UNSUBSCRIBE_UNAVAILABLE_TIP, onSelect: () => undefined });
    }
    return out.length > 0 ? [...out, 'sep'] : out;
  };
  const moreMenu = (el: HTMLElement) =>
    openMenuAt(
      el,
      windowMode
        ? [
            {
              label: header.flagged ? 'Unflag' : 'Flag',
              icon: 'flag',
              disabled: gone,
              onSelect: () => void applyToMessages([header.id], { type: 'flag', flagged: !header.flagged }),
            },
            {
              label: header.seen ? 'Mark as unread' : 'Mark as read',
              icon: readIcon,
              disabled: gone,
              hint: 'Ctrl+U',
              onSelect: () => void applyToMessages([header.id], { type: 'markRead', read: !header.seen }),
            },
            {
              label: 'Move to...',
              icon: 'folder',
              disabled: gone,
              hint: 'Ctrl+Shift+M',
              onSelect: () => useUi.getState().set({ moveDialog: [header.id] }),
            },
            'sep',
            ...(colorToggle ? [{ label: colorToggle.label, icon: colorToggle.icon, onSelect: colorToggle.run }] : []),
            { label: 'View source', onSelect: onSource },
            { label: 'Save as .eml...', icon: 'download', onSelect: () => void saveAsEml(header.id) },
            {
              label: inJunk ? 'Not spam' : 'Report spam',
              icon: 'spam',
              disabled: gone,
              onSelect: () => void applyToMessages([header.id], { type: inJunk ? 'notSpam' : 'spam' }),
            },
          ]
        : [
            ...(toolbarFolded(el)
              ? ([
                  { label: 'Move to...', icon: 'folder', hint: 'Ctrl+Shift+M', onSelect: () => useUi.getState().set({ moveDialog: [header.id] }) },
                  {
                    label: header.flagged ? 'Unflag' : 'Flag',
                    icon: 'flag',
                    onSelect: () => void applyToMessages([header.id], { type: 'flag', flagged: !header.flagged }),
                  },
                  {
                    label: header.seen ? 'Mark as unread' : 'Mark as read',
                    icon: readIcon,
                    onSelect: () => void applyToMessages([header.id], { type: 'markRead', read: !header.seen }),
                  },
                  'sep',
                ] as MenuEntry[])
              : []),
            { label: 'Open in new window', icon: 'open-window', hint: 'Enter', onSelect: () => openInWindow(header) },
            { label: 'Print', icon: 'print', hint: 'Ctrl+P', onSelect: print },
            'sep',
            ...lightItems(),
            {
              label: inJunk ? 'Not spam' : 'Report spam',
              icon: 'spam',
              onSelect: () => void applyToMessages([header.id], { type: inJunk ? 'notSpam' : 'spam' }),
            },
            ...(colorToggle ? [{ label: colorToggle.label, icon: colorToggle.icon, onSelect: colorToggle.run }] : []),
            { label: 'View source', onSelect: onSource },
            { label: 'Save as .eml...', icon: 'download', onSelect: () => void saveAsEml(header.id) },
            ...cleanUpEntry(header),
            ...(header.from && canMakeRuleFrom(header)
              ? [{ label: 'Create rule from this sender...', icon: 'rules' as const, onSelect: () => createRuleFromSender(header.accountId, header.from) }]
              : []),
          ],
    );
  const moreButton = (
    <button
      type="button"
      className="tbtn ico"
      title="More"
      aria-label="More actions"
      aria-haspopup="menu"
      onClick={(e) => moreMenu(e.currentTarget)}
    >
      <Icon name="more" size={20} />
    </button>
  );
  return (
    <div className="rtool" role="toolbar" aria-label="Message actions" style={{ overflow: 'hidden' }} onKeyDown={toolbarKeys}>
      {isDraft ? (
        <button type="button" className="tbtn" onClick={() => editDraft(header.id)}>
          <Icon name="pencil" size={20} />
          <span className="lbl">Edit draft</span>
        </button>
      ) : null}
      <DeleteButton name="Delete" disabled={gone} onClick={() => deleteMessages([header.id])} />
      <button
        type="button"
        className="tbtn ico"
        title="Archive (E)"
        aria-label="Archive"
        disabled={gone}
        onClick={() => void applyToMessages([header.id], { type: 'archive' })}
      >
        <Icon name="archive" size={20} />
      </button>
      <span className="tsep" />
      <button type="button" className="tbtn" title="Reply (Ctrl+R)" onClick={() => composeFrom('reply', header.id)}>
        <Icon name="reply" size={20} />
        <span className="lbl">Reply</span>
      </button>
      <button
        type="button"
        className="tbtn"
        onClick={() => composeFrom('replyAll', header.id)}
        aria-label="Reply all"
        title="Reply all (Ctrl+Shift+R)"
      >
        <Icon name="replyall" size={20} />
        <span className="lbl">Reply all</span>
      </button>
      <button type="button" className="tbtn" title="Forward (Ctrl+F)" onClick={() => composeFrom('forward', header.id)}>
        <Icon name="fwd" size={20} />
        <span className="lbl">Forward</span>
      </button>
      {windowMode ? (
        <>
          <span className="tsep" />
          <button type="button" className="tbtn ico" title="Print (Ctrl+P)" aria-label="Print" onClick={print}>
            <Icon name="print" size={20} />
          </button>
          {moreButton}
        </>
      ) : (
        <>
          <span className="tsep fold" />
          <button
            type="button"
            className="tbtn fold"
            title="Move to... (Ctrl+Shift+M)"
            onClick={() => useUi.getState().set({ moveDialog: [header.id] })}
          >
            <Icon name="folder" size={20} />
            <span className="lbl">Move</span>
            <Icon name="chev-d" />
          </button>
          {snoozeable ? (
            <button
              type="button"
              className="tbtn ico fold"
              title="Snooze (H)"
              aria-label="Snooze"
              aria-haspopup="menu"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                openSnoozeMenu([header.id], r.left, r.bottom + 2, header.snoozedUntil !== undefined);
              }}
            >
              <Icon name="alarm" size={20} />
            </button>
          ) : null}
          <button
            type="button"
            className={`tbtn ico fold ${header.flagged ? 'flagged' : ''}`}
            title={header.flagged ? 'Unflag' : 'Flag'}
            aria-label={header.flagged ? 'Unflag' : 'Flag'}
            aria-pressed={header.flagged}
            onClick={() => void applyToMessages([header.id], { type: 'flag', flagged: !header.flagged })}
          >
            <Icon name="flag" size={20} filled={header.flagged} />
          </button>
          <button
            type="button"
            className="tbtn ico fold"
            title={header.seen ? 'Mark as unread' : 'Mark as read'}
            aria-label={header.seen ? 'Mark as unread' : 'Mark as read'}
            onClick={() => void applyToMessages([header.id], { type: 'markRead', read: !header.seen })}
          >
            <Icon name={readIcon} size={20} />
          </button>
          <span style={{ marginLeft: 'auto' }} />
          {moreButton}
        </>
      )}
    </div>
  );
}

/**
 * Toolbar of a message window that shows an .eml file (DESIGN-SPEC 3.14.3): Reply, Reply all, Forward
 * | Print, "...". No mailbox actions (archive, delete, move, flag...), because the message is not in a mailbox.
 */
function FileToolbar({ file, onSource, onPrint }: { file: FileMode; onSource: () => void; onPrint: () => void }) {
  const hasAccount = useApp((s) => s.accounts.length > 0);
  const tip = hasAccount ? undefined : 'Add an account to reply.';
  const go = (mode: 'reply' | 'replyAll' | 'forward') => () => composeFromEml(file.token, mode);
  const from = file.message.header.from;
  const more = (el: HTMLElement) =>
    openMenuAt(el, [
      ...(from
        ? [
            {
              label: 'Copy sender address',
              onSelect: () =>
                void copyText(from.address).then((ok) => (ok ? toast('Address copied.') : toastError('Could not copy.'))),
            },
          ]
        : []),
      { label: 'View source', onSelect: onSource },
      {
        label: 'Select all',
        hint: 'Ctrl+A',
        onSelect: () => {
          const frame = document.querySelector<HTMLIFrameElement>('.mbody iframe');
          const w = frame?.contentWindow;
          if (w) {
            w.focus();
            w.document.execCommand('selectAll');
          }
        },
      },
    ]);
  return (
    <div className="rtool" role="toolbar" aria-label="Message actions" style={{ overflow: 'hidden' }}>
      <button type="button" className="tbtn" aria-label="Reply" title={tip ?? 'Reply (Ctrl+R)'} disabled={!hasAccount} onClick={go('reply')}>
        <Icon name="reply" size={20} />
        <span className="lbl">Reply</span>
      </button>
      <button type="button" className="tbtn" aria-label="Reply all" title={tip ?? 'Reply all (Ctrl+Shift+R)'} disabled={!hasAccount} onClick={go('replyAll')}>
        <Icon name="replyall" size={20} />
        <span className="lbl">Reply all</span>
      </button>
      <button type="button" className="tbtn" aria-label="Forward" title={tip ?? 'Forward (Ctrl+F)'} disabled={!hasAccount} onClick={go('forward')}>
        <Icon name="fwd" size={20} />
        <span className="lbl">Forward</span>
      </button>
      <span className="tsep" />
      <button type="button" className="tbtn ico" title="Print (Ctrl+P)" aria-label="Print" onClick={onPrint}>
        <Icon name="print" size={20} />
      </button>
      <button type="button" className="tbtn ico" title="More" aria-label="More actions" aria-haspopup="menu" onClick={(e) => more(e.currentTarget)}>
        <Icon name="more" size={20} />
      </button>
    </div>
  );
}

function HeaderBlock({
  header,
  body,
  account,
  folderName,
  color,
  details,
  onToggle,
  unsub,
}: {
  header: MessageHeader;
  unsub: UnsubscribeState | null;
  body: MessageBody | null;
  account: Account | undefined;
  folderName: string;
  color: string;
  details: boolean;
  onToggle: () => void;
}) {
  const from = header.from;
  const name = senderName(from);
  const allowRule = canMakeRuleFrom(header);
  return (
    <div className="rhead">
      <div className="av" aria-hidden="true">{initials(name)}</div>
      <div className="who">
        <div>
          {from ? (
            <AddressButton address={from} accountId={header.accountId} allowRule={allowRule}>
              <span className="nm">{name}</span>
              {from.name ? <span className="ad"> &lt;{from.address}&gt;</span> : null}
            </AddressButton>
          ) : (
            <span className="nm">{name}</span>
          )}
        </div>
        <div className="cap">
          To: {header.to.length ? <AddressLinks list={header.to} max={3} accountId={header.accountId} allowRule={allowRule} /> : '(no recipients)'} &nbsp;
          <button type="button" className="link plain" aria-expanded={details} onClick={onToggle}>
            {details ? 'Hide details' : 'Details'}
          </button>
        </div>
        {details ? (
          <dl className="rdetails">
            <dt>From</dt>
            <dd>{from ? <AddressLinks list={[from]} full accountId={header.accountId} allowRule={allowRule} /> : 'Unknown'}</dd>
            <dt>To</dt>
            <dd>{header.to.length ? <AddressLinks list={header.to} full accountId={header.accountId} allowRule={allowRule} /> : '-'}</dd>
            {header.cc.length ? (<><dt>Cc</dt><dd><AddressLinks list={header.cc} full accountId={header.accountId} allowRule={allowRule} /></dd></>) : null}
            {body && body.bcc.length ? (<><dt>Bcc</dt><dd><AddressLinks list={body.bcc} full accountId={header.accountId} allowRule={allowRule} /></dd></>) : null}
            {body && body.replyTo.length ? (<><dt>Reply-To</dt><dd><AddressLinks list={body.replyTo} full accountId={header.accountId} allowRule={allowRule} /></dd></>) : null}
            <dt>Date</dt>
            <dd>{fullDate(header.date)}</dd>
          </dl>
        ) : null}
        {account ? (
          <div className="acct-row">
            <div className="acct-chip">
              <AccountBadge color={color} name={account.displayName} letter={account.badge} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {account.displayName}{' '}
                {folderName ? <span style={{ color: 'var(--t3)' }}>&middot; {folderName}</span> : null}
              </span>
            </div>
            {unsub ? <UnsubscribeButton header={header} u={unsub} /> : null}
          </div>
        ) : null}
      </div>
      <div className="dt">
        {fullDate(header.date)}
      </div>
    </div>
  );
}

// ---------- body ----------
function toDataUrl(type: string, data: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < data.length; i += 0x8000) {
    bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
  }
  return `data:${type};base64,${btoa(bin)}`;
}

const EMPTY_CID: Record<string, string> = {};

function BodyView({
  body,
  imagesLoaded,
  bannerDismissed,
  senderAddress,
  onLoadImages,
  onAlways,
  onDismiss,
  colorOverride,
  autoFallback,
  onAutoFallback,
  onColorInfo,
  onToggleColors,
  printRef,
  toggleLabel,
  notices = null,
  trackerNote = false,
}: {
  body: MessageBody;
  imagesLoaded: boolean;
  bannerDismissed: boolean;
  senderAddress: string | null;
  onLoadImages: () => void;
  onAlways: () => void;
  onDismiss: () => void;
  colorOverride: 'original' | 'dark' | null;
  autoFallback: boolean;
  onAutoFallback: () => void;
  onColorInfo: (info: { dark: boolean } | null) => void;
  onToggleColors: (() => void) | null;
  printRef: React.MutableRefObject<() => string | undefined | null>;
  toggleLabel: { label: string; icon: 'sun' | 'moon' } | null;
  /** Lines under the images banner: "You unsubscribed...", "You muted...". */
  notices?: React.ReactNode;
  /** Show the "Blocked N trackers" line (not for Sent and Drafts). */
  trackerNote?: boolean;
}) {
  const file = useFileMode();
  const darkTheme = useThemeState((s) => s.dark);
  const showTrackerNotice = useApp((s) => s.settings?.showTrackerNotice ?? true);
  const remoteImages = useApp((s) => s.settings?.remoteImages ?? 'block');
  // The tracker list loads the first time an HTML message opens (DESIGN-SPEC 3.13.7). Until then the message waits a moment.
  const [trk, setTrk] = useState<TrackerApi | null>(trackerLibIfLoaded);
  useEffect(() => {
    if (trk || !body.html) return;
    let alive = true;
    void loadTrackerLib().then((lib) => alive && setTrk(lib));
    return () => {
      alive = false;
    };
  }, [trk, body.html]);
  const emailDarkMode = useUi((s) => s.emailDarkMode);
  const refs = useMemo(() => (body.html ? cidRefs(body.html) : []), [body.html]);
  const [fetched, setFetched] = useState<{ body: MessageBody; map: Record<string, string> } | null>(null);
  const cidReady = refs.length === 0 || fetched?.body === body;
  const cid = refs.length === 0 || !fetched ? EMPTY_CID : fetched.map;

  // Fetch small inline images referenced with cid: (max 2 MB each).
  useEffect(() => {
    if (refs.length === 0) return;
    let alive = true;
    const byCid = new Map(
      body.attachments.filter((a) => a.contentId).map((a) => [a.contentId!.replace(/^<|>$/g, '').toLowerCase(), a]),
    );
    void Promise.all(
      refs.map(async (r) => {
        const att = byCid.get(r);
        if (!att || att.size > 2 * 1024 * 1024) return null;
        try {
          const res = file
            ? await call('eml.cidData', { token: file.token, contentId: att.contentId! })
            : await call('attachments.cidData', { messageId: body.id, contentId: att.contentId! });
          if (!res || res.data.length > 2 * 1024 * 1024) return null;
          return [r, toDataUrl(res.contentType, res.data)] as const;
        } catch {
          return null;
        }
      }),
    ).then((pairs) => {
      if (!alive) return;
      setFetched({ body, map: Object.fromEntries(pairs.filter((p): p is readonly [string, string] => p !== null)) });
    });
    return () => {
      alive = false;
    };
  }, [body, refs, file]);

  const sanitized: SanitizedHtml | null = useMemo(
    () => (body.html && cidReady && trk ? sanitizeEmailHtml(body.html, cid, trk) : null),
    [body.html, cid, cidReady, trk],
  );

  const imagesOn = imagesLoaded;
  const plan: RenderPlan | null = useMemo(
    () =>
      sanitized
        ? planBody(
            {
              html: imagesOn ? sanitized.allowed : sanitized.blocked,
              kind: sanitized.classification.kind,
              darkAware: sanitized.darkAware,
            },
            { dark: darkTheme, setting: emailDarkMode, override: colorOverride, autoFallback },
          )
        : null,
    [sanitized, imagesOn, darkTheme, emailDarkMode, colorOverride, autoFallback],
  );
  // Quoted parts of replies sit behind a "..." button (DESIGN-SPEC 3.6, 3.10.4).
  const frameHtml = useMemo(
    () =>
      plan
        ? buildSrcdoc(foldQuotedHtml(plan.html).html, imagesLoaded, { css: plan.css, scheme: plan.scheme, bodyPadding: plan.bodyPadding })
        : '',
    [plan, imagesLoaded],
  );
  const verifiedSender = body.senderAuth === 'verified' ? (body.header.from?.address.split('@').pop() ?? null) : null;
  // Print always uses the light variant, never the dark-theme transform.
  useEffect(() => {
    printRef.current = () => {
      if (body.truncated) return undefined;
      if (!body.html) return undefined;
      if (!sanitized) return null;
      return imagesLoaded ? sanitized.allowed : sanitized.blocked;
    };
  }, [printRef, body, sanitized, imagesLoaded]);
  const designedInDark = !!plan && darkTheme && plan.kind === 'designed';
  const colorsDark = !!plan && (plan.variant === 'transform' || plan.variant === 'darkaware');
  useEffect(() => {
    onColorInfo(designedInDark ? { dark: colorsDark } : null);
  }, [designedInDark, colorsDark, onColorInfo]);

  if (body.truncated) {
    return (
      <>
        <div style={{ marginTop: 16 }}>
          <Banner tone="warning">
            This message is too large to show here (over 25 MB). You can still open its attachments.
          </Banner>
        </div>
        {notices}
      </>
    );
  }

  const showBanner = !!sanitized?.hasRemote && !imagesLoaded && !bannerDismissed;
  // The sender is on the "always load" list, but the mail server says the message is not from them.
  const heldBack = !!body.imagesHeldBack && !!senderAddress && remoteImages === 'allowKnownSenders';
  const trackerText = trk && trackerNote && showTrackerNotice && sanitized ? trk.trackerNoticeText(sanitized.trackers) : '';
  const trackerLine = trackerText ? (
    <span className="rtxt" title={sanitized!.trackers.domains.join(', ') || undefined}>
      {trackerText}
    </span>
  ) : null;
  return (
    <>
      {showBanner ? (
        <div className="rbanner" role="status">
          <span className="ic"><Icon name="info" size={20} /></span>
          <div style={{ flex: 1 }}>
            <div>
              {heldBack
                ? `This message may not really be from ${senderAddress}, so its images did not load by themselves.`
                : 'Images in this message are blocked to protect your privacy.'}
            </div>
            <div className="acts">
              <Button size="sm" variant="primary" onClick={onLoadImages}>Load images</Button>
              {senderAddress && !heldBack ? (
                <button type="button" className="link" onClick={onAlways}>
                  Always load from {senderAddress}
                </button>
              ) : null}
            </div>
            {trackerLine ? (
              <div className="trk">
                <Icon name="shield" />
                {trackerLine}
              </div>
            ) : null}
          </div>
          <IconButton icon="x" label="Dismiss" size="sm" onClick={onDismiss} />
        </div>
      ) : trackerLine ? (
        <div className="rnotice">
          <Icon name="shield" />
          {trackerLine}
        </div>
      ) : null}
      {body.notice ? <MailNotice body={body} /> : null}
      {notices}
      <div className="mbody">
        {body.html ? (
          plan ? (
            <>
              {toggleLabel && onToggleColors ? (
                <div className="mtoggle">
                  <button type="button" onClick={onToggleColors}>
                    <Icon name={toggleLabel.icon} size={16} />
                    {toggleLabel.label}
                  </button>
                </div>
              ) : null}
              <HtmlFrame
                html={frameHtml}
                plan={plan}
                verifiedSender={verifiedSender}
                onReject={onAutoFallback}
              />
            </>
          ) : (
            <Skeleton h={120} />
          )
        ) : body.text ? (
          <TextBody text={body.text} />
        ) : (
          <p style={{ color: 'var(--t3)' }}>(This message has no text.)</p>
        )}
      </div>
    </>
  );
}

const MIN_FRAME_HEIGHT = 24;
// Wide messages and the width of their column. A conversation has many frames in one column: each one says how wide
// it needs the column to be (0 = the readable width is enough), and the column takes the widest, up to the pane.
const columnNeeds = new WeakMap<HTMLElement, Map<HTMLElement, number>>();
function setColumnNeed(col: HTMLElement, root: HTMLElement, frame: HTMLElement, need: number): void {
  let m = columnNeeds.get(col);
  if (!m) columnNeeds.set(col, (m = new Map()));
  if (need > 0) m.set(frame, need);
  else m.delete(frame);
  const cs = getComputedStyle(root);
  const avail = root.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const widest = Math.max(0, ...m.values());
  const base = col.style.maxWidth;
  col.style.maxWidth = '';
  const readable = col.getBoundingClientRect().width;
  const want = Math.min(avail, widest);
  if (want > readable + 1) {
    col.style.maxWidth = `${want}px`;
    col.dataset.grown = '1';
  } else {
    col.dataset.grown = '';
    if (base && !want) col.style.maxWidth = '';
  }
}
function dropColumnNeed(col: HTMLElement | null, root: HTMLElement | null, frame: HTMLElement): void {
  if (col && root && columnNeeds.get(col)?.has(frame)) setColumnNeed(col, root, frame, 0);
}
const FRAME_KEYS: ShortcutId[] = ['back', 'closeWindow', 'print', 'reply', 'replyAll', 'forward', 'delete', 'archive', 'markUnread', 'move', 'nextPane', 'prevPane'];

/** Message documents whose links are taken care of (a document is prepared once, before or when it has loaded). */
const linkDocs = new WeakSet<Document>();

function HtmlFrame({
  html,
  plan,
  verifiedSender,
  onReject,
}: {
  html: string;
  plan: RenderPlan;
  /** Domain of the sender when the mail server confirmed it. */
  verifiedSender: string | null;
  onReject: () => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  // Wide email: a scrollbar pinned to the bottom of the visible pane (the wrapper's own bar sits at the end of the message).
  const barRef = useRef<HTMLDivElement>(null);
  const barInnerRef = useRef<HTMLDivElement>(null);
  const [confirmLink, setConfirmLink] = useState<{ url: string; text: string } | null>(null);
  const planRef = useRef(plan);
  const rejectRef = useRef(onReject);
  const senderRef = useRef(verifiedSender);
  // Quotes the reader opened (by their number). The frame is built again when images load or the theme
  // changes; the quotes stay open then. State is per message because a message has its own frame.
  const openQuotes = useRef<Set<string>>(new Set());
  // Keep the latest values for the load handler (runs before the frame effect below).
  useEffect(() => {
    planRef.current = plan;
    rejectRef.current = onReject;
    senderRef.current = verifiedSender;
  });

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    let ro: ResizeObserver | null = null;
    let revealTimer: ReturnType<typeof setTimeout> | undefined;
    let measureNow: () => void = () => undefined;
    // The "..." button of a quoted part: the frame has no scripts, so this window opens and closes it.
    const toggleQuote = (btn: Element) => {
      const idx = btn.getAttribute(QUOTE_TOGGLE_ATTR) ?? '';
      if (setQuoteOpen(btn)) openQuotes.current.add(idx);
      else openQuotes.current.delete(idx);
      measureNow();
    };
    // Every click on a link or on a part of a picture (image map) comes here: nothing in the frame navigates.
    const onClick = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      const quoteBtn = target?.closest?.(`[${QUOTE_TOGGLE_ATTR}]`);
      if (quoteBtn) {
        ev.preventDefault();
        if (ev.type === 'click') toggleQuote(quoteBtn);
        return;
      }
      const link = target?.closest?.('a,area');
      if (!link) return;
      if (ev.type === 'auxclick' && ev.button !== 1) return; // the right button opens nothing
      ev.preventDefault();
      const href = safeHref(link.getAttribute('href'));
      if (href === null) return;
      const text = stripInvisible((link.tagName.toUpperCase() === 'AREA' ? link.getAttribute('alt') : link.textContent) ?? '').trim();
      if (isLinkMismatch(text, href, senderRef.current)) setConfirmLink({ url: href, text });
      else call('app.openExternal', { url: href }).catch((e) => reportActionError(e));
    };
    const bindLinks = (doc: Document) => {
      if (linkDocs.has(doc)) return;
      linkDocs.add(doc);
      doc.addEventListener('click', onClick);
      doc.addEventListener('auxclick', onClick);
      watchLinks(doc, () => frame.closest('.rbody') ?? frame);
    };
    // The load event waits for every picture. The text can be read (and clicked) before that, so the links are
    // prepared as soon as the document is there.
    const early = setInterval(() => {
      const doc = frame.contentDocument;
      if (doc?.URL === 'about:srcdoc' && doc.body) bindLinks(doc);
    }, 50);
    const reveal = () => {
      frame.style.visibility = '';
      if (revealTimer) clearTimeout(revealTimer);
    };
    // Colors are checked after load; keep the frame hidden meanwhile so nothing flashes.
    const p0 = planRef.current;
    if (p0.verify !== 'none') {
      frame.style.visibility = 'hidden';
      revealTimer = setTimeout(reveal, 1500);
    } else frame.style.visibility = '';
    const attach = () => {
      clearInterval(early);
      const doc = frame.contentDocument;
      if (!doc) return;
      bindLinks(doc);
      // The frame follows the content in both directions (DESIGN-SPEC 3.6.1 G). Height: shrink to 0, measure, set.
      // Width: a very wide email (a statement with fixed 1000 px tables) cannot fit the pane, and the frame
      // cannot scroll by itself. So the frame gets the width of its content and the wrapper (.mscroll)
      // around it scrolls sideways. A normal email keeps width:100% and no scrollbar.
      const wrap = frame.parentElement?.classList.contains('mscroll') ? frame.parentElement : null;
      const docEl = doc.documentElement;
      const syncBar = () => {
        const bar = barRef.current;
        const inner = barInnerRef.current;
        if (!wrap || !bar || !inner) return;
        const wide = wrap.scrollWidth > wrap.clientWidth + 1;
        wrap.classList.toggle('wide', wide);
        bar.hidden = !wide;
        if (wide) {
          inner.style.width = `${wrap.scrollWidth}px`;
          if (bar.scrollLeft !== wrap.scrollLeft) bar.scrollLeft = wrap.scrollLeft;
        }
        // Right-edge hint: more content to the right.
        (wrap.parentElement as HTMLElement).dataset.more = wide && wrap.scrollLeft + wrap.clientWidth < wrap.scrollWidth - 1 ? '1' : '';
      };
      // A message wider than the readable column makes the whole column (header and body) wider, up to the free
      // width of the pane or window. The column stays centred, so the left and right margins stay equal.
      const growCol = frame.closest('.rin') as HTMLElement | null;
      const growRoot = frame.closest('.rbody') as HTMLElement | null;
      const measure = () => {
        // Judge the message at the readable column width every time (the grown size must not feed the decision,
        // or it would flip back and forth), so a pane that gets wider or narrower is measured fresh.
        const keepLeft = wrap?.scrollLeft ?? 0;
        if (growCol) growCol.style.maxWidth = '';
        if (frame.style.width) frame.style.width = '';
        frame.style.height = '0px';
        const sw = Math.max(docEl.scrollWidth, doc.body?.scrollWidth ?? 0);
        let need = 0;
        if (growCol && wrap && sw > wrap.clientWidth + 1) {
          need = Math.ceil(sw) + (growCol.getBoundingClientRect().width - wrap.clientWidth); // plus card border and padding
        }
        if (growCol && growRoot) setColumnNeed(growCol, growRoot, frame, need);
        // Still wider than the free width: the wrapper scrolls it sideways.
        if (wrap ? sw > wrap.clientWidth + 1 : sw > docEl.clientWidth + 1) frame.style.width = `${Math.ceil(sw)}px`;
        if (wrap && keepLeft) wrap.scrollLeft = keepLeft;
        const h = Math.max(docEl.scrollHeight, doc.body?.scrollHeight ?? 0);
        frame.style.height = `${Math.max(MIN_FRAME_HEIGHT, Math.ceil(h))}px`;
        syncBar();
      };
      measureNow = measure;
      for (const idx of openQuotes.current) {
        const t = doc.querySelector(`[${QUOTE_TOGGLE_ATTR}="${idx}"]`);
        if (t) setQuoteOpen(t, true);
      }
      const p = planRef.current;
      if (p.verify !== 'none') {
        const r = verifyContrast(doc, { strict: p.verify === 'full', spentMs: p.transformMs });
        if (r.reject) {
          rejectRef.current();
          return;
        }
        reveal();
      }
      showClippedContent(doc);
      measure();
      ro?.disconnect();
      ro = new ResizeObserver(measure);
      ro.observe(doc.documentElement);
      if (doc.body) ro.observe(doc.body);
      // The pane width changes the wrapper, not the (fixed width) frame: measure again then.
      if (wrap) ro.observe(wrap);
      // The free width of the pane (window resize, sidebar, splitter) decides how far a wide message may grow.
      if (growRoot) ro.observe(growRoot);
      // Images change the height when they finish loading (load/error do not bubble: use capture).
      doc.addEventListener('load', measure, true);
      doc.addEventListener('error', measure, true);
      // Arrow keys inside the frame scroll the wrapper sideways when the email is wider than the pane.
      doc.addEventListener('keydown', (ev) => {
        if ((ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
        if (!wrap || wrap.scrollWidth <= wrap.clientWidth + 1) return;
        ev.preventDefault();
        wrap.scrollLeft += ev.key === 'ArrowLeft' ? -40 : 40;
      });
      doc.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        const btn = (ev.target as Element | null)?.closest?.(`[${QUOTE_TOGGLE_ATTR}]`);
        if (!btn) return;
        ev.preventDefault();
        ev.stopPropagation();
        toggleQuote(btn);
      });
      // Keys typed inside the message frame never reach the window. The message window forwards its own
      // shortcuts (reply, print, close...) so they work while the body has focus.
      if (document.documentElement.dataset.window === 'message') {
        doc.addEventListener('keydown', (ev) => {
          const sc = matchShortcut(ev, activePreset());
          if (!sc || !FRAME_KEYS.includes(sc.id)) return;
          ev.preventDefault();
          window.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: ev.key,
              ctrlKey: ev.ctrlKey,
              shiftKey: ev.shiftKey,
              altKey: ev.altKey,
              metaKey: ev.metaKey,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
      }
    };
    frame.addEventListener('load', attach);
    // The wrapper and the pinned bar scroll together.
    const wrapEl = frame.parentElement;
    const barEl = barRef.current;
    const onWrapScroll = () => {
      if (barEl && barEl.scrollLeft !== wrapEl!.scrollLeft) barEl.scrollLeft = wrapEl!.scrollLeft;
      (wrapEl!.parentElement as HTMLElement).dataset.more =
        wrapEl!.scrollLeft + wrapEl!.clientWidth < wrapEl!.scrollWidth - 1 && wrapEl!.classList.contains('wide') ? '1' : '';
    };
    const onBarScroll = () => {
      if (wrapEl && barEl && wrapEl.scrollLeft !== barEl.scrollLeft) wrapEl.scrollLeft = barEl.scrollLeft;
    };
    // Focus ring: drawn on the wrapper (the frame can be wider than the pane). Only for keyboard focus, as before:
    // the browser does not match :focus-visible on a frame that holds a document, so the last input is tracked.
    let lastWasKey = false;
    const onKey = () => (lastWasKey = true);
    const onMouse = () => {
      lastWasKey = false;
      if (wrapEl) delete wrapEl.dataset.kb;
    };
    const onFrameFocus = () => {
      if (lastWasKey && wrapEl && !frame.hasAttribute('data-autofocus')) wrapEl.dataset.kb = '1';
    };
    const onFrameBlur = () => {
      if (wrapEl) delete wrapEl.dataset.kb;
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onMouse, true);
    frame.addEventListener('focus', onFrameFocus);
    frame.addEventListener('blur', onFrameBlur);
    const onDocInput = (ev: Event) => (ev.type === 'keydown' ? onKey() : onMouse());
    const onDocUse = (ev: Event) => releaseAutoOpen(ev);
    const bindDoc = () => {
      const d = frame.contentDocument;
      d?.addEventListener('keydown', onDocInput, true);
      d?.addEventListener('mousedown', onDocInput, true);
      d?.addEventListener('keydown', onDocUse, true);
      d?.addEventListener('mousedown', onDocUse, true);
      d?.addEventListener('wheel', onDocUse, { capture: true, passive: true });
      // Focus that moves into the frame fires on its window, not on the iframe element.
      d?.defaultView?.addEventListener('focus', onFrameFocus);
      d?.defaultView?.addEventListener('blur', onFrameBlur);
    };
    frame.addEventListener('load', bindDoc);
    wrapEl?.addEventListener('scroll', onWrapScroll, { passive: true });
    barEl?.addEventListener('scroll', onBarScroll, { passive: true });
    return () => {
      clearInterval(early);
      hideLinkTarget();
      wrapEl?.removeEventListener('scroll', onWrapScroll);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onMouse, true);
      frame.removeEventListener('focus', onFrameFocus);
      frame.removeEventListener('blur', onFrameBlur);
      frame.removeEventListener('load', bindDoc);
      barEl?.removeEventListener('scroll', onBarScroll);
      frame.removeEventListener('load', attach);
      dropColumnNeed(frame.closest('.rin'), frame.closest('.rbody'), frame);
      ro?.disconnect();
      if (revealTimer) clearTimeout(revealTimer);
    };
  }, [html]);

  const iframe = (
    <div className="mscroll-box">
    <div className="mscroll">
    <iframe
      ref={ref}
      className={plan.scheme === 'dark' ? 'themed' : undefined}
      title="Message body"
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      srcDoc={html}
      tabIndex={0}
    />
    </div>
    <div className="mfade" aria-hidden="true" />
    </div>
  );
  return (
    <>
      {plan.card ? <div className="mcard">{iframe}</div> : iframe}
      <div className="mbar" ref={barRef} hidden aria-hidden="true" tabIndex={-1}>
        <div ref={barInnerRef} />
      </div>
      {confirmLink ? (
        <Dialog title="Open this link?" size="sm" onClose={() => setConfirmLink(null)} initialFocus=".foot .btn:not(.primary)">
          <p>The link says it goes to a different place than it really does.</p>
          <p style={{ marginTop: 8, overflowWrap: 'anywhere' }}>It says: <b>{shortenMiddle(confirmLink.text, 200)}</b></p>
          <p style={{ overflowWrap: 'anywhere' }}>It goes to: <b>{linkTargetText(confirmLink.url, 300)}</b></p>
          <div className="foot">
            <Button onClick={() => setConfirmLink(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                const url = confirmLink.url;
                setConfirmLink(null);
                call('app.openExternal', { url }).catch((e) => reportActionError(e));
              }}
            >
              Open anyway
            </Button>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

/** Plain text with web addresses as links. */
function Linkified({ text }: { text: string }) {
  const parts = useMemo(() => linkify(text), [text]);
  return (
    <>
      {parts.map((p, i) =>
        typeof p === 'string' ? (
          p
        ) : (
          <a
            key={i}
            href={p.url}
            onClick={(e) => {
              e.preventDefault();
              call('app.openExternal', { url: p.url }).catch((err) => reportActionError(err));
            }}
          >
            {p.url}
          </a>
        ),
      )}
    </>
  );
}

function TextBody({ text }: { text: string }) {
  const parts = useMemo(() => splitQuotedText(text), [text]);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el) watchLinks(el, () => el.closest('.rbody'));
    return () => hideLinkTarget();
  }, []);
  return (
    <div ref={box} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: '21px' }}>
      {parts.map((p, i) =>
        !p.quoted ? (
          <div key={i}>
            <Linkified text={p.text} />
          </div>
        ) : (
          <div key={i} className="tq">
            <button
              type="button"
              className="tq-btn"
              aria-expanded={open.has(i)}
              aria-label={open.has(i) ? QUOTE_HIDE : QUOTE_SHOW}
              title={open.has(i) ? QUOTE_HIDE : QUOTE_SHOW}
              onClick={() =>
                setOpen((o) => {
                  const next = new Set(o);
                  if (next.has(i)) next.delete(i);
                  else next.add(i);
                  return next;
                })
              }
            >
              {'\u2026'}
            </button>
            {open.has(i) ? (
              <div className="tq-body">
                <Linkified text={p.text} />
              </div>
            ) : null}
          </div>
        ),
      )}
    </div>
  );
}

// ---------- attachments ----------
function Attachments({ list }: { list: AttachmentInfo[] }) {
  const file = useFileMode();
  if (list.length === 0) return null;
  const saveAll = async () => {
    if (file) {
      try {
        const r = await call('eml.saveAllAttachments', { token: file.token });
        if (r.saved > 0) toast(r.saved === 1 ? 'Saved 1 attachment.' : `Saved ${r.saved} attachments.`);
      } catch (e) {
        reportActionError(e);
      }
      return;
    }
    for (const a of list) {
      try {
        const r = await call('attachments.saveAs', { attachmentId: a.id });
        if (!r.saved) break;
      } catch (e) {
        reportActionError(e);
        break;
      }
    }
  };
  return (
    <div className="atts">
      <h4>
        ATTACHMENTS ({list.length})
        <button type="button" className="link" onClick={() => void saveAll()}>
          Save all
        </button>
      </h4>
      <div className="achips">
        {list.map((a) => (
          <AttachmentChip key={a.id} a={a} />
        ))}
      </div>
    </div>
  );
}

function AttachmentChip({ a }: { a: AttachmentInfo }) {
  const file = useFileMode();
  const [busy, setBusy] = useState(false);
  const name = displayFileName(a.filename ?? '') || 'attachment';
  const kind = fileKind(a.filename, a.contentType);
  // Only for the icon and the label: main decides again, from the real file, before anything opens.
  const risky = fileRisk(name) === 'warn';
  const open = async () => {
    setBusy(true);
    try {
      await call('attachments.open', { attachmentId: a.id });
    } catch (e) {
      reportActionError(e);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    try {
      if (file) await call('eml.saveAttachment', { token: file.token, attachmentId: a.id });
      else await call('attachments.saveAs', { attachmentId: a.id });
    } catch (e) {
      reportActionError(e);
    } finally {
      setBusy(false);
    }
  };
  // A file message never runs its attachments: Save only (DESIGN-SPEC 3.14.5).
  const items = () => [
    ...(file ? [] : [{ label: 'Open', onSelect: () => void open() }]),
    { label: 'Save as...', onSelect: () => void save() },
    {
      label: 'Copy file name',
      onSelect: () => void copyText(name).then((ok) => (ok ? toast('File name copied.') : toastError('Could not copy.'))),
    },
  ];
  return (
    <div
      className="achip"
      onContextMenu={(e) => {
        e.preventDefault();
        useMenu.getState().open(e.clientX, e.clientY, items());
      }}
    >
      <button
        type="button"
        style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0, textAlign: 'left', height: '100%' }}
        onClick={() => void (file ? save() : open())}
        aria-label={`${file ? 'Save' : 'Open'} ${name}, ${fileSize(a.size)}${risky ? ', this type of file can harm your PC' : ''}`}
      >
        <span className={`ft ${risky ? 'risk' : kind.cls}`}>
          {busy ? <i className="spin" /> : risky ? <Icon name="warn" /> : kind.label}
        </span>
        <span className="tx">
          <div className="n" title={name}><MiddleEllipsis text={name} tail={Math.min(12, windowsExtension(name).length + 4)} /></div>
          <div className="z">{fileSize(a.size)}</div>
        </span>
      </button>
      <IconButton
        icon="more"
        label={`More for ${name}`}
        size="sm"
        onClick={(e) => openMenuAt(e.currentTarget, items())}
      />
    </div>
  );
}

/** Over a message that could not be read completely, or could not be saved (MessageBody.notice). */
function MailNotice({ body }: { body: MessageBody }) {
  const [source, setSource] = useState(false);
  const incomplete = body.notice === 'incomplete';
  return (
    <div style={{ marginTop: 16 }}>
      <Banner
        tone="warning"
        actions={incomplete ? <Button size="sm" onClick={() => setSource(true)}>View source</Button> : undefined}
      >
        {incomplete
          ? 'This message could not be shown completely.'
          : 'Your disk is full, so this message could not be saved. Its attachments may be missing. Free some space, then open the message again.'}
      </Banner>
      {source ? <SourceDialog id={body.id} onClose={() => setSource(false)} /> : null}
    </div>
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
export function BodyPanel({ body, senderAddress, attachments, trackerNote = true }: { body: MessageBody; senderAddress: string | null; attachments?: React.ReactNode; trackerNote?: boolean }) {
  const remoteImages = useApp((s) => s.settings?.remoteImages ?? 'block');
  const [imagesLoaded, setImagesLoaded] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [colorOverride, setColorOverride] = useState<'original' | 'dark' | null>(null);
  const [autoFallback, setAutoFallback] = useState(false);
  const [colorInfo, setColorInfo] = useState<{ dark: boolean } | null>(null);
  const printRef = useRef<() => string | undefined | null>(() => null);
  const toggleColors = colorInfo
    ? {
        label: colorInfo.dark ? 'Show original colors' : 'Show in dark mode',
        icon: (colorInfo.dark ? 'sun' : 'moon') as 'sun' | 'moon',
        run: () => setColorOverride(colorInfo.dark ? 'original' : 'dark'),
      }
    : null;
  const autoImages = !!body.senderImagesAllowed && remoteImages === 'allowKnownSenders';
  const alwaysLoad = async () => {
    if (!senderAddress) return;
    try {
      await call('senders.allowImages', { address: senderAddress, allow: true });
      if (remoteImages === 'block') await useApp.getState().updateSettings({ remoteImages: 'allowKnownSenders' });
      setImagesLoaded(true);
      toast(`Images from ${senderAddress} will load automatically. Change this in Settings, Mail.`);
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
        onToggleColors={toggleColors?.run ?? null}
        printRef={printRef}
        toggleLabel={toggleColors ? { label: toggleColors.label, icon: toggleColors.icon } : null}
        trackerNote={trackerNote}
      />
      {attachments ?? <Attachments list={body.attachments.filter((a) => !a.inline)} />}
    </>
  );
}

/**
 * The body of one open card in a conversation (DESIGN-SPEC 3.10.4): the same picture, images and
 * attachments as a single message, without the toolbar and the subject (the card has its own header).
 */
export function CardBody({ header, held = false }: { header: MessageHeader; held?: boolean }) {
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
  return <BodyPanel body={state.body} senderAddress={header.from?.address ?? null} trackerNote={role !== 'sent' && role !== 'drafts' && !header.draft} />;
}
