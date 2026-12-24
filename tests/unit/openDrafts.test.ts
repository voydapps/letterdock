// A draft is open in one window: opening it again brings that window to the front.
import { expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, channel: string, payload?: unknown) => Promise<unknown>>());
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, run: never) => handlers.set(name, run) } }));

import { AppException } from '../../src/shared/errors';
import { registerIpc } from '../../src/main/ipcRouter';
import { OpenDrafts } from '../../src/main/openDrafts';

const win = () => ({ gone: false, isDestroyed() { return this.gone; } });
const byId = (draftId: string) => ({ mode: 'new' as const, draftId });
const byRow = (draftMessageId: number) => ({ mode: 'new' as const, draftMessageId });

it('a draft opened by its id, also one that was new when its window opened', () => {
  const open = new OpenDrafts<ReturnType<typeof win>>();
  const [a, b] = [win(), win()];
  open.opened(a, byId('a'));
  open.opened(b, { mode: 'reply', sourceMessageId: 1 });
  expect([open.find(byId('a')), open.find(byId('b'))]).toEqual([a, null]);
  expect(open.prepared(a, 'a')).toBeNull();
  expect(open.prepared(b, 'b')).toBeNull();
  expect([open.find(byId('a')), open.find(byId('b'))]).toEqual([a, b]);
  open.closed(b);
  expect(open.find(byId('b'))).toBeNull();
});

it('a draft of the list: a double click opens one window, and the row number counts only until the draft is known', () => {
  const open = new OpenDrafts<ReturnType<typeof win>>();
  const [a, b] = [win(), win()];
  open.opened(a, byRow(5));
  expect([open.find(byRow(5)), open.find(byRow(6))]).toEqual([a, null]);
  open.prepared(a, 'x');
  expect(open.find(byRow(5))).toBeNull(); // the engine decides: row 5 may be another draft by now
  open.opened(b, byRow(7));
  expect(open.prepared(b, 'x')).toBe(a);
  expect(open.find(byRow(7))).toBeNull();
  expect(open.find(byId('x'))).toBe(a);
});

it('new messages, replies and mailto: links always get a window of their own', () => {
  const open = new OpenDrafts<ReturnType<typeof win>>();
  open.opened(win(), { mode: 'new' });
  open.opened(win(), { mode: 'reply', sourceMessageId: 1 });
  expect(open.find({ mode: 'new' })).toBeNull();
  expect(open.find({ mode: 'reply', sourceMessageId: 1 })).toBeNull();
  expect(open.find({ mode: 'new', mailto: 'mailto:a@b.c' })).toBeNull();
});

it('a window that is gone does not count', () => {
  const open = new OpenDrafts<ReturnType<typeof win>>();
  const a = win();
  open.opened(a, byId('a'));
  a.gone = true;
  expect(open.find(byId('a'))).toBeNull();
  expect(open.prepared(win(), 'a')).toBeNull(); // (not a compose window)
});

it('the app hears which draft a window got, and nothing when it got none', async () => {
  const got: unknown[] = [];
  let works = true;
  registerIpc({
    engine: { request: async () => (works ? { draftId: 'x' } : Promise.reject(new AppException('NOT_FOUND', 'Gone.'))) } as never,
    mainHandlers: {} as never,
    isTrustedSender: () => true,
    log: { error: () => undefined } as never,
    onDraft: (sender, draftId) => got.push([sender, draftId]),
  });
  const rpc = handlers.get('rpc')!;
  expect(await rpc({ sender: 'w1' }, 'compose.prepare', { mode: 'new' })).toEqual({ ok: true, value: { draftId: 'x' } });
  works = false;
  expect(await rpc({ sender: 'w2' }, 'compose.prepare', byRow(5))).toMatchObject({ ok: false });
  expect(got).toEqual([['w1', 'x']]);
});
