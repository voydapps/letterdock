// Where the view lies in the window. The app window gives the place in its own (CSS) pixels; Electron wants those of
// the window. Between two answers of the app window (it is being resized) the distances to the edges stay the same.
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Insets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The title bar (36) and the bar with Close (48): the view never covers them, whatever the window says. */
export const KEEP_FREE_TOP = 84;

export function toInsets(css: Rect, zoom: number, content: { width: number; height: number }): Insets {
  const px = (n: number) => Math.round(n * zoom);
  return {
    left: Math.max(0, px(css.x)),
    top: Math.max(px(KEEP_FREE_TOP), px(css.y)),
    right: Math.max(0, content.width - px(css.x + css.width)),
    bottom: Math.max(0, content.height - px(css.y + css.height)),
  };
}

/** `strip`: CSS pixels that are free at the bottom for a message of the app. */
export function toBounds(i: Insets, strip: number, zoom: number, content: { width: number; height: number }): Rect {
  return {
    x: i.left,
    y: i.top,
    width: Math.max(0, content.width - i.left - i.right),
    height: Math.max(0, content.height - i.top - i.bottom - Math.round(strip * zoom)),
  };
}
