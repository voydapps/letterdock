import type { MessageHeader } from '../../../../shared/ipc';
import { Icon } from '../../components/Icon';
import { openMenuAt, type MenuEntry } from '../../components/ui';
import { useApp } from '../../store/app';
import { type ListItem } from '../../store/list';
import { useUi } from '../../store/ui';
import { type FileMode } from './fileMode';
import { applyToMessages, composeFrom, composeFromEml, deleteMessages, editDraft, openInWindow, roleOf, saveAsEml } from '../../lib/actions';
import { printOpenMessage } from '../../lib/print';
import { toast, toastError } from '../../store/toasts';
import { DeleteButton, toolbarFolded, toolbarKeys } from './toolbarBits';
import { cleanUpSender, senderOfRow } from '../../store/cleanup';
import { canMakeRuleFrom, createRuleFromSender } from '../rules/ruleActions';
import { canMute, canSnoozeRole, openSnoozeMenu, setMuted, setPinned, snoozeMenuEntries } from '../../lib/light';
import { canPinHere } from '../../lib/pinRules';
import { UNSUBSCRIBE_UNAVAILABLE_TIP, unsubscribeMenuState, type UnsubscribeState } from './notices';
import { copyText } from '../../lib/clipboard';

/** "Clean up this sender..." in a "..." menu. */
export function cleanUpEntry(m: ListItem): MenuEntry[] {
  const s = senderOfRow(m);
  return s ? [{ label: 'Clean up this sender...', icon: 'broom', onSelect: () => cleanUpSender(s.address, s.name) }] : [];
}

export function Toolbar({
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
  // Sent and Drafts never look unread, so there is no "Mark as read / unread" there.
  const own = role === 'sent' || role === 'drafts';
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
            ...(own
              ? []
              : ([
                  {
                    label: header.seen ? 'Mark as unread' : 'Mark as read',
                    icon: readIcon,
                    disabled: gone,
                    hint: 'Ctrl+U',
                    onSelect: () => void applyToMessages([header.id], { type: 'markRead', read: !header.seen }),
                  },
                ] as MenuEntry[])),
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
                  ...(own
                    ? []
                    : [
                        {
                          label: header.seen ? 'Mark as unread' : 'Mark as read',
                          icon: readIcon,
                          onSelect: () => void applyToMessages([header.id], { type: 'markRead', read: !header.seen }),
                        },
                      ]),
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
    <div className="rtool" role="toolbar" aria-label="Message actions" onKeyDown={toolbarKeys}>
      <div className={isDraft ? 'rtool-in draft' : 'rtool-in'}>
        {isDraft ? (
          <button type="button" className="tbtn" onClick={() => editDraft(header.id)}>
            <Icon name="pencil" size={20} />
            <span className="lbl keep">Edit draft</span>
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
            {own ? null : (
              <button
                type="button"
                className="tbtn ico fold"
                title={header.seen ? 'Mark as unread' : 'Mark as read'}
                aria-label={header.seen ? 'Mark as unread' : 'Mark as read'}
                onClick={() => void applyToMessages([header.id], { type: 'markRead', read: !header.seen })}
              >
                <Icon name={readIcon} size={20} />
              </button>
            )}
            <span style={{ marginLeft: 'auto' }} />
            {moreButton}
          </>
        )}
      </div>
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
    <div className="rtool" role="toolbar" aria-label="Message actions">
      <div className="rtool-in">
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
    </div>
  );
}
