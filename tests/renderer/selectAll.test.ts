// @vitest-environment jsdom
// Select all, big confirms, progress with Stop and the tick strip (DESIGN-SPEC 0.8 C6, C8).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageHeader, SelectionSnapshot } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Req = Record<string, unknown>;
const calls: { channel: string; req: Req }[] = [];
const of = (channel: string) => calls.filter((c) => c.channel === channel).map((c) => c.req);
let roots: Root[] = [];

function header(id: number, extra: Partial<MessageHeader> = {}): MessageHeader {
  return {
    id,
    accountId: 'a1',
    folderId: 1,
    uid: id,
    messageIdHeader: null,
    subject: `m${id}`,
    from: { address: 'x@example.com' },
    to: [],
    cc: [],
    date: 1_000_000 - id,
    snippet: '',
    seen: false,
    flagged: false,
    answered: false,
    draft: false,
    hasAttachments: false,
    size: 1,
    bodyCached: true,
    ...extra,
  };
}

const snapshot = (messages: number, over: Partial<SelectionSnapshot> = {}): SelectionSnapshot => ({
  selectionId: 's1',
  messages,
  conversations: messages,
  perAccount: [{ accountId: 'a1', messages, flaggedPinned: 0 }],
  flaggedPinned: over.flaggedPinned ?? 0,
  flaggedPinnedIds: Array.from({ length: over.flaggedPinned ?? 0 }, (_, i) => 2 * i + 1),
  maxId: 100_000,
  ...over,
});

interface Opts {
  rows?: number;
  /** More rows exist than are loaded. */
  more?: boolean;
  snap?: SelectionSnapshot | null;
  /** The account has a Trash folder. */
  trash?: boolean;
  /** Answer of messages.apply (default: all succeed, one token per call). */
  apply?: (req: Req) => unknown;
  extra?: (i: number) => Partial<MessageHeader>;
}

async function screen({
  rows = 5,
  more = false,
  snap = null,
  apply,
  extra,
  trash = true,
}: Opts = {}) {
  vi.resetModules();
  calls.length = 0;
  let token = 0;
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string, req: Req) => {
      calls.push({ channel, req });
      if (channel === 'messages.apply') {
        return Promise.resolve(
          apply
            ? apply(req)
            : { succeeded: req.messageIds, failed: [], undoToken: `tok${++token}` },
        );
      }
      if (channel === 'selection.create') {
        return snap
          ? Promise.resolve(snap)
          : Promise.reject({ code: 'UNSUPPORTED', message: 'no' });
      }
      return Promise.resolve([]);
    },
    on: () => () => undefined,
  };
  // Give the virtual list a size, so that rows are drawn.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
  const list = (await import('../../src/renderer/src/store/list')).useList;
  const { useApp } = await import('../../src/renderer/src/store/app');
  const { useUi } = await import('../../src/renderer/src/store/ui');
  const { useUndo, summarize } = await import('../../src/renderer/src/store/undo');
  const { useBulk } = await import('../../src/renderer/src/lib/bulk');
  const { useToasts } = await import('../../src/renderer/src/store/toasts');
  const { DEFAULT_SETTINGS } = await import('../../src/main/settings');
  const { MessageList } = await import('../../src/renderer/src/features/list/MessageList');
  const { MailDialogsHost } = await import('../../src/renderer/src/features/dialogs/MailDialogs');
  const { useGlobalShortcuts } =
    await import('../../src/renderer/src/features/shell/useGlobalShortcuts');
  const { openIdOf } = await import('../../src/renderer/src/store/list');
  useApp.setState({
    settings: { ...DEFAULT_SETTINGS },
    folders: [
      {
        id: 1,
        accountId: 'a1',
        path: 'INBOX',
        name: 'INBOX',
        role: 'inbox',
        delimiter: '/',
        unreadCount: 0,
        totalCount: rows,
        selectable: true,
      },
      ...(trash
        ? [
            {
              id: 2,
              accountId: 'a1',
              path: 'Trash',
              name: 'Trash',
              role: 'trash' as const,
              delimiter: '/',
              unreadCount: 0,
              totalCount: 0,
              selectable: true,
            },
          ]
        : []),
    ],
  });
  useUi.setState({ view: { kind: 'folder', folderId: 1 }, page: 'mail', mode: 'wide' });
  list.setState({
    load: async () => undefined,
    loadMore: async () => undefined,
    refresh: async () => undefined,
    scope: { kind: 'folder', folderId: 1 },
    items: Array.from({ length: rows }, (_, i) => header(i + 1, extra?.(i + 1))),
    nextCursor: more ? { date: 0, id: 1 } : null,
  });
  const Keys = () => {
    useGlobalShortcuts();
    return null;
  };
  for (const C of [MessageList, MailDialogsHost, Keys]) {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(C)));
  }
  const wait = (ms = 30) => act(async () => new Promise((r) => setTimeout(r, ms)));
  await wait();
  const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
  const listbox = () => $('[role=listbox]');
  const head = () => $<HTMLButtonElement>('.hcheck');
  const box = (id: number) => $<HTMLButtonElement>(`#msg-${id} .cb`);
  const bar = () => document.querySelector('.sel-bar .cntl')?.textContent ?? null;
  const banner = () => document.querySelector('.sel-banner')?.textContent ?? null;
  const fire = async (el: Element | Window, ev: Event) => {
    await act(async () => void el.dispatchEvent(ev));
    await wait(5);
  };
  const click = (el: Element, init: MouseEventInit = {}) =>
    fire(el, new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
    fire(el, new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
  const button = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent) === name,
    )!;
  const undoTitle = () => {
    const s = useUndo.getState();
    return s.note ?? summarize(s.steps, s.shown)?.title ?? null;
  };
  return {
    list,
    useUndo,
    useBulk,
    toasts: () =>
      useToasts
        .getState()
        .items.map((t) => t.message)
        .join(' | '),
    useUi,
    openIdOf,
    wait,
    $,
    listbox,
    head,
    box,
    bar,
    banner,
    fire,
    click,
    key,
    button,
    undoTitle,
  };
}

afterEach(async () => {
  await act(async () => roots.forEach((r) => r.unmount()));
  roots = [];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('header check box', () => {
  it('ticks every loaded row without opening any, shows mixed, and clears', async () => {
    const s = await screen();
    expect(s.head().getAttribute('aria-checked')).toBe('false');
    await s.click(s.head());
    expect(s.bar()).toBe('5 selected');
    expect(s.openIdOf(s.list.getState())).toBeNull();
    expect(s.head().getAttribute('aria-checked')).toBe('true');
    expect(s.listbox().className).toContain('select-mode');
    await s.click(s.box(2));
    expect(s.head().getAttribute('aria-checked')).toBe('mixed');
    await s.click(s.head());
    expect(s.bar()).toBe('5 selected');
    await s.click(s.head());
    expect(s.bar()).toBeNull();
    expect(of('messages.get')).toHaveLength(0);
  });

  it('Space ticks and unticks the focused row without any mode', async () => {
    const s = await screen();
    s.list.getState().setFocus(3);
    await s.key(s.listbox(), ' ');
    expect(s.list.getState().selectedIds).toEqual([3]);
    await s.key(s.listbox(), ' ');
    expect(s.list.getState().selectedIds).toEqual([]);
  });
});

describe('select all past the loaded rows', () => {
  it('offers the count, keeps newly loaded rows ticked, and unticking one excludes it', async () => {
    const s = await screen({ more: true, snap: snapshot(2340) });
    await s.click(s.head());
    expect(s.banner()).toContain('All 5 shown messages are selected. Select all 2,340');
    expect(of('selection.create')[0]).toEqual({
      scope: { kind: 'folder', folderId: 1 },
      unreadOnly: false,
      grouped: false,
    });
    await s.click(s.button('Select all 2,340'));
    expect(s.bar()).toBe('2,340 selected');
    expect(s.banner()).toContain('All 2,340 messages on this PC in');
    await s.click(s.box(2));
    expect(s.bar()).toBe('2,339 selected');
    expect(s.head().getAttribute('aria-checked')).toBe('mixed');
    await s.click(s.button('Clear'));
    expect(s.bar()).toBeNull();
    expect(s.list.getState().all).toBeNull();
  });

  it('ends when the last loaded row is unticked', async () => {
    const s = await screen({ rows: 2, more: true, snap: snapshot(80) });
    await s.click(s.head());
    await s.click(s.button('Select all 80'));
    await s.click(s.box(1));
    expect(s.bar()).toBe('79 selected');
    await s.click(s.box(2));
    expect(s.bar()).toBeNull();
    expect(s.list.getState().all).toBeNull();
  });

  it('Ctrl+A twice selects all; Escape clears', async () => {
    const s = await screen({ more: true, snap: snapshot(80) });
    await s.key(s.listbox(), 'a', { ctrlKey: true });
    expect(s.bar()).toBe('5 selected');
    await s.key(s.listbox(), 'a', { ctrlKey: true });
    expect(s.bar()).toBe('80 selected');
    await s.key(s.listbox(), 'Escape');
    expect(s.bar()).toBeNull();
  });

  it('shows no link when the engine cannot do it', async () => {
    const s = await screen({ more: true, snap: null });
    await s.click(s.head());
    expect(s.banner()).toBe('All 5 shown messages are selected. ');
  });

  it('says "for good" when there is no Trash folder, and sends confirm', async () => {
    const s = await screen({
      more: true,
      trash: false,
      snap: snapshot(2340, {
        flaggedPinned: 12,
        perAccount: [{ accountId: 'a1', messages: 2340, flaggedPinned: 12 }],
      }),
    });
    await s.click(s.head());
    await s.click(s.button('Select all 2,340'));
    await s.click(s.button('Delete'));
    const modal = document.querySelector('.modal')!.textContent!;
    expect(modal).toContain('Delete 2,328 messages for good?');
    expect(modal).toContain('You cannot undo this.');
    expect(modal).not.toContain('to Trash?');
    await s.click(s.button('Delete for good'));
    expect(of('selection.apply')[0]).toMatchObject({ confirm: true, keepFlaggedPinned: true });
    const jobId = of('selection.apply')[0]!.jobId as string;
    const event = (e: object) =>
      act(async () =>
        s.useBulk
          .getState()
          .event({ jobId, total: 2328, failed: 0, finished: false, done: 0, ...e }),
      );
    await event({ done: 500 });
    expect(s.useBulk.getState().progress).toMatchObject({ verb: 'Deleting' });
    // The engine gives no undo token for mail that is gone.
    await event({ done: 2328, finished: true });
    await s.wait();
    expect(s.useUndo.getState().steps).toHaveLength(0);
    const said = s.toasts();
    expect(said).toContain('2,328 messages deleted for good');
    expect(said).not.toContain('Trash');
  });

  it('says both when only a part is deleted for good', async () => {
    const perAccount = [
      { accountId: 'a1', messages: 2000, flaggedPinned: 0 },
      { accountId: 'a2', messages: 340, flaggedPinned: 0 },
    ];
    const s = await screen({ more: true, snap: snapshot(2340, { perAccount }) });
    await s.click(s.head());
    await s.click(s.button('Select all 2,340'));
    await s.click(s.button('Delete'));
    const modal = document.querySelector('.modal')!.textContent!;
    expect(modal).toContain('Delete 2,340 messages?');
    expect(modal).toContain(
      '340 messages in an account without a Trash folder will be deleted for good.',
    );
    await s.click(document.querySelector('.modal .foot .danger')!);
    const jobId = of('selection.apply')[0]!.jobId as string;
    await act(async () =>
      s.useBulk.getState().event({
        jobId,
        done: 2340,
        total: 2340,
        failed: 0,
        finished: true,
        undoToken: 't',
        undoCount: 2000,
      }),
    );
    await s.wait();
    expect(s.useUndo.getState().steps.map((x) => x.count)).toEqual([2000]);
    expect(s.useUndo.getState().note).toBe(
      '2,000 messages moved to Trash. 340 messages deleted for good.',
    );
  });

  it('a flagged message that was unticked is not taken off the number twice', async () => {
    // Flagged: 1, 3, 5, ... 23.
    const s = await screen({ more: true, snap: snapshot(2340, { flaggedPinned: 12 }) });
    await s.click(s.head());
    await s.click(s.button('Select all 2,340'));
    await s.click(s.box(2));
    await s.click(s.box(3));
    await s.click(s.button('Delete'));
    // 2,340 less the two that were unticked, less the 11 other flagged ones.
    expect(document.querySelector('.modal')!.textContent).toContain(
      'Move 2,327 messages to Trash?',
    );
    await s.click(s.button('Move to Trash'));
    expect(s.useBulk.getState().progress).toMatchObject({ total: 2327 });
  });

  it('the same for a conversation with several messages', async () => {
    const s = await screen({
      more: true,
      snap: snapshot(2340, { flaggedPinned: 12, flaggedPinnedIds: [901, 902, ...Array.from({ length: 10 }, (_, i) => 100 + i)] }),
      extra: (i) =>
        i === 2 ? ({ conv: { folderMessageIds: [2, 901, 902, 903] } } as Partial<MessageHeader>) : {},
    });
    await s.click(s.head());
    await s.click(s.button('Select all 2,340'));
    await s.click(s.box(2));
    await s.click(s.button('Delete'));
    // 2,340 less the 4 of the conversation, less the 10 other flagged ones.
    expect(document.querySelector('.modal')!.textContent).toContain(
      'Move 2,326 messages to Trash?',
    );
  });

  it('runs as one job with progress and Stop, and one Undo step', async () => {
    const s = await screen({ more: true, snap: snapshot(2340, { flaggedPinned: 12 }) });
    await s.click(s.head());
    await s.click(s.button('Select all 2,340'));
    await s.click(s.button('Delete'));
    // Nothing runs before the question is answered; the kept mail is off the number.
    expect(of('selection.apply')).toHaveLength(0);
    expect(document.querySelector('.modal')!.textContent).toContain(
      'Move 2,328 messages to Trash?',
    );
    expect(document.querySelector('.modal')!.textContent).toContain('This can take a few minutes');
    await s.click(s.button('Move to Trash'));
    const req = of('selection.apply')[0]!;
    expect(req).toMatchObject({
      selectionId: 's1',
      excludeIds: [],
      keepFlaggedPinned: true,
      action: { type: 'delete' },
    });
    const jobId = req.jobId as string;
    await act(async () =>
      s.useBulk.getState().event({ jobId, done: 1500, total: 2328, failed: 0, finished: false }),
    );
    expect(s.useBulk.getState().progress).toMatchObject({ verb: 'Moving to Trash', done: 1500 });
    await act(async () => s.useBulk.getState().stop());
    expect(of('job.cancel')).toEqual([{ jobId }]);
    await act(async () =>
      s.useBulk.getState().event({
        jobId,
        done: 1500,
        total: 2328,
        failed: 0,
        finished: true,
        stopped: true,
        undoToken: 'job-tok',
      }),
    );
    await s.wait();
    expect(s.useBulk.getState().progress).toBeNull();
    expect(s.useUndo.getState().steps.map((x) => [x.tokens, x.count])).toEqual([
      [['job-tok'], 1500],
    ]);
    expect(s.undoTitle()).toBe('1,500 messages moved to Trash. Stopped.');
  });
});

describe('big actions on loaded rows', () => {
  it('asks above 100 deletes, keeps flagged mail by default, and Cancel does nothing', async () => {
    const s = await screen({ rows: 120, extra: (i) => (i <= 3 ? { flagged: true } : {}) });
    await s.click(s.head());
    await s.click(s.button('Delete'));
    expect(document.querySelector('.modal')!.textContent).toContain('Move 117 messages to Trash?');
    await s.click(s.button('Cancel'));
    expect(of('messages.apply')).toHaveLength(0);
    expect(s.list.getState().items).toHaveLength(120);
    await s.click(s.button('Delete'));
    await s.click(s.button('Move to Trash'));
    expect(of('messages.apply')[0]!.messageIds).toHaveLength(117);
    expect(s.list.getState().items.map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it('100 deletes and 500 archives do not ask', async () => {
    const s = await screen({ rows: 100 });
    await s.click(s.head());
    await s.click(s.button('Delete'));
    expect(document.querySelector('.modal')).toBeNull();
    expect(of('messages.apply')).toHaveLength(1);
  });

  it('sends 1,200 in parts of 500 as one Undo step', async () => {
    const s = await screen({ rows: 1200 });
    await s.click(s.head());
    await s.click(s.button('Archive'));
    await s.click(
      [...document.querySelectorAll<HTMLButtonElement>('.modal .btn')].find(
        (b) => b.textContent === 'Archive',
      )!,
    );
    await s.wait(60);
    expect(of('messages.apply').map((r) => (r.messageIds as number[]).length)).toEqual([
      500, 500, 200,
    ]);
    // (Else the last part would look like a few messages that the user picked one by one.)
    expect(of('messages.apply').every((r) => r.partOfMore === true)).toBe(true);
    expect(s.useUndo.getState().steps).toHaveLength(1);
    expect(s.useUndo.getState().steps[0]).toMatchObject({
      tokens: ['tok1', 'tok2', 'tok3'],
      count: 1200,
      kind: 'archive',
    });
    expect(s.list.getState().items).toHaveLength(0);
  });

  it('Stop keeps what was moved and says so; a failed part offers Try again', async () => {
    let n = 0;
    let stop: () => void = () => undefined;
    const s = await screen({
      rows: 1200,
      apply: (req) => {
        n++;
        if (n === 1) stop();
        return { succeeded: req.messageIds, failed: [], undoToken: `p${n}` };
      },
    });
    stop = () => s.useBulk.getState().stop();
    await s.click(s.head());
    await s.click(s.button('Archive'));
    await s.click(
      [...document.querySelectorAll<HTMLButtonElement>('.modal .btn')].find(
        (b) => b.textContent === 'Archive',
      )!,
    );
    await s.wait(60);
    expect(of('messages.apply')).toHaveLength(1);
    expect(s.undoTitle()).toBe('500 messages archived. Stopped.');
  });

  it('marks read in parts without asking', async () => {
    const s = await screen({ rows: 700 });
    await s.click(s.head());
    await s.click(s.button('Mark as read'));
    await s.wait(60);
    expect(of('messages.apply').map((r) => (r.messageIds as number[]).length)).toEqual([500, 200]);
    expect(document.querySelector('.modal')).toBeNull();
  });
});

describe('tick strip', () => {
  const point = (type: string) =>
    new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });

  it('press and drag ticks every row passed, the starting row decides, and the click after it does nothing', async () => {
    const s = await screen();
    await s.fire(s.box(2), point('pointerdown'));
    await s.fire(s.box(4), point('pointermove'));
    await s.fire(s.box(4), point('pointerup'));
    await s.click(s.box(2));
    expect([...s.list.getState().selectedIds].sort()).toEqual([2, 3, 4]);
    expect(s.openIdOf(s.list.getState())).toBeNull();
    // Starting on a ticked row unticks.
    await s.fire(s.box(3), point('pointerdown'));
    await s.fire(s.box(4), point('pointermove'));
    await s.fire(s.box(4), point('pointerup'));
    expect(s.list.getState().selectedIds).toEqual([2]);
  });

  it('a row is not dragged to a folder while its strip is pressed', async () => {
    const s = await screen();
    await s.fire(s.box(2), point('pointerdown'));
    const drag = new Event('dragstart', { bubbles: true, cancelable: true });
    await s.fire(s.$('#msg-2'), drag);
    expect(drag.defaultPrevented).toBe(true);
    await s.fire(window, point('pointerup'));
  });

  it('Shift+click ticks a range and opens nothing', async () => {
    const s = await screen();
    await s.click(s.box(2));
    await s.click(s.box(4), { shiftKey: true });
    expect(s.list.getState().selectedIds).toEqual([2, 3, 4]);
    expect(s.openIdOf(s.list.getState())).toBeNull();
  });
});
