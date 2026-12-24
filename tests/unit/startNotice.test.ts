import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { noticeWhenSeen } from '../../src/main/startNotice';

const NOTICE = { type: 'ui:notice', id: 'settingsReset', message: 'Text' } as const;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it.each([['shown at once', true], ['started in the tray', false]])('the line is told once, when it can be seen: %s', (_n, visible) => {
  const sent: unknown[] = [];
  let shown = visible;
  const page = Object.assign(new EventEmitter(), { send: (_c: string, e: unknown) => sent.push(e) });
  const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => shown, webContents: page });
  noticeWhenSeen(win as never, NOTICE);
  vi.advanceTimersByTime(60_000);
  expect(sent).toEqual([]); // not loaded yet
  page.emit('did-finish-load');
  vi.advanceTimersByTime(60_000);
  expect(sent).toHaveLength(visible ? 1 : 0);
  shown = true;
  win.emit('show');
  vi.advanceTimersByTime(60_000);
  win.emit('show');
  vi.advanceTimersByTime(60_000);
  expect(sent).toEqual([NOTICE]);
});

it('found out when the page is there already: the line is told all the same', () => {
  const sent: unknown[] = [];
  const page = Object.assign(new EventEmitter(), { send: (_c: string, e: unknown) => sent.push(e) });
  const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => true, webContents: page });
  noticeWhenSeen(win as never, NOTICE, true);
  vi.advanceTimersByTime(60_000);
  expect(sent).toHaveLength(1);
});
