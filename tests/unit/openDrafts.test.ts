// A draft is open in one window: opening it again brings that window to the front.
import { afterEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, channel: string, payload?: unknown) => Promise<unknown>>());
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, run: never) => handlers.set(name, run) } }));

import { AppException } from '../../src/shared/errors';
import { registerIpc } from '../../src/main/ipcRouter';
import { ASK_LIMIT_MS, OpenDrafts } from '../../src/main/openDrafts';
import type { PrepareComposeReq } from '../../src/shared/ipc';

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

it('a window that got no draft does not keep its row number: another draft can have it later', () => {
  const open = new OpenDrafts<ReturnType<typeof win>>();
  const a = win();
  open.opened(a, byRow(5));
  open.failed(a);
  expect(open.find(byRow(5))).toBeNull();
  open.failed(win()); // (not a compose window)
  expect(open.prepared(a, 'x')).toBeNull(); // its page loaded again and got the draft after all
  expect(open.find(byId('x'))).toBe(a);
});

it('a window that shows an error keeps no draft: the next try opens a new one', () => {
  const open = new OpenDrafts<ReturnType<typeof win>>();
  const [a, b] = [win(), win()];
  open.opened(a, byId('x'));
  open.failed(a);
  expect(open.find(byId('x'))).toBeNull();
  open.opened(b, byId('x'));
  expect(open.prepared(b, 'x')).toBeNull();
  // Still one window for the draft: the first page loaded again, and a later error of a window that shows the draft.
  expect(open.prepared(a, 'x')).toBe(b);
  open.failed(b);
  expect(open.find(byId('x'))).toBe(b);
});

describe('opening a draft while other message windows are open', () => {
  afterEach(() => void vi.useRealTimers());

  /** The app around it. `rows`: which draft a row of the list is now, as the engine knows it. */
  function app(rows: Record<number, string> = {}) {
    const open = new OpenDrafts<ReturnType<typeof win>>();
    const made: { w: ReturnType<typeof win>; req: PrepareComposeReq }[] = [];
    const front: ReturnType<typeof win>[] = [];
    const s = {
      open, made, front, rows,
      leaving: false,
      broken: false,
      ask: vi.fn(async (row: number): Promise<string | null> => rows[row] ?? null),
      click: (req: PrepareComposeReq) =>
        open.open(req, {
          create: (r) => {
            if (s.broken) throw new Error('no window');
            const w = win();
            made.push({ w, req: r });
            open.opened(w, r);
          },
          focus: (w) => {
            if (s.broken) throw new Error('no window');
            front.push(w);
          },
          draftOfRow: s.ask,
          leaving: () => s.leaving,
        }),
      close: (w: ReturnType<typeof win>) => {
        w.gone = true;
        open.closed(w);
      },
    };
    return s;
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('the first window opens at once, without a question', () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    expect(a.made).toHaveLength(1);
    expect(a.ask).not.toHaveBeenCalled();
  });

  it('new messages, replies and drafts known by their id never wait', () => {
    const a = app();
    a.click(byId('x'));
    a.click({ mode: 'new' });
    a.click({ mode: 'reply', sourceMessageId: 1 });
    a.click(byId('y'));
    expect(a.made).toHaveLength(4);
    a.click(byId('x'));
    expect(a.front).toEqual([a.made[0]!.w]);
    expect(a.ask).not.toHaveBeenCalled();
  });

  it('the same row again: no second window is made, the first comes to the front', async () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    a.click(byRow(5)); // before the first window has its draft
    expect(a.front).toEqual([a.made[0]!.w]);
    a.open.prepared(a.made[0]!.w, 'x');
    a.click(byRow(5));
    a.click(byRow(5));
    await settle();
    expect(a.made).toHaveLength(1);
    expect(a.front).toEqual([a.made[0]!.w, a.made[0]!.w, a.made[0]!.w]);
  });

  it('the draft was saved and has a new row: still its window', async () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    delete a.rows[5];
    a.rows[9] = 'x';
    a.click(byRow(9));
    await settle();
    expect(a.made).toHaveLength(1);
    expect(a.front).toEqual([a.made[0]!.w]);
  });

  it('the row number belongs to another draft now: that one opens', async () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    a.rows[5] = 'y';
    a.click(byRow(5));
    await settle();
    expect(a.front).toEqual([]);
    expect(a.made).toHaveLength(2);
    expect(a.open.prepared(a.made[1]!.w, 'y')).toBeNull();
    // Or to one that was never opened here.
    delete a.rows[5];
    a.click(byRow(5));
    await settle();
    expect(a.made).toHaveLength(3);
  });

  it('two quick double-clicks on another draft: one window', async () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    a.click(byRow(6));
    a.click(byRow(6));
    await settle();
    expect(a.made.map((m) => m.req.draftMessageId)).toEqual([5, 6]);
    expect(a.front).toEqual([a.made[1]!.w]);
  });

  it('the first window closes while the engine is asked: the draft opens', async () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    a.click(byRow(5));
    a.close(a.made[0]!.w);
    await settle();
    expect(a.front).toEqual([]);
    expect(a.made).toHaveLength(2);
    expect(a.open.prepared(a.made[1]!.w, 'x')).toBeNull();
  });

  it('the engine cannot answer: the window opens, and a draft that is open twice is still found', async () => {
    const a = app();
    a.ask.mockRejectedValue(new AppException('INTERNAL', 'The mail engine is restarting.'));
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    a.click(byRow(5));
    await settle();
    expect(a.made).toHaveLength(2);
    expect(a.open.prepared(a.made[1]!.w, 'x')).toBe(a.made[0]!.w);
  });

  it('a window that cannot be opened or shown is an error for the caller, also after the question', async () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    a.broken = true;
    await expect(a.click(byRow(5))).rejects.toThrow('no window');
    await expect(a.click(byRow(6))).rejects.toThrow('no window');
    expect(() => a.click(byId('x'))).toThrow('no window');
    a.broken = false;
    await a.click(byRow(6));
    expect(a.made).toHaveLength(2);
  });

  it('no answer within the limit: the window opens once, and the late answer changes nothing', async () => {
    vi.useFakeTimers();
    const a = app();
    let answer!: (id: string) => void;
    a.ask.mockReturnValue(new Promise((r) => (answer = r)));
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    a.click(byRow(5));
    await vi.advanceTimersByTimeAsync(ASK_LIMIT_MS - 1);
    expect(a.made).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.made).toHaveLength(2);
    answer('x');
    await vi.advanceTimersByTimeAsync(ASK_LIMIT_MS);
    expect(a.made).toHaveLength(2);
    expect(a.front).toEqual([]);
    expect(a.open.prepared(a.made[1]!.w, 'x')).toBe(a.made[0]!.w);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the app starts to close: nothing opens, also not after the answer', async () => {
    const a = app({ 5: 'x' });
    a.click(byRow(5));
    a.open.prepared(a.made[0]!.w, 'x');
    a.click(byRow(6));
    a.leaving = true;
    await settle();
    a.click(byRow(5));
    a.click({ mode: 'new' });
    expect(a.made).toHaveLength(1);
    expect(a.front).toEqual([]);
  });
});

it('the app hears which draft a window got, or that it got none', async () => {
  const got: unknown[] = [];
  const failed: unknown[] = [];
  let works = true;
  registerIpc({
    engine: { request: async () => (works ? { draftId: 'x' } : Promise.reject(new AppException('NOT_FOUND', 'Gone.'))) } as never,
    mainHandlers: {} as never,
    isTrustedSender: () => true,
    log: { error: () => undefined } as never,
    onDraft: (sender, draftId) => got.push([sender, draftId]),
    onNoDraft: (sender) => failed.push(sender),
  });
  const rpc = handlers.get('rpc')!;
  expect(await rpc({ sender: 'w1' }, 'compose.prepare', { mode: 'new' })).toEqual({ ok: true, value: { draftId: 'x' } });
  works = false;
  expect(await rpc({ sender: 'w2' }, 'compose.prepare', byRow(5))).toMatchObject({ ok: false });
  expect(got).toEqual([['w1', 'x']]);
  expect(failed).toEqual(['w2']);
  // What the window asks before that: it shows the error then, and never asks for its draft.
  for (const channel of ['accounts.list', 'accounts.statuses', 'settings.get']) {
    works = false;
    expect(await rpc({ sender: channel }, channel)).toMatchObject({ ok: false });
    works = true;
    if (channel !== 'settings.get') expect(await rpc({ sender: channel }, channel)).toMatchObject({ ok: true });
  }
  works = false;
  await rpc({ sender: 'w3' }, 'folders.list', {});
  expect(got).toHaveLength(1);
  expect(failed).toEqual(['w2', 'accounts.list', 'accounts.statuses', 'settings.get']);
});
