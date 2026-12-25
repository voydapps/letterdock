// @vitest-environment jsdom
// Files that a forward or a reopened draft could not take along: said in the compose window from the start, once.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import { stillMissing, withHave } from '../../src/shared/missingFiles';
import type { ComposeDraft, DraftAttachment, MissingAttachment } from '../../src/shared/ipc';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const gone = (filename: string | null, reason: MissingAttachment['reason'] = 'gone'): MissingAttachment => ({ filename, reason });
const file = (filename: string, size = 10): DraftAttachment => ({ tokenId: `file:${filename}:${Math.random()}`, filename, size, contentType: 'application/pdf' });
const HELP = ' Add what you need, or send again to leave it out.';
const LOST = 'Not attached: "lost.pdf" (no longer available).';

let root: Root;
let host: HTMLElement;
let sends: number;
/** What Send answers, one after the other: an error text, or null for "sent". */
let answers: (string | null)[];
let picked: DraftAttachment[];
const close = vi.fn();

async function open(missingAttachments: MissingAttachment[] | undefined, over: Partial<ComposeDraft> = {}, statuses: unknown[] = []) {
  vi.resetModules();
  sends = 0;
  answers = [];
  picked = [];
  close.mockClear();
  const draft = { draftId: 'd1', accountId: 'a1', to: [{ address: 'you@example.com' }], cc: [], bcc: [], subject: 'Fwd: Files', html: '<div>body</div>', attachments: [], mode: 'forward', inReplyToMessageId: null, ...(missingAttachments ? { missingAttachments } : {}), ...over };
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string) => {
      if (channel === 'accounts.list') return Promise.resolve([{ id: 'a1', email: 'me@example.com', displayName: 'Me', enabled: true, badge: 'M' }]);
      if (channel === 'accounts.statuses') return Promise.resolve(statuses);
      if (channel === 'settings.get') return Promise.resolve(DEFAULT_SETTINGS);
      if (channel === 'compose.prepare') return Promise.resolve(draft);
      if (channel === 'scheduled.count') return Promise.resolve({ total: 0 });
      if (channel === 'compose.pickFiles') return Promise.resolve({ attachments: picked });
      if (channel === 'compose.send') {
        sends++;
        const message = answers.shift() ?? null;
        return message === null ? Promise.resolve({}) : Promise.reject({ code: 'INVALID_INPUT', message, retryable: false });
      }
      return Promise.resolve({ savedAt: 1 });
    },
    on: () => () => undefined,
  };
  window.matchMedia = (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  document.execCommand = (() => true) as typeof document.execCommand;
  document.queryCommandState = (() => false) as typeof document.queryCommandState;
  window.close = close as unknown as () => void;
  const { ComposeApp } = await import('../../src/renderer/src/features/compose/ComposeApp');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(createElement(ComposeApp, { request: { mode: 'forward', sourceMessageId: 1 } })));
  await wait();
}
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const wait = () => act(async () => new Promise((r) => setTimeout(r, 20)));
const banners = () => [...host.querySelectorAll<HTMLElement>('.cbanner')].map((b) => b.textContent);
const press = async (key: string) => {
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, shiftKey: key === 'h', cancelable: true })));
  await wait();
};
const send = () => press('Enter');
const add = async (...names: string[]) => {
  picked = names.map((n) => file(n));
  await press('h');
};
const dismiss = () => act(() => host.querySelector<HTMLElement>('.cbanner [aria-label="Dismiss"]')!.click());

describe('the note about missing files', () => {
  it('is there when the window opens, in one alert; nothing is there when nothing is missing', async () => {
    await open([gone('lost.pdf')]);
    expect(banners()).toEqual([LOST]);
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
    act(() => root.unmount());
    host.remove();
    await open(undefined);
    expect(banners()).toEqual([]);
  });

  it('the refused Send adds what to do to the same note, and the next one sends', async () => {
    await open([gone('lost.pdf')]);
    const note = host.querySelector('.cbanner');
    answers = [LOST + HELP, LOST + HELP, null];
    await send();
    expect(banners()).toEqual([LOST + HELP]);
    expect(host.querySelector('.cbanner')).toBe(note); // (the same element: it does not go away and come back)
    await send(); // a double click
    expect(banners()).toEqual([LOST + HELP]);
    await send();
    expect(sends).toBe(3);
    expect(close).toHaveBeenCalledTimes(1);
    expect(banners()).toEqual([]);
  });

  it('goes when the user adds the file; another file does not count, and with two only the added one goes', async () => {
    await open([gone('a.pdf'), gone('b.pdf', 'offline')]);
    await add('other.pdf');
    expect(banners()).toEqual(['Not attached: "a.pdf" (no longer available), "b.pdf" (could not be downloaded).']);
    await add('a.pdf');
    expect(banners()).toEqual(['Not attached: "b.pdf" (could not be downloaded).']);
    await add('b.pdf');
    expect(banners()).toEqual([]);
    act(() => host.querySelector<HTMLElement>('[aria-label="Remove b.pdf"]')!.click());
    expect(banners()).toEqual(['Not attached: "b.pdf" (could not be downloaded).']);
  });

  it('after the refused Send too', async () => {
    await open([gone('lost.pdf')]);
    answers = [LOST + HELP];
    await send();
    await add('lost.pdf');
    expect(banners()).toEqual([]);
  });

  it('closed by hand it stays away, until Send is refused for it', async () => {
    await open([gone('lost.pdf')]);
    dismiss();
    await add('other.pdf');
    expect(banners()).toEqual([]);
    answers = [LOST + HELP];
    await send();
    expect(banners()).toEqual([LOST + HELP]);
    dismiss();
    expect(banners()).toEqual([]);
  });

  it('a file was lost since the window opened: only the words of Send, which knows of both', async () => {
    const both = 'Not attached: "lost.pdf" (no longer available), a file (no longer available).' + HELP;
    for (const start of [[gone('lost.pdf')], undefined]) {
      await open(start);
      answers = [both, null];
      await send();
      expect(banners()).toEqual([both]);
      await send();
      expect(close).toHaveBeenCalledTimes(1);
      if (start) {
        act(() => root.unmount());
        host.remove();
      }
    }
  });

  it('another reason why Send failed stands beside it, and goes with the next Send', async () => {
    await open([gone('lost.pdf')]);
    answers = ['The mail server is busy.', LOST + HELP];
    await send();
    expect(banners()).toEqual(['The mail server is busy.', LOST]);
    await send();
    expect(banners()).toEqual([LOST + HELP]);
  });

  it('stands beside the warnings that can be there from the start', async () => {
    await open([gone('lost.pdf')], { attachments: [file('large.zip', 22 * 1024 * 1024)] }, [{ accountId: 'a1', state: 'auth_failed', lastSyncAt: null, error: null, nextRetryAt: null, pendingCount: 0 }]);
    const all = banners();
    expect(all[0]).toBe(LOST);
    expect(all.filter((t) => t!.includes('lost.pdf'))).toHaveLength(1);
    expect(all.some((t) => t!.startsWith('Attachments are 22'))).toBe(true);
    expect(all.some((t) => t!.startsWith('Me needs you to sign in again'))).toBe(true);
    expect(all).toHaveLength(3);
  });

  it('"Forgot the attachment?" is not asked as well', async () => {
    await open([gone('lost.pdf')], { html: '<div>The file is attached.</div>' });
    answers = [LOST + HELP];
    await send();
    expect(document.querySelector('.modal')).toBeNull();
    expect(sends).toBe(1);
    act(() => root.unmount());
    host.remove();
    await open(undefined, { html: '<div>The file is attached.</div>' }); // control: here it is asked
    await send();
    expect(document.querySelector('.modal')).not.toBeNull();
    expect(sends).toBe(0);
  });

  it('ten files, and very long names: five are named, and every name keeps its ending', async () => {
    await open(Array.from({ length: 10 }, (_, i) => gone(`${i}${'x'.repeat(200)}-end${i}.pdf`)));
    const text = banners()[0]!;
    expect(text.match(/-end\d\.pdf"/g)).toHaveLength(5);
    expect(text).toContain('and 5 more.');
    expect(text.length).toBeLessThan(600);
  });
});

it('a file with the same name that was there from the start does not count as added', () => {
  const files = withHave([gone('one.pdf'), gone('one.pdf'), gone(null)], [{ filename: 'one.pdf' }]);
  const with_ = (n: number) => stillMissing(files, Array.from({ length: n }, () => ({ filename: 'one.pdf' }))).length;
  expect([with_(0), with_(1), with_(2), with_(3)]).toEqual([3, 3, 2, 1]);
});
