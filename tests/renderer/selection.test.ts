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

  it('unticking the open row itself leaves nothing selected', async () => {
    const { list } = await setup();
    list.getState().selectOnly(2);
    list.getState().tick(2);
    expect(sel(list)).toEqual([]);
  });

  it('Ctrl+click and Shift+click keep their normal meaning', async () => {
    const { list } = await setup();
    list.getState().selectOnly(1);
    list.getState().toggle(3);
    expect(sel(list)).toEqual([1, 3]);
    list.getState().selectOnly(2);
    list.getState().rangeTo(4);
    expect(sel(list)).toEqual([2, 3, 4]);
    list.getState().selectOnly(2);
    list.getState().toggle(4);
    list.getState().toggle(2);
    list.getState().tick(5);
    expect(sel(list)).toEqual([4, 5]);
  });

  it('works on conversations', async () => {
    const { list, actions } = await setup(true);
    list.getState().selectOnly(1);
    list.getState().tick(3);
    await actions.applyToMessages(sel(list), { type: 'delete' });
    expect(calls.find((c) => c.channel === 'conversations.act')!.req.threadIds).toEqual(['t3']);
  });

  it('a row kept only because it was open leaves with the tick and is not deleted', async () => {
    const { list, actions } = await setup();
    list.setState({ unreadOnly: true, stickyIds: [2] });
    list.getState().selectOnly(2);
    list.getState().tick(4);
    expect(list.getState().items.map((m) => m.id)).toEqual([1, 3, 4, 5]);
    expect(sel(list)).toEqual([4]);
    await actions.applyToMessages(sel(list), { type: 'delete' });
    expect(calls.find((c) => c.channel === 'messages.apply')!.req.messageIds).toEqual([4]);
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
