// @vitest-environment jsdom
// What is ticked is what Delete affects, and after a bulk delete the keyboard stays in place.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationRow, Folder, MessageHeader } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const header = (id: number, seen = true): MessageHeader =>
  ({
    id,
    accountId: 'a1',
    folderId: 1,
    uid: id,
    messageIdHeader: null,
    subject: `m${id}`,
    from: { name: 'S', address: 's@example.com' },
    to: [],
    cc: [],
    date: 1_700_000_000_000 - id * 1000,
    snippet: '',
    seen,
    flagged: false,
    answered: false,
    draft: false,
    hasAttachments: false,
    size: 1,
    bodyCached: true,
    threadId: `t${id}`,
  }) as unknown as MessageHeader;

const conv = (id: number): ConversationRow =>
  ({
    threadId: `t${id}`,
    accountId: 'a1',
    messageIds: [id],
    folderMessageIds: [id],
    count: 1,
    unreadCount: 0,
    hasFlag: false,
    hasAttachment: false,
    latest: { id, title: `m${id}`, from: null, date: 1_700_000_000_000 - id * 1000, snippet: '' },
  }) as unknown as ConversationRow;

const inbox = {
  id: 1,
  accountId: 'a1',
  path: 'INBOX',
  name: 'Inbox',
  role: 'inbox',
  delimiter: '/',
  unreadCount: 0,
  totalCount: 5,
  selectable: true,
} as Folder;

let calls: { channel: string; req: Record<string, unknown> }[];

beforeEach(() => {
  vi.resetModules();
  calls = [];
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string, req: Record<string, unknown>) => {
      calls.push({ channel, req });
      if (channel === 'messages.apply')
        return Promise.resolve({ succeeded: req.messageIds, failed: [], undoToken: 'u' });
      if (channel === 'conversations.act') {
        const t = req.threadIds as string[];
        return Promise.resolve({
          succeeded: t,
          failed: [],
          messageCount: t.length,
          undoToken: 'u',
        });
      }
      return Promise.resolve(undefined);
    },
    on: () => () => undefined,
  };
});

async function setup(grouped = false) {
  const { useApp } = await import('../../src/renderer/src/store/app');
  const { useList, conversationItem } = await import('../../src/renderer/src/store/list');
  const actions = await import('../../src/renderer/src/lib/actions');
  useApp.setState({ folders: [inbox], accounts: [] });
  const ids = [1, 2, 3, 4, 5];
  useList.setState({
    items: grouped ? ids.map((i) => conversationItem(conv(i), 1)) : ids.map((i) => header(i)),
    grouped,
    scope: { kind: 'folder', folderId: 1 },
  });
  return { list: useList, actions };
}
const sel = (l: { getState: () => { selectedIds: number[] } }) => l.getState().selectedIds;

describe('ticking a box while a mail is open', () => {
  it('selects only the ticked row, then adds further ticks', async () => {
    const { list } = await setup();
    list.getState().selectOnly(1);
    list.getState().tick(3);
    expect(sel(list)).toEqual([3]);
    list.getState().tick(4);
    expect(sel(list)).toEqual([3, 4]);
    list.getState().tick(3);
    list.getState().tick(5);
    expect(sel(list)).toEqual([4, 5]);
  });

  it('the box of the open row ticks it; unticking the last box gives the open mail back', async () => {
    const { list } = await setup();
    list.getState().selectOnly(2);
    list.getState().tick(2);
    expect(sel(list)).toEqual([2]);
    expect(list.getState().boxMode).toBe(true);
    list.getState().tick(2);
    expect(sel(list)).toEqual([2]);
    expect(list.getState().boxMode).toBe(false);
  });

  it('never changes which mail is open, with or without one open', async () => {
    const { list } = await setup();
    const { openIdOf } = await import('../../src/renderer/src/store/list');
    const open = () => openIdOf(list.getState());
    list.getState().tick(3);
    expect([sel(list), open()]).toEqual([[3], null]);
    list.getState().tick(3);
    expect([sel(list), open()]).toEqual([[], null]);
    list.getState().selectOnly(1);
    list.getState().tick(3);
    expect([sel(list), open()]).toEqual([[3], 1]);
    list.getState().rangeTo(5);
    expect([sel(list), open()]).toEqual([[3, 4, 5], 1]);
    list.getState().toggle(4);
    list.getState().clearSelection();
    expect([sel(list), open()]).toEqual([[1], 1]);
  });

  it('select mode with nothing ticked: keys act on the row under the cursor, never on the open mail', async () => {
    const { list } = await setup();
    const { targetIds, openIdOf } = await import('../../src/renderer/src/store/list');
    const targets = () => targetIds(list.getState());
    list.getState().selectOnly(1);
    list.getState().setSelectMode(true);
    list.getState().setFocus(3); // the arrows only move
    expect([openIdOf(list.getState()), targets()]).toEqual([1, [3]]);
    list.setState({ focusId: null });
    expect(targets()).toEqual([]);
    list.getState().tick(4);
    list.getState().setFocus(5);
    expect(targets()).toEqual([4]);
    list.getState().setSelectMode(false);
    expect(targets()).toEqual([1]); // outside select mode: the open mail, as before
  });

  it('the Delete key in select mode: the row under the cursor, or the mail that is read when focus is there', async () => {
    const { list } = await setup();
    const { useGlobalShortcuts } = await import('../../src/renderer/src/features/shell/useGlobalShortcuts');
    const { useUi } = await import('../../src/renderer/src/store/ui');
    useUi.setState({ page: 'mail', view: { kind: 'all' } });
    document.body.innerHTML = '<div id="pane-list" tabindex="0"></div><div id="pane-reading" tabindex="0"></div><div id="r"></div>';
    const Keys = () => (useGlobalShortcuts(), null);
    const root = createRoot(document.getElementById('r')!);
    await act(async () => root.render(createElement(Keys)));
    const press = async (pane: string) => {
      calls = [];
      await act(async () => {
        document.getElementById(pane)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      });
      return calls.filter((c) => c.channel === 'messages.apply').map((c) => c.req.messageIds);
    };
    const prepare = (focus: number | null) => {
      list.getState().selectOnly(1);
      list.getState().setSelectMode(true);
      list.setState({ focusId: focus });
    };
    prepare(null);
    expect(await press('pane-list')).toEqual([]);
    prepare(3);
    expect(await press('pane-list')).toEqual([[3]]);
    prepare(4);
    expect(await press('pane-reading')).toEqual([[1]]);
    await act(async () => root.unmount());
  });

  it('Ctrl+click and Shift+click keep their normal meaning', async () => {
    const { list } = await setup();
    list.getState().selectOnly(1);
    list.getState().toggle(3);
    expect(sel(list)).toEqual([1, 3]);
    list.getState().selectOnly(2);
    list.getState().rangeTo(4);
    expect(sel(list)).toEqual([2, 3, 4]);
    // A tick on top of several selected rows adds to them.
    list.getState().tick(5);
    expect(sel(list)).toEqual([2, 3, 4, 5]);
  });

  it('select mode starts with nothing ticked and ends with the open mail back', async () => {
    const { list } = await setup();
    list.getState().selectOnly(2);
    list.getState().setSelectMode(true);
    expect(sel(list)).toEqual([]);
    list.getState().tick(4);
    list.getState().tick(4);
    expect([sel(list), list.getState().boxMode]).toEqual([[], true]);
    list.getState().setSelectMode(false);
    expect(sel(list)).toEqual([2]);
  });

  it('works on conversations', async () => {
    const { list, actions } = await setup(true);
    list.getState().selectOnly(1);
    list.getState().tick(3);
    await actions.applyToMessages(sel(list), { type: 'delete' });
    expect(calls.find((c) => c.channel === 'conversations.act')!.req.threadIds).toEqual(['t3']);
  });

  it('an unread-only list keeps the open row while another is ticked, and Delete leaves it alone', async () => {
    const { list, actions } = await setup();
    list.setState({ unreadOnly: true, stickyIds: [2] });
    list.getState().selectOnly(2);
    list.getState().tick(4);
    expect(list.getState().items.map((m) => m.id)).toEqual([1, 2, 3, 4, 5]);
    await actions.applyToMessages(sel(list), { type: 'delete' });
    expect(calls.find((c) => c.channel === 'messages.apply')!.req.messageIds).toEqual([4]);
    expect(sel(list)).toEqual([2]);
  });

  it('deleting one ticked row does not open its neighbour, in either list kind', async () => {
    for (const grouped of [false, true]) {
      const { list, actions } = await setup(grouped);
      list.getState().tick(3);
      await actions.applyToMessages(sel(list), { type: 'delete' });
      expect(sel(list)).toEqual([]);
      expect(list.getState().focusId).toBe(4);
    }
  });
});

describe('focus after a bulk action', () => {
  it('goes to the row that moved into the first removed place, without opening or reading it', async () => {
    const { list, actions } = await setup();
    list.getState().selectOnly(2);
    list.getState().toggle(3);
    await actions.applyToMessages([2, 3], { type: 'archive' });
    expect(list.getState().focusId).toBe(4);
    expect(sel(list)).toEqual([]);
    expect(calls.filter((c) => c.channel === 'messages.apply')).toHaveLength(1);
  });

  it('goes to the new last row when the end of the list was removed, in conversations too', async () => {
    const { list, actions } = await setup(true);
    list.getState().selectOnly(4);
    list.getState().toggle(5);
    await actions.applyToMessages([4, 5], { type: 'move', destFolderId: 1 });
    expect(list.getState().focusId).toBe(3);
    expect(sel(list)).toEqual([]);
  });

  it('a single open mail still opens its neighbour', async () => {
    const { list, actions } = await setup();
    (await import('../../src/renderer/src/store/app')).useApp.setState({
      settings: {
        ...(await import('../../src/main/settings')).DEFAULT_SETTINGS,
        afterRemove: 'next',
      },
    });
    list.getState().selectOnly(2);
    await actions.applyToMessages([2], { type: 'delete' });
    expect(sel(list)).toEqual([3]);
  });
});

describe('the message list', () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    document.body.innerHTML = '';
  });

  async function mount() {
    const s = await setup();
    const { useGlobalShortcuts } =
      await import('../../src/renderer/src/features/shell/useGlobalShortcuts');
    const { MessageList } = await import('../../src/renderer/src/features/list/MessageList');
    const { useUi } = await import('../../src/renderer/src/store/ui');
    const Screen = () => {
      useGlobalShortcuts();
      return createElement('div', { id: 'pane-list' }, createElement(MessageList));
    };
    useUi.setState({ view: { kind: 'folder', folderId: 1 }, page: 'mail' });
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    const loaded = s.list.getState().items;
    // The list loads itself on mount: hand it the same rows.
    s.list.setState({ load: async () => undefined, loadMore: async () => undefined });
    await act(async () => root!.render(createElement(Screen)));
    await act(async () => s.list.setState({ items: loaded, loading: false }));
    const box = () => host.querySelector<HTMLElement>('[role=listbox]')!;
    const press = (key: string, target: Element = box()) =>
      act(
        async () =>
          void target.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
          ),
      );
    return { ...s, box, press };
  }
  const settle = () => act(async () => new Promise((r) => setTimeout(r, 10)));

  it('takes the keyboard back and arrows continue from that row', async () => {
    const { list, actions, box, press } = await mount();
    act(() => {
      list.getState().selectOnly(2);
      list.getState().toggle(3);
    });
    expect(document.activeElement).toBe(document.body);
    await act(async () => void (await actions.applyToMessages([2, 3], { type: 'delete' })));
    await settle();
    expect(document.activeElement).toBe(box());
    expect(box().getAttribute('aria-activedescendant')).toBe('msg-4');
    await press('ArrowDown');
    expect(sel(list)).toEqual([5]);
  });

  it('a held Delete key does not go on to the focused row, a new press does', async () => {
    const { list, actions, box } = await mount();
    act(() => {
      list.getState().selectOnly(2);
      list.getState().toggle(3);
    });
    await act(async () => void (await actions.applyToMessages([2, 3], { type: 'delete' })));
    await settle();
    const key = (repeat: boolean) =>
      act(
        async () =>
          void box().dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Delete',
              repeat,
              bubbles: true,
              cancelable: true,
            }),
          ),
      );
    const deletes = () =>
      calls.filter((c) => c.channel === 'messages.apply').map((c) => c.req.messageIds);
    await key(true);
    expect(deletes()).toEqual([[2, 3]]);
    await key(false);
    expect(deletes()).toEqual([[2, 3], [4]]);
  });

  it('x ticks only the focused row while another mail is open, and Delete removes just that', async () => {
    const { list, press } = await mount();
    act(() => {
      list.getState().selectOnly(1);
      list.getState().setFocus(3);
    });
    const { useApp } = await import('../../src/renderer/src/store/app');
    await act(async () =>
      useApp.setState({
        settings: {
          ...(await import('../../src/main/settings')).DEFAULT_SETTINGS,
          shortcutPreset: 'gmail',
        },
      }),
    );
    await press('x');
    expect(sel(list)).toEqual([3]);
    expect(list.getState().selectMode).toBe(true);
    await press('Delete');
    await settle();
    expect(calls.find((c) => c.channel === 'messages.apply')!.req.messageIds).toEqual([3]);
  });
});

describe('rows and the reading pane while ticking', () => {
  let roots: Root[] = [];
  afterEach(() => {
    roots.forEach((r) => act(() => r.unmount()));
    roots = [];
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });
  const wait = (ms = 30) => act(async () => new Promise((r) => setTimeout(r, ms)));

  async function screen(markReadDelayMs = 80) {
    const marked: number[] = [];
    const opened: number[] = [];
    (window as unknown as { api: unknown }).api = {
      invoke: (channel: string, req: Record<string, unknown>) => {
        calls.push({ channel, req });
        if (channel === 'messages.get') {
          const id = req.messageId as number;
          return Promise.resolve({
            id,
            header: header(id, false),
            bcc: [],
            replyTo: [],
            html: null,
            text: `Body ${id}`,
            attachments: [],
            hasRemoteImages: false,
          });
        }
        if (channel === 'messages.apply') {
          if ((req.action as { type: string }).type === 'markRead')
            marked.push(...(req.messageIds as number[]));
          return Promise.resolve({ succeeded: req.messageIds, failed: [] });
        }
        if (channel === 'message.openWindow') opened.push(req.messageId as number);
        return Promise.resolve([]);
      },
      on: () => () => undefined,
    };
    // Give the virtual list a size, so that rows are drawn.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
    const s = await setup();
    const { useApp } = await import('../../src/renderer/src/store/app');
    const { useUi } = await import('../../src/renderer/src/store/ui');
    const { DEFAULT_SETTINGS } = await import('../../src/main/settings');
    const { MessageList } = await import('../../src/renderer/src/features/list/MessageList');
    const { ReadingPane } = await import('../../src/renderer/src/features/reading/ReadingPane');
    const { MenuHost } = await import('../../src/renderer/src/components/ui');
    useApp.setState({ settings: { ...DEFAULT_SETTINGS, markReadDelayMs } });
    useUi.setState({ view: { kind: 'folder', folderId: 1 }, page: 'mail' });
    s.list.setState({
      load: async () => undefined,
      loadMore: async () => undefined,
      items: [1, 2, 3, 4, 5].map((i) => header(i, false)),
    });
    for (const C of [MessageList, ReadingPane, MenuHost]) {
      const host = document.body.appendChild(document.createElement('div'));
      const root = createRoot(host);
      roots.push(root);
      await act(async () => root.render(createElement(C)));
    }
    await wait();
    const row = (id: number) => document.getElementById(`msg-${id}`)!;
    const box = (id: number) => row(id).querySelector<HTMLButtonElement>('.cb')!;
    const click = (el: Element, type = 'click') =>
      act(
        async () =>
          void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true })),
      );
    const bar = () => document.querySelector('.sel-bar .cntl')?.textContent ?? null;
    return { ...s, marked, opened, row, box, click, bar, useUi };
  }

  it('ticking opens nothing, shows "1 selected", and starts no mark-read timer', async () => {
    const { marked, box, click, bar, row } = await screen(20);
    await click(box(3));
    await wait(60);
    expect(bar()).toBe('1 selected');
    expect(document.querySelector('#pane-reading')!.textContent).toContain(
      'Select a message to read it',
    );
    expect(calls.some((c) => c.channel === 'messages.get')).toBe(false);
    expect(marked).toEqual([]);
    expect(row(3).getAttribute('aria-selected')).toBe('true');
    expect(box(3).getAttribute('aria-label')).toBe('Deselect message');
  });

  it('keeps the open mail on screen, with its timer running once, while another row is ticked and unticked', async () => {
    const { marked, box, click, bar, row } = await screen(100);
    await click(row(1));
    await wait(20);
    expect(box(1).getAttribute('aria-label')).toBe('Select message');
    const heading = () =>
      [...document.querySelectorAll('#pane-reading *')].find(
        (e) => e.children.length === 0 && e.textContent === 'm1',
      );
    const before = heading();
    expect(before).toBeTruthy();
    await click(box(3));
    expect(bar()).toBe('1 selected');
    expect(heading()).toBe(before);
    expect(row(1).getAttribute('aria-selected')).toBe('false');
    expect(row(1).getAttribute('aria-label')).toMatch(/^Open in the reading pane, not selected\./);
    await click(box(3));
    expect(bar()).toBeNull();
    expect(row(1).getAttribute('aria-selected')).toBe('true');
    expect(heading()).toBe(before);
    await wait(150);
    expect(marked).toEqual([1]);
    expect(calls.filter((c) => c.channel === 'messages.get')).toHaveLength(1);
  });

  it('select mode: taps, arrows and Space tick without opening, a double click opens no window', async () => {
    const { list, opened, row, box, click, bar, useUi } = await screen();
    act(() => useUi.setState({ mode: 'narrow', readerOpen: false }));
    act(() => list.getState().setSelectMode(true));
    await click(row(2));
    await click(row(2), 'dblclick');
    await click(box(3), 'dblclick');
    const listbox = document.querySelector('[role=listbox]')!;
    for (const key of ['ArrowDown', ' ']) {
      await act(
        async () =>
          void listbox.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
          ),
      );
    }
    expect(sel(list)).toEqual([2, 3]);
    expect(bar()).toBe('2 selected');
    expect(useUi.getState().readerOpen).toBe(false);
    expect(opened).toEqual([]);
    expect(calls.some((c) => c.channel === 'messages.get')).toBe(false);
  });

  it('a right-click marks the row for the menu and does not open it or mark it read', async () => {
    const { list, row, click, marked } = await screen(20);
    await click(row(2), 'contextmenu');
    await wait(60);
    expect(document.querySelector('[role=menu]')).not.toBeNull();
    expect(row(2).classList.contains('ctx')).toBe(true);
    expect(sel(list)).toEqual([]);
    expect(marked).toEqual([]);
    expect(calls.some((c) => c.channel === 'messages.get')).toBe(false);
    const { useMenu } = await import('../../src/renderer/src/components/ui');
    await act(async () => useMenu.getState().close());
    expect(row(2).classList.contains('ctx')).toBe(false);
  });

  it('a right-click on another row leaves the open mail open, and its menu acts on that row', async () => {
    const { list, row, click } = await screen(-1);
    await click(row(1));
    await click(row(4), 'contextmenu');
    expect(sel(list)).toEqual([1]);
    const del = [...document.querySelectorAll('[role=menu] [role=menuitem]')].find((b) =>
      b.textContent?.startsWith('Delete'),
    )!;
    await click(del);
    await wait();
    expect(calls.find((c) => c.channel === 'messages.apply')!.req.messageIds).toEqual([4]);
    expect(sel(list)).toEqual([1]);
  });

  it('Shift+F10 on a row that is not open opens nothing', async () => {
    const { list, row, marked } = await screen(20);
    act(() => list.getState().setFocus(3));
    const listbox = document.querySelector('[role=listbox]')!;
    await act(
      async () =>
        void listbox.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }),
        ),
    );
    await wait(80);
    expect(row(3).classList.contains('ctx')).toBe(true);
    expect(sel(list)).toEqual([]);
    expect(marked).toEqual([]);
  });

  it('the context menu of a row that is not ticked acts on that row, and keeps the ticks', async () => {
    const { list, row, box, click } = await screen(-1);
    await click(row(1));
    await click(box(3));
    await click(row(5), 'contextmenu');
    expect(document.querySelector('[role=menu]')!.textContent).not.toContain('selected');
    expect(sel(list)).toEqual([3]);
    const item = [...document.querySelectorAll('[role=menu] [role=menuitem]')].find((b) =>
      b.textContent?.startsWith('Delete'),
    )!;
    await click(item);
    await wait();
    expect(calls.find((c) => c.channel === 'messages.apply')!.req.messageIds).toEqual([5]);
    expect(sel(list)).toEqual([3]);
  });

  it('the context menu of a ticked row acts on the ticked rows', async () => {
    const { list, row, box, click } = await screen(-1);
    await click(row(1));
    await click(box(3));
    await click(row(3), 'contextmenu');
    const menu = document.querySelector('[role=menu]')!;
    expect(menu.textContent).toContain('1 selected');
    expect(sel(list)).toEqual([3]);
    const del = [...menu.querySelectorAll('[role=menuitem]')].find((b) =>
      b.textContent?.startsWith('Delete'),
    )!;
    await click(del);
    await wait();
    expect(calls.find((c) => c.channel === 'messages.apply')!.req.messageIds).toEqual([3]);
    expect(sel(list)).toEqual([1]);
  });

  it('keys use the ticked row, not the open mail, and Escape unticks', async () => {
    const { list, row, box, click } = await screen(-1);
    const { useGlobalShortcuts } =
      await import('../../src/renderer/src/features/shell/useGlobalShortcuts');
    const Keys = () => {
      useGlobalShortcuts();
      return null;
    };
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    roots.push(root);
    await act(async () => root.render(createElement(Keys)));
    await click(row(1));
    await click(box(3));
    const press = (init: KeyboardEventInit) =>
      act(
        async () =>
          void document.body.dispatchEvent(
            new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
          ),
      );
    await press({ key: 'u', ctrlKey: true });
    expect(calls.find((c) => c.channel === 'messages.apply')!.req).toMatchObject({
      messageIds: [3],
      action: { type: 'markRead', read: false },
    });
    await press({ key: 'Escape' });
    expect(sel(list)).toEqual([1]);
    // A held Delete after a ticked delete stops there.
    await click(box(3));
    calls.length = 0;
    await press({ key: 'Delete' });
    await press({ key: 'Delete', repeat: true });
    expect(
      calls.filter((c) => c.channel === 'messages.apply').map((c) => c.req.messageIds),
    ).toEqual([[3]]);
  });
});

describe('command box and narrow window', () => {
  it('Delete in the command box sends the ticked row, not the open mail', async () => {
    const { list } = await setup();
    const { useApp } = await import('../../src/renderer/src/store/app');
    useApp.setState({
      accounts: [{ id: 'a1', email: 's@example.com', displayName: 'A', enabled: true }] as never,
    });
    const { buildCommands } = await import('../../src/renderer/src/features/light/commands');
    const { useUi } = await import('../../src/renderer/src/store/ui');
    useUi.setState({ view: { kind: 'folder', folderId: 1 }, page: 'mail' });
    list.getState().selectOnly(1);
    list.getState().tick(3);
    buildCommands()
      .find((c) => c.id === 'delete')!
      .run();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.find((c) => c.channel === 'messages.apply')!.req.messageIds).toEqual([3]);
    expect(sel(list)).toEqual([1]);
  });

  it('deleting a ticked row keeps the reader of the open mail', async () => {
    const { list, actions } = await setup();
    const { useUi } = await import('../../src/renderer/src/store/ui');
    useUi.setState({ mode: 'narrow', readerOpen: true });
    list.getState().selectOnly(1);
    list.getState().tick(3);
    await actions.applyToMessages(sel(list), { type: 'delete' });
    expect(useUi.getState().readerOpen).toBe(true);
    expect(sel(list)).toEqual([1]);
  });
});

describe('copying', () => {
  it('falls back to the copy command when the clipboard is refused', async () => {
    const { copyText } = await import('../../src/renderer/src/lib/clipboard');
    let seen = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error('Write permission denied.')) },
    });
    document.execCommand = (() => {
      seen = document.querySelector('textarea')!.value;
      return true;
    }) as typeof document.execCommand;
    await expect(copyText('me@example.com')).resolves.toBe(true);
    expect(seen).toBe('me@example.com');
    expect(document.querySelector('textarea')).toBeNull();
    document.execCommand = (() => false) as typeof document.execCommand;
    await expect(copyText('x')).resolves.toBe(false);
  });
});
