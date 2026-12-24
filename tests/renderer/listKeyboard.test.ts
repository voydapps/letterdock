// @vitest-environment jsdom
// The message list with the keyboard only (0.9 I3, I4) and the tip in the empty pane (I1).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageHeader } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Req = Record<string, unknown>;
let roots: Root[] = [];
const marked: number[] = [];
/** The `read` of every markRead call. */
const applied: boolean[] = [];
const windows: number[] = [];
const gets: Req[] = [];

const header = (id: number): MessageHeader => ({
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
});

async function screen(afterRemove: 'stay' | 'next') {
  vi.resetModules();
  marked.length = 0;
  applied.length = 0;
  windows.length = 0;
  gets.length = 0;
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string, req: Req) => {
      if (channel === 'messages.get') {
        const id = req.messageId as number;
        gets.push(req);
        return Promise.resolve({
          id,
          header: header(id),
          bcc: [],
          replyTo: [],
          html: null,
          text: `Body ${id}`,
          attachments: [],
          hasRemoteImages: false,
        });
      }
      if (channel === 'messages.apply') {
        if ((req.action as { type: string }).type === 'markRead') applied.push((req.action as { read: boolean }).read);
        if ((req.action as { type: string }).type === 'markRead')
          marked.push(...(req.messageIds as number[]));
        return Promise.resolve({ succeeded: req.messageIds, failed: [], undoToken: 't' });
      }
      if (channel === 'message.openWindow') windows.push(req.messageId as number);
      return Promise.resolve([]);
    },
    on: () => () => undefined,
  };
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
  const { useList: list, openIdOf } = await import('../../src/renderer/src/store/list');
  const { useApp } = await import('../../src/renderer/src/store/app');
  const { useUi } = await import('../../src/renderer/src/store/ui');
  const { DEFAULT_SETTINGS } = await import('../../src/main/settings');
  const { MessageList } = await import('../../src/renderer/src/features/list/MessageList');
  const { ReadingPane } = await import('../../src/renderer/src/features/reading/ReadingPane');
  const { useGlobalShortcuts } =
    await import('../../src/renderer/src/features/shell/useGlobalShortcuts');
  useApp.setState({ settings: { ...DEFAULT_SETTINGS, markReadDelayMs: 40, afterRemove } });
  useUi.setState({ view: { kind: 'folder', folderId: 1 }, page: 'mail', mode: 'wide' });
  list.setState({
    load: async () => undefined,
    loadMore: async () => undefined,
    items: [1, 2, 3, 4, 5, 6, 7].map(header),
  });
  const Keys = () => {
    useGlobalShortcuts();
    return null;
  };
  for (const C of [MessageList, ReadingPane, Keys]) {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(C)));
  }
  const wait = (ms = 30) => act(async () => new Promise((r) => setTimeout(r, ms)));
  await wait();
  const listbox = () => document.querySelector<HTMLElement>('[role=listbox]')!;
  const press = async (key: string, el: Element = listbox()) => {
    await act(
      async () =>
        void el.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        ),
    );
    await wait(10);
  };
  const open = async (id: number) => {
    await act(async () => list.getState().selectOnly(id));
    await wait(5);
  };
  const del = () => document.querySelector<HTMLButtonElement>('.rtool [aria-label=Delete]')!;
  const click = async (el: Element) => {
    await act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await wait(10);
  };
  return { applied, useApp, list, openIdOf: () => openIdOf(list.getState()), press, open, wait, del, click };
}

afterEach(async () => {
  await act(async () => roots.forEach((r) => r.unmount()));
  roots = [];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const menus = () => document.querySelectorAll('[role=menu]').length;

describe('list from the keyboard', () => {
  it('opens one row menu with the Menu key or Shift+F10, for the focused row', async () => {
    const s = await screen('stay');
    const { MenuHost, useMenu } = await import('../../src/renderer/src/components/ui');
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(MenuHost)));
    await s.open(3);
    await s.press('ContextMenu');
    await s.wait(40);
    expect(menus()).toBe(1);
    await act(async () => useMenu.getState().close());
    const list = document.querySelector('[role=listbox]')!;
    const e = new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => void list.dispatchEvent(e));
    await s.wait(40);
    expect(e.defaultPrevented).toBe(true); // the browser's own contextmenu event never follows
    expect(menus()).toBe(1);
  });

  it('keeps date headings out of the Tab order', async () => {
    await screen('stay');
    const heads = [...document.querySelectorAll<HTMLElement>('button.ghead')];
    expect(heads.length).toBeGreaterThan(0);
    expect(heads.every((h) => h.tabIndex === -1)).toBe(true);
  });
});

describe('search results from the keyboard', () => {
  it('keeps date headings out of the Tab order and folds them from its own menu', async () => {
    const s = await screen('stay');
    const { MenuHost } = await import('../../src/renderer/src/components/ui');
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(MenuHost)));
    await act(async () => s.list.setState({ search: { query: 'x', accountId: null, parsedFilters: [], totalApprox: 7, coverage: { messagesIndexed: 7, bodiesIndexed: 7 }, serverAdded: null }, searchSort: 'date' }));
    await s.wait();
    const heads = [...document.querySelectorAll<HTMLElement>('button.ghead')];
    expect(heads.length).toBeGreaterThan(0);
    expect(heads.every((h) => h.tabIndex === -1)).toBe(true);
    await s.click(document.querySelector('.lhead [aria-label="More list actions"]')!);
    const items = [...document.querySelectorAll('[role=menu] .mi')].map((e) => e.textContent);
    expect(items).toEqual(['Collapse all dates', 'Clear search']);
  });
});

describe('tip in the empty reading pane', () => {
  it('shows the next one at each start, with the keys of the chosen style', async () => {
    localStorage.clear();
    const seen: string[] = [];
    for (let i = 0; i < 7; i++) {
      vi.resetModules();
      const { tipOfThisStart, tips } = await import('../../src/renderer/src/features/reading/tips');
      seen.push(tips('outlook')[tipOfThisStart()]!);
      expect(tipOfThisStart()).toBe(tipOfThisStart());
    }
    expect(new Set(seen.slice(0, 6)).size).toBe(6);
    expect(seen[6]).toBe(seen[0]);
    const { tips } = await import('../../src/renderer/src/features/reading/tips');
    expect(tips('gmail')[0]).toBe('Press C to write a new message.');
  });
});

describe('Sent and Drafts never look unread', () => {
  const folder = (role: string) =>
    ({ id: 1, accountId: 'a1', path: role, name: role, delimiter: '/', role, selectable: true, unreadCount: 3, totalCount: 7 }) as never;

  async function folderScreen(role: string) {
    const s = await screen('stay');
    const { MenuHost, useMenu } = await import('../../src/renderer/src/components/ui');
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(createElement(MenuHost)));
    await act(async () => s.useApp.setState({ folders: [folder(role)] }));
    await s.open(3);
    const row = document.querySelector<HTMLElement>('#msg-3')!;
    await s.press('ContextMenu');
    await s.wait(40);
    const menu = [...document.querySelectorAll('[role=menu] .mi')].map((e) => e.textContent ?? '');
    await act(async () => useMenu.getState().close());
    const menuOfList = () => {
      act(() => void document.querySelector('.lhead [aria-label="More list actions"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      const items = [...document.querySelectorAll('[role=menu] .mi')].map((e) => e.textContent ?? '');
      act(() => useMenu.getState().close());
      return items;
    };
    return { ...s, row, menu, menuOfList };
  }

  it.each(['sent', 'drafts'])('%s: no bold, dot, word, "Mark as" action or unread count', async (role) => {
    const s = await folderScreen(role);
    expect(s.row.classList.contains('unread')).toBe(false);
    expect(document.querySelector('.row .ud')).toBeNull();
    expect(s.row.getAttribute('aria-label')).not.toContain('Unread');
    expect(s.row.querySelector('[aria-label^="Mark as"]')).toBeNull();
    expect(s.menu.some((m) => m.startsWith('Mark as'))).toBe(false);
    expect(document.querySelector('.rtool [aria-label^="Mark as"]')).toBeNull();
    const { unreadOfFolder, canMarkRead } = await import('../../src/renderer/src/store/app');
    expect(unreadOfFolder(null, folder(role))).toBe(0);
    expect(canMarkRead(s.list.getState().items, [3])).toBe(false);
    expect(s.menuOfList()).not.toContain('Mark all as read');
    expect(document.querySelector<HTMLButtonElement>('.lhead [title="Filter messages"]')!.disabled).toBe(true);
    // A conversation row: no bold name, no dot, no "unread" for a screen reader.
    const conv = { count: 2, unreadCount: 2, participants: [{ name: 'Ada', address: 'a@x', isMe: false, hasUnread: true }], latest: { fromMe: true } };
    await act(async () => s.list.setState({ items: s.list.getState().items.map((m) => (m.id === 4 ? ({ ...m, conv } as never) : m)) }));
    const c = document.querySelector('#msg-4')!;
    expect(c.getAttribute('aria-label')).not.toMatch(/unread/i);
    expect(c.querySelector('.cparts .u, .ud')).toBeNull();
    // Ctrl+U has nothing to mark there.
    const before = s.applied.length;
    await act(async () => void document.querySelector('[role=listbox]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', ctrlKey: true, bubbles: true, cancelable: true })));
    expect(s.applied.slice(before)).not.toContain(false);
    // Display only: opening it marks it as read, as before.
    await s.wait(80);
    if (role === 'sent') expect(marked).toContain(3);
  });

  it.each(['inbox', 'all'])('%s stays as it was', async (role) => {
    const s = await folderScreen(role);
    expect(document.querySelector('.row.unread .ud')).not.toBeNull();
    // (The same selector as for Sent, so an empty toolbar cannot pass there.)
    expect(document.querySelector('.rtool [aria-label^="Mark as"]')).not.toBeNull();
    expect(document.querySelector<HTMLButtonElement>('.lhead [title="Filter messages"]')!.disabled).toBe(false);
    expect(s.menuOfList()).toContain('Mark all as read');
    // Ctrl+U does work outside Sent and Drafts.
    await s.wait(80);
    await act(async () => void document.querySelector('[role=listbox]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', ctrlKey: true, bubbles: true, cancelable: true })));
    await s.wait();
    expect(s.applied).toContain(false);
    expect(s.menu.some((m) => m.startsWith('Mark as'))).toBe(true);
  });
});
