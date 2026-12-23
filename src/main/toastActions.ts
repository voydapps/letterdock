// What happens when the user presses something on a notification (DESIGN-SPEC 3.13.3).
// Pure logic with injected parts, so it can be tested without Electron.
import type { AppEvent } from '../shared/ipc';
import { isTestToastContext, parseActivationArgs, type ToastContext } from './toast';

export interface ToastActionDeps {
  /** Engine request (internal channel `notifications.action`). */
  engine: <T>(channel: string, payload?: unknown) => Promise<T>;
  /** The main window is on screen (not hidden in the tray, not minimized). */
  mainVisible: () => boolean;
  /** Sends an event to the main window only. */
  sendToMain: (e: AppEvent) => void;
  /** Bring the app to the front, and open this message when one is given. */
  openMessage: (messageId?: number) => void;
  /** A plain notification, for a button that could not do its work. */
  showPlain: (title: string, body: string) => void;
}

/**
 * A click on the notification itself: open the app, and the message if the id still belongs to it. (A
 * deleted message gives its id to the next new mail; that one must not open instead.)
 */
export async function openFromToast(d: Pick<ToastActionDeps, 'engine' | 'openMessage'>, c: ToastContext): Promise<void> {
  const same = await d
    .engine<{ same: boolean }>('notifications.check', { accountId: c.accountId, messageId: c.messageId, key: c.key })
    .catch(() => ({ same: false }));
  if (same.same) d.openMessage(c.messageId);
  else d.openMessage();
}

/**
 * `details` is what `Notification.handleActivation` gives. Anything that is not ours (wrong shape)
 * is ignored. A button runs in the background: no window comes to the front.
 */
export async function onToastActivation(
  d: ToastActionDeps,
  details: { arguments?: string; type?: string },
): Promise<void> {
  const a = parseActivationArgs(details.arguments);
  if (!a) return;
  // The test notification (Settings > Notifications) is not a real message: nothing happens.
  if (isTestToastContext(a)) return;
  if (a.action === 'open') {
    await openFromToast(d, a);
    return;
  }
  try {
    const res = await d.engine<{ done: boolean; undoToken?: string }>('notifications.action', {
      accountId: a.accountId,
      messageId: a.messageId,
      key: a.key,
      action: a.action,
    });
    // Gone, read or archived already: nothing to say. Hidden or in the tray: nothing more either.
    if (!res.done || !d.mainVisible()) return;
    d.sendToMain({
      type: 'notify:actionDone',
      action: a.action,
      accountId: a.accountId,
      messageId: a.messageId,
      ...(res.undoToken ? { undoToken: res.undoToken } : {}),
    });
  } catch (e) {
    // The account needs a new sign-in: say exactly that (DESIGN-SPEC 3.13.3). Anything else: try again.
    const code = (e as { code?: unknown } | null)?.code;
    const signIn = code === 'AUTH_FAILED' || code === 'OAUTH_REAUTH_REQUIRED';
    d.showPlain(
      a.action === 'archive' ? "Couldn't archive" : a.action === 'delete' ? "Couldn't delete" : "Couldn't mark as read",
      signIn ? 'Open Letterdock to sign in.' : 'Open Letterdock to try again.',
    );
  }
}
