// @vitest-environment jsdom
// The Senders page while the first count of older mail runs: what the engine says, and in which order.
// The engine sends `senders:progress` only (the last one with done >= total) and no `senders:changed` for it.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent, SenderRow, SendersListRes } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);

/** The list questions that were asked; each waits until the test answers it. */
let asked: ((res: SendersListRes) => void)[] = [];
let answered = 0;
let choiceAsks = 0;
let unsubscribeAsks = 0;
const listeners = new Set<(e: AppEvent) => void>();
(window as unknown as { api: unknown }).api = {
  invoke: (channel: string) => {
    if (channel === 'senders.list') return new Promise<SendersListRes>((r) => asked.push(r));
    if (channel === 'senderChoice.list') {
      choiceAsks++;
      return Promise.resolve([]);
    }
    if (channel === 'senders.unsubscribeInfo') {
      unsubscribeAsks++;
      return Promise.resolve([]);
    }
    // The dialog's numbers: they do not come from the count.
    if (channel === 'cleanup.preview') return new Promise(() => undefined);
    return Promise.resolve(undefined);
  },
  on: (cb: (e: AppEvent) => void) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
};

const { SendersTabPanel } = await import('../../src/renderer/src/features/senders/SendersList');
const { AutomaticTab } = await import('../../src/renderer/src/features/senders/AutomaticTab');
const { CleanupDialog } = await import('../../src/renderer/src/features/senders/CleanupDialog');
const { useSenders, COUNT_POLL } =
  await import('../../src/renderer/src/features/senders/sendersStore');

const row = (address: string): SenderRow => ({
  address,
  name: null,
  mail: 3,
  neverOpened: 1,
  toClean: 3,
  toCleanInPeriod: 3,
  lastMs: Date.now(),
  accountIds: ['a'],
  protected: false,
  newsletter: false,
  choice: null,
});
const list = (addresses: string[], done: number | null): SendersListRes => ({
  items: addresses.map(row),
  nextCursor: null,
  total: addresses.length,
  counting: done === null ? null : { done, total: 100 },
});

const tick = (ms = 20) => act(async () => new Promise<void>((r) => setTimeout(r, ms)));
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await tick(20);
  }
  throw new Error(`timed out: ${what}\n${document.body.textContent}`);
}
const text = () => document.body.textContent ?? '';
const emit = async (e: AppEvent) => {
  await act(async () => listeners.forEach((l) => l(e)));
};
const progress = (done: number) => emit({ type: 'senders:progress', done, total: 100 });
/** Answers the oldest question that waits. */
const answer = async (res: SendersListRes) => {
  await until(() => asked.length > answered, 'a list question');
  await act(async () => asked[answered++]!(res));
};

const roots: Root[] = [];
/** Every time the page said "No senders yet", also for one frame. */
let saidNone = 0;
let watcher: MutationObserver;
async function mount(component: () => unknown) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(createElement(component as never)));
}

beforeEach(() => {
  asked = [];
  answered = 0;
  saidNone = 0;
  // Far away: a test that needs the looking again makes it short.
  COUNT_POLL.ms = 60_000;
  useSenders.setState({
    rows: [],
    total: 0,
    cursor: null,
    counting: null,
    loading: true,
    error: null,
    ticked: new Map(),
    scrollTop: 0,
    active: 0,
  });
  watcher = new MutationObserver(() => {
    if (text().includes('No senders yet')) saidNone++;
  });
  watcher.observe(document.body, { subtree: true, childList: true, characterData: true });
});

afterEach(async () => {
  watcher.disconnect();
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  while (answered < asked.length) await act(async () => asked[answered++]!(list([], null)));
  await tick(400);
  while (answered < asked.length) await act(async () => asked[answered++]!(list([], null)));
  document.body.innerHTML = '';
  listeners.clear();
});

describe('the Senders page while the first count runs', () => {
  it('shows the rows by itself when the count ends', async () => {
    await mount(SendersTabPanel);
    await answer(list([], 0));
    await progress(60);
    expect(text()).toContain('Counting your senders... 60%');
    await progress(100);
    expect(text()).toContain('Counting your senders...');
    await answer(list(['news@a.example'], null));
    expect(text()).toContain('news@a.example');
    expect(text()).not.toContain('Counting');
    expect(saidNone).toBe(0);
  });

  it('asks again after the end when a question was still open', async () => {
    await mount(SendersTabPanel);
    await progress(100);
    // Worked out before the end: it must not be the last word.
    await answer(list([], 50));
    await answer(list(['news@a.example'], null));
    expect(text()).toContain('news@a.example');
    expect(saidNone).toBe(0);
  });

  it('gets the rows when the end was not heard at all', async () => {
    COUNT_POLL.ms = 50;
    await mount(SendersTabPanel);
    await answer(list([], 90));
    await answer(list(['news@a.example'], null));
    expect(text()).toContain('news@a.example');
    expect(saidNone).toBe(0);
    // Done: nothing more is asked.
    const n = asked.length;
    await tick(200);
    expect(asked.length).toBe(n);
  });

  it('shows rows found so far, without the loading picture in between', async () => {
    COUNT_POLL.ms = 50;
    await mount(SendersTabPanel);
    await answer(list([], 0));
    await until(() => asked.length > 1, 'looking again');
    expect(document.querySelector('.snd-skel')).toBeNull();
    // No second question while one is open.
    await tick(200);
    expect(asked.length).toBe(2);
    await answer(list(['news@a.example'], 40));
    expect(text()).toContain('news@a.example');
    expect(text()).toContain('Counting your senders... 40%');
  });

  it('keeps the rows still while one is ticked, until the count ends', async () => {
    COUNT_POLL.ms = 50;
    await mount(SendersTabPanel);
    await answer(list(['b@b.example'], 20));
    act(() => useSenders.getState().toggle(row('b@b.example')));
    await answer(list(['a@a.example', 'b@b.example'], 60));
    expect(text()).not.toContain('a@a.example');
    await answer(list(['a@a.example', 'b@b.example'], null));
    expect(text()).toContain('a@a.example');
    expect(useSenders.getState().ticked.size).toBe(1);
  });

  it('keeps the rows still while the mouse or the keyboard is in the list', async () => {
    COUNT_POLL.ms = 50;
    await mount(SendersTabPanel);
    await answer(list(['b@b.example'], 20));
    const grid = document.querySelector<HTMLElement>('.snd-grid')!;
    // jsdom has no mouse: the grid is told to answer as a hovered one.
    const hover = vi.spyOn(grid, 'matches').mockImplementation((q) => q.includes(':hover'));
    await answer(list(['a@a.example', 'b@b.example'], 40));
    expect(text()).not.toContain('a@a.example');
    expect(text()).toContain('Counting your senders... 40%');
    hover.mockRestore();
    act(() => grid.querySelector<HTMLElement>('input, button, [tabindex]')!.focus());
    await answer(list(['a@a.example', 'b@b.example'], 60));
    expect(text()).not.toContain('a@a.example');
    act(() => (document.activeElement as HTMLElement).blur());
    await answer(list(['a@a.example', 'b@b.example'], 80));
    expect(text()).toContain('a@a.example');
  });

  it('says "No senders yet" when the count ended and there are none', async () => {
    await mount(SendersTabPanel);
    await answer(list([], 0));
    await progress(100);
    expect(saidNone).toBe(0);
    await answer(list([], null));
    expect(text()).toContain('No senders yet');
  });

  it('the clean-up dialog asks again how to unsubscribe when the count ends', async () => {
    await mount(() =>
      createElement(CleanupDialog, {
        req: { kind: 'one', address: 'news@a.example', name: 'News' } as never,
        onClose: () => undefined,
      }),
    );
    await tick();
    expect(unsubscribeAsks).toBe(1);
    await progress(100);
    await tick();
    expect(unsubscribeAsks).toBe(2);
  });

  it('the Automatic tab reads its names again when the count ends', async () => {
    choiceAsks = 0;
    await mount(AutomaticTab);
    await tick();
    expect(choiceAsks).toBe(1);
    await progress(60);
    await tick();
    expect(choiceAsks).toBe(1);
    await progress(100);
    await tick();
    expect(choiceAsks).toBe(2);
  });
});
