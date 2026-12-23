// @vitest-environment jsdom
// Reading toolbar, "After deleting or archiving" and no timer for a mail opened by itself (0.8 C7).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageHeader } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Req = Record<string, unknown>;
let roots: Root[] = [];
const marked: number[] = [];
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
  return { list, openIdOf: () => openIdOf(list.getState()), press, open, wait, del, click };
}

afterEach(async () => {
  await act(async () => roots.forEach((r) => r.unmount()));
  roots = [];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('reading toolbar', () => {
  it('starts with a Delete that shows its word, then Archive, then the replies', async () => {
    const s = await screen('stay');
    await s.open(2);
    const names = [...document.querySelectorAll('.rtool button')].map(
      (b) => b.getAttribute('aria-label') ?? b.textContent,
    );
    expect(names.slice(0, 5)).toEqual(['Delete', 'Archive', 'Reply', 'Reply all', 'Forward']);
    expect(s.del().textContent).toBe('Delete');
    expect(s.del().querySelector('.lbl.keep')).not.toBeNull();
    // Left and Right move inside the toolbar.
    s.del().focus();
    await s.press('ArrowRight', s.del());
    expect(document.activeElement!.getAttribute('aria-label')).toBe('Archive');
  });
});

describe('after deleting: stay on the list (default)', () => {
  it('opens nothing, marks nothing read, and Delete again clears the next rows', async () => {
    const s = await screen('stay');
    await s.open(2);
    await s.click(s.del());
    expect(s.openIdOf()).toBeNull();
    expect(s.list.getState().focusId).toBe(3);
    expect(document.body.textContent).toContain('Select a message to read it');
    await s.press('Delete');
    await s.press('Delete');
    expect(s.list.getState().items.map((m) => m.id)).toEqual([1, 5, 6, 7]);
    await s.wait(80);
    expect(marked).toEqual([]);
  });

  it('Enter opens the focused row in the pane, a second Enter in its own window', async () => {
    const s = await screen('stay');
    await s.open(2);
    await s.click(s.del());
    await s.press('Enter');
    expect(s.openIdOf()).toBe(3);
    expect(windows).toEqual([]);
    await s.press('Enter');
    expect(windows).toEqual([3]);
  });
});

describe('after deleting: open the next message', () => {
  it('five deletes in a row from the toolbar leave every mail unread', async () => {
    const s = await screen('next');
    await s.open(1);
    for (let i = 0; i < 5; i++) await s.click(s.del());
    expect(s.openIdOf()).toBe(6);
    await s.wait(80);
    // Only the first mail was opened by the user, and it was deleted before the timer ran.
    expect(marked).toEqual([]);
  });

  it('starts the timer once the user clicks in the reader or presses a key there', async () => {
    const s = await screen('next');
    await s.open(1);
    await s.click(s.del());
    await s.wait(80);
    expect(marked).toEqual([]);
    const body = document.querySelector('#pane-reading .rbody')!;
    await act(
      async () => void body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })),
    );
    await s.wait(90);
    expect(marked).toEqual([2]);
    // The engine was told it opened by itself, and was asked again once the user touched it.
    expect(gets).toEqual([{ messageId: 1 }, { messageId: 2, auto: true }, { messageId: 2 }]);
  });

  it('opening by the arrows marks as before', async () => {
    const s = await screen('next');
    await s.open(1);
    await s.click(s.del());
    await s.press('ArrowDown');
    await s.wait(90);
    expect(marked).toEqual([3]);
  });
});
