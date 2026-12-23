// Press-and-drag down the tick strip ticks (or unticks) every row passed (DESIGN-SPEC 0.8 C8).
import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent as RME,
  type PointerEvent as RPE,
  type RefObject,
} from 'react';
import { useList, type ListItem } from '../../store/list';

let down = false;
/** True while a press that began on a tick strip is held. */
export const strip = { pressed: () => down };

/** Distance from the top or bottom edge at which the list scrolls by itself. */
const EDGE = 32;
const STEP = 12;

export function useStripPaint(scroller: RefObject<HTMLDivElement | null>) {
  const stop = useRef<() => void>(() => undefined);
  // The click that ends a drag must not tick the row again.
  const dragged = useRef(false);
  useEffect(() => () => stop.current(), []);

  const onDown = useCallback(
    (e: RPE, m: ListItem, checked: boolean) => {
      if (e.button !== 0) return;
      dragged.current = false;
      if (e.shiftKey) return;
      stop.current();
      down = true;
      const st = useList.getState();
      const base = st.boxMode ? st.selectedIds : [];
      const on = !checked;
      const point = { x: e.clientX, y: e.clientY };
      let last = m.id;

      const paintTo = (el: Element | null) => {
        const row = el?.closest?.('[id^="msg-"]');
        if (!row) return;
        const id = Number(row.id.slice(4));
        if (id === last) return;
        last = id;
        dragged.current = true;
        const items = useList.getState().items;
        const a = items.findIndex((x) => x.id === m.id);
        const b = items.findIndex((x) => x.id === id);
        if (a < 0 || b < 0) return;
        const range = items.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.id);
        // The row under the pointer last: it is where Shift+click continues from.
        useList.getState().paint(base, b < a ? range.reverse() : range, on);
      };
      const move = (ev: PointerEvent) => {
        point.x = ev.clientX;
        point.y = ev.clientY;
        paintTo(ev.target as Element | null);
      };
      const timer = setInterval(() => {
        const box = scroller.current;
        if (!box) return;
        const r = box.getBoundingClientRect();
        const dir =
          point.y > r.bottom - EDGE && r.height > 0
            ? 1
            : point.y < r.top + EDGE && r.height > 0
              ? -1
              : 0;
        if (!dir) return;
        box.scrollTop += dir * STEP;
        paintTo(
          document.elementFromPoint?.(
            point.x,
            Math.max(r.top + 1, Math.min(r.bottom - 1, point.y)),
          ) ?? null,
        );
      }, 30);
      const up = () => {
        down = false;
        clearInterval(timer);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
      };
      stop.current = up;
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    },
    [scroller],
  );

  const onClick = useCallback(
    (e: RME, m: ListItem) => {
      if (dragged.current) {
        dragged.current = false;
        return;
      }
      if (e.shiftKey) useList.getState().tickRange(m.id);
      else useList.getState().tick(m.id);
      scroller.current?.focus({ preventScroll: true });
    },
    [scroller],
  );

  return { onDown, onClick };
}
