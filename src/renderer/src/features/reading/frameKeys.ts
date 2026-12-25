// Keys pressed inside a message stay in its frame: the window does not hear them. The ones here are passed on, so that they
// work while the mail text has the focus. A mail cannot press them itself: its frame runs no scripts (`sandbox`).
import { matchShortcut, type ShortcutId } from '../../lib/shortcuts';
import { activePreset } from '../../store/app';

/** A message window passes on what it can do with its mail. */
const MESSAGE_WINDOW: ShortcutId[] = ['back', 'closeWindow', 'print', 'reply', 'replyAll', 'forward', 'delete', 'archive', 'markUnread', 'move', 'nextPane', 'prevPane'];
/** The main window: only the list of shortcuts (a message window has none). */
const MAIN_WINDOW: ShortcutId[] = ['cheatsheet'];

export function passFrameKeys(doc: Document): void {
  const inMessageWindow = document.documentElement.dataset.window === 'message';
  const ids = inMessageWindow ? MESSAGE_WINDOW : MAIN_WINDOW;
  doc.addEventListener('keydown', (ev) => {
    const sc = matchShortcut(ev, activePreset());
    if (!sc || !ids.includes(sc.id)) return;
    ev.preventDefault();
    // (the main window looks at the element that had the focus)
    (inMessageWindow ? window : document.body).dispatchEvent(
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
