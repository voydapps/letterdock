// "Text size of messages" (0.9): no page types here, so it can be tested on its own.

/**
 * The zoom for "Text size of messages" when the mail came out wider than the pane can give (`width` > `free`) at
 * `chosen`: as large as still fits, and never below Normal. A mail that scrolls sideways at Normal stays at Normal.
 */
export function fittingZoom(chosen: number, width: number, free: number): number {
  if (chosen <= 1 || width <= free + 1) return chosen;
  return Math.max(1, Math.floor(((chosen * free) / width) * 1000) / 1000);
}
