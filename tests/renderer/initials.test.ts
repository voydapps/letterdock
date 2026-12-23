// @vitest-environment jsdom
// Sender initials (DESIGN-SPEC 0.9 A): the letter rules and whose letters a row shows.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { ConversationRow, Folder } from '../../src/shared/ipc';
import { initials } from '../../src/renderer/src/lib/format';
import { conversationItem, type ListItem } from '../../src/renderer/src/store/list';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('letter rules', () => {
  const cases: [string, string][] = [
    ['Fixture Sender', 'FS'],
    ['Sofia', 'S'],
    ['news@brightloop.example', 'N'],
    ['first.last@x.example', 'FL'],
    ["O'Brien, Tom", 'OT'],
    ['[GitHub] Bot', 'GB'],
    ['"Anna Maria" Rossi', 'AR'],
    ['Anna 🎉', 'A'],
    ['🎉 Party 🎈 Team', 'PT'],
    ['élise durand', 'ÉD'],
    ['Élise Durand', 'ÉD'],
    ['王小明', '王'],
    ['山田 太郎', '山'],
    ['김 민준', '김'],
    ['𝒜lice 𝒷ob', '𝒜𝒷'.toUpperCase()],
    ['ßen', 'SS'],
    ['7 Eleven', '7E'],
    ['', ''],
    ['   ', ''],
    ['🎉', ''],
    ['<...>', ''],
    ['@x.example', ''],
  ];
  for (const [name, out] of cases) {
    it(`${JSON.stringify(name)} -> ${JSON.stringify(out)}`, () => {
      expect(initials(name)).toBe(out);
      expect(initials(name)).toBe(out); // from the cache
    });
  }
});

const folder = (role: string): Folder => ({ id: 5, accountId: 'a1', role, name: role }) as unknown as Folder;
const base = {
  id: 1,
  accountId: 'a1',
  folderId: 5,
  subject: 'Hello',
  from: { name: 'Anna Rossi', address: 'a@x.example' },
  to: [{ address: 'dm' }, { name: 'Bob Stone', address: 'bob@x.example' }],
  cc: [],
  date: Date.parse('2026-10-05T10:42:00Z'),
  snippet: 'snip',
  seen: true,
  flagged: false,
  answered: false,
  draft: false,
  hasAttachments: false,
} as unknown as ListItem;

async function circle(msg: ListItem, role = 'inbox'): Promise<Element> {
  (window as unknown as { api: unknown }).api = { invoke: () => Promise.resolve({}), on: () => () => undefined };
  const { MessageRow } = await import('../../src/renderer/src/features/list/MessageList');
  const host = document.createElement('div');
  const noop = (): void => undefined;
  await act(async () => {
    createRoot(host).render(
      createElement(MessageRow, {
        msg,
        posinset: 1,
        setsize: 1,
        account: undefined,
        color: '#08f',
        folder: folder(role),
        selected: false,
        focused: false,
        showBadge: false,
        density: 'comfortable',
        terms: [],
        snoozedView: false,
        onClick: noop,
        onMenu: noop,
        onOpen: noop,
      } as never),
    );
  });
  const found = host.querySelectorAll('.slot .ini');
  expect(found).toHaveLength(1);
  expect(found[0]!.getAttribute('aria-hidden')).toBe('true');
  return found[0]!;
}

const conv = (participants: [string, boolean][], latestFromMe: boolean): ListItem =>
  conversationItem(
    {
      threadId: 't',
      accountId: 'a1',
      count: 3,
      unreadCount: 0,
      hasFlag: false,
      hasAttachment: false,
      participants: participants.map(([name, isMe]) => ({ name, address: `${name[0]}@x.example`, isMe, hasUnread: false })),
      latest: {
        id: 9,
        subject: 's',
        title: 's',
        snippet: '',
        date: 1,
        fromMe: latestFromMe,
        from: null,
        to: [{ name: 'Zoe Young', address: 'zoe@x.example' }],
      },
      folderMessageIds: [9],
      messageIds: [9],
    } as ConversationRow,
    5,
  );

describe('whose circle a row shows', () => {
  it('the sender', async () => {
    expect((await circle(base)).textContent).toBe('AR');
  });
  it('the first real recipient in Sent, Drafts and for a draft', async () => {
    expect((await circle(base, 'sent')).textContent).toBe('BS');
    expect((await circle(base, 'drafts')).textContent).toBe('BS');
    expect((await circle({ ...base, draft: true })).textContent).toBe('BS');
  });
  it('the person icon without a sender or a real recipient', async () => {
    for (const el of [await circle({ ...base, from: null }), await circle({ ...base, to: [{ address: 'dm' }] }, 'sent')]) {
      expect(el.textContent).toBe('');
      expect(el.querySelector('svg')).not.toBeNull();
    }
  });
  it('a conversation: the newest sender who is not you', async () => {
    // Participants come newest first.
    expect((await circle(conv([['Me Myself', true], ['Carl Day', false], ['Dora Eve', false]], true))).textContent).toBe('CD');
  });
  it('a conversation with only you: the first recipient, in Sent too', async () => {
    expect((await circle(conv([['Me Myself', true]], true))).textContent).toBe('ZY');
    expect((await circle(conv([['Me Myself', true]], true), 'sent')).textContent).toBe('ZY');
  });
});
