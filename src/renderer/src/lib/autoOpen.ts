// A mail opened by itself ("Open the next message") is not marked read until the user scrolls it,
// clicks in it or presses a key in the reader (DESIGN-SPEC 0.8 C7).
import { useList } from '../store/list';

/** Keys that remove the mail or only hold another key are not "reading it". */
const NOT_READING = ['Delete', 'Backspace', 'e', 'E', 'Shift', 'Control', 'Alt', 'Meta'];

export function releaseAutoOpen(e: Event): void {
  if (useList.getState().autoId === null) return;
  if (e.type === 'keydown' && NOT_READING.includes((e as KeyboardEvent).key)) return;
  useList.setState({ autoId: null });
}

/** The same for events of the reading pane itself. Its toolbar does not count. */
export function releaseOnInput(e: { target: EventTarget; nativeEvent: Event }): void {
  if ((e.target as Element).closest?.('.rtool')) return;
  releaseAutoOpen(e.nativeEvent);
}
