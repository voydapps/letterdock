// A mail opened by itself ("Open the next message") is not marked read until the user scrolls it,
// clicks in it or presses a key in the reader (DESIGN-SPEC 0.8 C7).
import { useEffect, useRef } from 'react';
import { useList } from '../store/list';
import { call } from './api';

/** True while the list holds this row as "opened by itself". */
export const isHeld = (rowId: number) => useList.getState().autoId === rowId;

/** The message was shown without counting as opened: count it once the user touches it. */
export function useCountOpenOnRelease(messageId: number, held: boolean): void {
  const was = useRef(held);
  useEffect(() => {
    // Not when it left the list: then the row is gone and nobody read it.
    if (
      was.current &&
      !held &&
      useList
        .getState()
        .items.some((m) => m.id === messageId || m.conv?.messageIds.includes(messageId))
    ) {
      call('messages.get', { messageId }).catch(() => undefined);
    }
    was.current = held;
  }, [held, messageId]);
}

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
