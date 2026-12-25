// The watchdog of the preview (DESIGN-SPEC 3.17.6), with a fake clock.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FIRST_PAGE_MS, GRAPHICS_LIMIT_MB, HELPERS_LIMIT_MB, PreviewWatchdog, SILENT_MS, VIEW_LIMIT_MB, type Memory } from '../../src/main/preview/watchdog';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function make(o: { answers?: boolean } = {}) {
  const s = { answers: o.answers ?? true, memory: { viewMb: 100, graphicsMb: 50, helpersMb: 0 } as Memory | null, asleep: false, pings: [] as number[] };
  const onStop = vi.fn();
  const dog: PreviewWatchdog = new PreviewWatchdog({
    ping: (n) => {
      s.pings.push(n);
      if (s.answers) dog.pong(n);
    },
    memory: () => s.memory,
    asleep: () => s.asleep,
    onStop,
  });
  dog.start();
  return { s, dog, onStop, reason: () => onStop.mock.calls[0]?.[0] as string | undefined };
}

it('no first page for 45 s: stopped, once, although the page answers', () => {
  const t = make();
  vi.advanceTimersByTime(FIRST_PAGE_MS - 300);
  expect(t.onStop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(60_000);
  expect(t.reason()).toBe('noFirstPage');
  expect(t.onStop).toHaveBeenCalledTimes(1);
});
it('after the first page it may take as long as it likes, as long as it answers', () => {
  const t = make();
  t.dog.firstPage();
  vi.advanceTimersByTime(600_000);
  expect(t.onStop).not.toHaveBeenCalled();
  t.s.answers = false;
  vi.advanceTimersByTime(SILENT_MS + 2500);
  expect(t.reason()).toBe('silent');
});
it('waiting for a password does not count, but the page still has to answer; then the time starts again', () => {
  const t = make();
  vi.advanceTimersByTime(FIRST_PAGE_MS - 1000);
  t.dog.waitsForPassword(true);
  vi.advanceTimersByTime(600_000);
  expect(t.onStop).not.toHaveBeenCalled();
  t.dog.waitsForPassword(false);
  vi.advanceTimersByTime(FIRST_PAGE_MS - 1000);
  expect(t.onStop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1500);
  expect(t.reason()).toBe('noFirstPage');
  const q = make({ answers: false });
  q.dog.waitsForPassword(true);
  vi.advanceTimersByTime(SILENT_MS + 300);
  expect(q.reason()).toBe('silent');
});
it('a page cannot answer ahead, twice, or something that was not asked', () => {
  const t = make({ answers: false });
  t.dog.firstPage();
  const again = setInterval(() => [0, 1, 999, 5000].forEach((n) => t.dog.pong(n)), 100);
  vi.advanceTimersByTime(SILENT_MS + 3000);
  clearInterval(again);
  expect(t.reason()).toBe('silent'); // the answer to number 1 counted once
});
it('a slow page that answers late is not silent', () => {
  const t = make({ answers: false });
  t.dog.firstPage();
  for (let i = 1; i < 30; i++) {
    vi.advanceTimersByTime(2000);
    const n = t.s.pings.at(-3); // six seconds behind
    if (n) t.dog.pong(n);
  }
  expect(t.onStop).not.toHaveBeenCalled();
});
it('too much memory, in the page, in the graphics process or in main: stopped within half a second', () => {
  for (const m of [{ viewMb: VIEW_LIMIT_MB + 1, graphicsMb: 0, helpersMb: 0 }, { viewMb: 1, graphicsMb: GRAPHICS_LIMIT_MB + 1, helpersMb: 0 }, { viewMb: 1, graphicsMb: 0, helpersMb: HELPERS_LIMIT_MB + 1 }]) {
    const t = make();
    t.dog.firstPage();
    t.s.memory = { viewMb: VIEW_LIMIT_MB, graphicsMb: GRAPHICS_LIMIT_MB, helpersMb: HELPERS_LIMIT_MB };
    vi.advanceTimersByTime(5000);
    expect(t.onStop).not.toHaveBeenCalled();
    t.s.memory = m;
    vi.advanceTimersByTime(500);
    expect(t.onStop).toHaveBeenCalledWith('memory', m);
  }
});
it('minimised: no first page is drawn, so that time does not count', () => {
  const t = make();
  t.s.asleep = true;
  t.s.memory = null;
  vi.advanceTimersByTime(120_000);
  expect(t.onStop).not.toHaveBeenCalled();
});
it('the PC slept: the clock jumps, nothing is stopped for it', () => {
  const t = make();
  vi.setSystemTime(Date.now() + 8 * 3_600_000);
  vi.advanceTimersByTime(500);
  expect(t.onStop).not.toHaveBeenCalled();
});
it('stop: nothing comes after it', () => {
  const t = make({ answers: false });
  t.dog.stop();
  vi.advanceTimersByTime(60_000);
  expect(t.onStop).not.toHaveBeenCalled();
  expect(t.s.pings).toEqual([]);
});
