// @vitest-environment jsdom
// A file that is still being read (OneDrive, a network drive) is never left out without a word: Send waits for it,
// and so do closing and saving.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/main/settings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const account = { id: 'a1', email: 'me@example.com', displayName: 'Me', enabled: true, badge: 'M' };
const mail = { draftId: 'd1', accountId: 'a1', to: [{ address: 'you@example.com' }], cc: [], bcc: [], subject: 'Hello', html: '<div>body</div>', attachments: [] };
interface Req { attachmentTokens: string[]; subject: string; to: { address: string }[] }

let calls: { channel: string; req: unknown }[];
let answer: Record<string, (req: never) => unknown>;
let size: number;
let close: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLElement;

async function open(over: Record<string, unknown> = {}, request: Record<string, unknown> = { mode: 'new', draftId: 'd1' }) {
  vi.resetModules();
  calls = [];
  size = 1000;
  let token = 0;
  answer = {
    'compose.saveDraft': () => ({ savedAt: 1 }),
    'accounts.list': () => [account],
    'accounts.statuses': () => [],
    'settings.get': () => DEFAULT_SETTINGS,
    'compose.prepare': () => ({ ...mail, ...over }),
    'scheduled.count': () => ({ total: 0 }),
    'compose.attachData': (r: { filename: string }) => ({ tokenId: `t${++token}`, filename: r.filename, size, contentType: 'application/pdf' }),
  };
  (window as unknown as { api: unknown }).api = {
    invoke: async (channel: string, req: never) => {
      calls.push({ channel, req });
      return answer[channel]?.(req);
    },
    on: () => () => undefined,
  };
  window.matchMedia = (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  document.execCommand = (() => true) as typeof document.execCommand;
  document.queryCommandState = (() => false) as typeof document.queryCommandState;
  close = vi.fn();
  window.close = close as unknown as () => void;
  const { ComposeApp } = await import('../../src/renderer/src/features/compose/ComposeApp');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(createElement(ComposeApp, { request: request as never })));
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  vi.useFakeTimers();
}

const unmount = () => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
};
beforeEach(() => open());
afterEach(unmount);

/** Time passes, in steps: inside one `act` the window is not drawn again. */
const tick = async (ms = 0) => {
  for (let left = ms; ; left -= 500) {
    await act(async () => void (await vi.advanceTimersByTimeAsync(Math.min(left, 500))));
    if (left <= 500) return;
  }
};
/** Another draft than the usual one. */
const reopen = async (over: Record<string, unknown>, request?: Record<string, unknown>) => {
  unmount();
  await open(over, request);
};

/** Drops files that take `ms` to read (`null`: they cannot be read), on the window or on the text. */
async function drop(files: [name: string, ms: number, bad?: 'bad'][], on = '.cmp') {
  const list = files.map(([name, ms, bad]) => {
    const f = new File(['x'], name, { type: 'application/pdf' });
    (f as unknown as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer = () =>
      new Promise((ok, no) => setTimeout(() => (bad ? no(new Error('The file could not be read.')) : ok(new ArrayBuffer(1))), ms));
    return f;
  });
  const e = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
  e.dataTransfer = { files: list, types: ['Files'], items: [] };
  await act(async () => void host.querySelector(on)!.dispatchEvent(e));
  await tick(10);
}
const key = (k: string, more: KeyboardEventInit = { ctrlKey: true }) =>
  act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: k, cancelable: true, bubbles: true, ...more })));
const send = () => key('Enter');
const escape = () => key('Escape', {});
const unload = async () => {
  const e = new Event('beforeunload', { cancelable: true });
  await act(async () => void window.dispatchEvent(e));
  return e.defaultPrevented;
};
const of = (channel: string) => calls.filter((c) => c.channel === channel).map((c) => c.req as Req);
const sent = () => of('compose.send').map((r) => r.attachmentTokens);
const saved = () => of('compose.saveDraft').map((r) => r.attachmentTokens);
const sendButton = () => host.querySelector<HTMLButtonElement>('.splitsend .main')!;
const chips = () => [...host.querySelectorAll('.catt .n')].map((n) => n.textContent);
const status = () => host.querySelector('.cstatus')!.textContent;
const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? null;
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label || b.getAttribute('aria-label') === label)!;
const press = (label: string) => act(async () => button(label).click());
const type = (selector: string, text: string) =>
  act(async () => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const write = (html: string) =>
  act(async () => {
    const box = host.querySelector<HTMLElement>('[contenteditable]')!;
    box.innerHTML = html;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('Send while a file is still being read', () => {
  it('waits, says so on the button, and then sends once, with the file', async () => {
    await drop([['offer.pdf', 8000]]);
    await send();
    await tick(5000);
    expect(sent()).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    expect(sendButton().textContent).toBe('Adding file...');
    expect(sendButton().disabled).toBe(false);
    expect(button('More send options').disabled).toBe(true);
    expect(status()).toBe('Adding file...');
    await tick(4000);
    expect(sent()).toEqual([['t1']]);
    expect(close).toHaveBeenCalledTimes(1);
    await tick(20_000);
    expect(sent()).toHaveLength(1);
    expect(of('compose.saveDraft')).toEqual([]);
  });

  it('waits for every file of one drop', async () => {
    await drop([['a.pdf', 2000], ['b.pdf', 2000], ['c.pdf', 2000]]);
    expect(chips()).toEqual(['Adding file...', 'Adding file...', 'Adding file...']);
    await send();
    await tick(4500);
    expect(chips()).toEqual(['a.pdf', 'b.pdf', 'Adding file...']);
    expect(sent()).toEqual([]);
    await tick(2000);
    expect(sent()).toEqual([['t1', 't2', 't3']]);
  });

  it('Send later waits too, and keeps the chosen time', async () => {
    await drop([['offer.pdf', 8000]]);
    await press('More send options');
    const item = document.querySelector<HTMLElement>('[role="menuitem"]')!;
    await act(async () => item.click());
    await tick(5000);
    expect(of('scheduled.create')).toEqual([]);
    expect(sendButton().textContent).toBe('Adding file...');
    await tick(4000);
    const [plan] = calls.filter((c) => c.channel === 'scheduled.create').map((c) => c.req as { sendAt: number; draft: Req });
    expect(plan!.draft.attachmentTokens).toEqual(['t1']);
    expect(plan!.sendAt).toBeGreaterThan(Date.now());
    expect(sent()).toEqual([]);
    expect(of('scheduled.create')).toHaveLength(1);
  });

  it('the question about the subject comes first and is not asked again', async () => {
    await reopen({ subject: '' });
    await drop([['offer.pdf', 8000]]);
    await send();
    expect(dialog()).toContain('Send without a subject?');
    await press('Send anyway');
    expect(sendButton().textContent).toBe('Adding file...');
    await tick(9000);
    expect(dialog()).toBeNull();
    expect(sent()).toEqual([['t1']]);
  });

  it('files that are too large together are refused when the last one is there', async () => {
    await drop([['a.pdf', 1000], ['b.pdf', 1000]]);
    size = 14 * 1024 * 1024;
    await send();
    await tick(3000);
    expect(host.querySelector('.cbanner')!.textContent).toContain('Remove some files.');
    expect(sent()).toEqual([]);
    expect(sendButton().textContent).toBe('Send');
  });

  it('no second mail: Ctrl+Enter held down, and again at the moment the file is there', async () => {
    let done!: () => void;
    await drop([['offer.pdf', 8000]]);
    answer['compose.send'] = () => new Promise<void>((r) => (done = r));
    await send();
    await key('Enter', { ctrlKey: true, repeat: true });
    await tick(9000);
    await send();
    await send();
    expect(sent()).toEqual([['t1']]);
    await act(async () => done());
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a double click on Send is one Send, not Send and Stop', async () => {
    await drop([['offer.pdf', 8000]]);
    for (const detail of [1, 2]) await act(async () => void sendButton().dispatchEvent(new MouseEvent('click', { bubbles: true, detail })));
    expect(sendButton().textContent).toBe('Adding file...');
    await tick(9000);
    expect(sent()).toEqual([['t1']]);
  });

  describe('is stopped, and nothing is sent, by', () => {
    const typeText = () => write('<div>body, and more</div>');
    const cases: [string, () => Promise<unknown>, string[]][] = [
      ['a click on Send', () => act(async () => sendButton().click()), ['offer.pdf']],
      ['Ctrl+Enter', () => send(), ['offer.pdf']],
      ['new text', typeText, ['offer.pdf']],
      ['another subject', () => type('#subject', 'Other'), ['offer.pdf']],
      ['a removed recipient', () => press('Remove you@example.com'), ['offer.pdf']],
      ['a letter in To', () => type('.crow input', 'x'), ['offer.pdf']],
      ['removing the file', () => press('Remove the file that is being added'), []],
      ['removing another file', () => press('Remove first.pdf'), ['offer.pdf']],
      ['one more file', () => drop([['b.pdf', 100]]), ['b.pdf', 'offer.pdf']],
      ['Discard (the question is open)', () => press('Discard'), ['offer.pdf']],
      ['Insert link (its window is open)', () => key('k'), ['offer.pdf']],
    ];
    it.each(cases)('%s', async (name, stop, left) => {
      if (name === 'removing another file') {
        await drop([['first.pdf', 1]]);
        await tick(100);
      }
      await drop([['offer.pdf', 8000]]);
      await send();
      await tick(1000);
      expect(sendButton().textContent).toBe('Adding file...');
      await stop();
      await tick(1);
      expect(sendButton().textContent).toBe('Send');
      expect(status()).toBe('Not sent yet');
      await tick(8000);
      expect(chips()).toEqual(left);
      expect(sent()).toEqual([]);
      expect(close).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['Insert link', () => key('k')],
    ['the date window', async () => {
      await press('More send options');
      await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].at(-1)!.click());
    }],
  ])('Ctrl+Enter, Alt+S and Ctrl+Shift+Enter do nothing behind %s', async (_name, openIt) => {
    await drop([['offer.pdf', 3000]]);
    await openIt();
    expect(dialog()).not.toBeNull();
    await send();
    await key('s', { altKey: true });
    await key('Enter', { ctrlKey: true, shiftKey: true });
    expect(sendButton().textContent).toBe('Send');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await tick(5000);
    expect(sent()).toEqual([]);
    await press('Cancel');
    await send();
    expect(sent()).toEqual([['t1']]);
  });

  it('a time chosen while Send waits already: it waits for that time', async () => {
    await drop([['offer.pdf', 3000]]);
    await press('More send options');
    await send();
    const item = document.querySelector<HTMLElement>('[role="menuitem"]')!;
    await act(async () => item.click());
    expect(sendButton().textContent).toBe('Adding file...');
    await tick(5000);
    expect(sent()).toEqual([]);
    expect(of('scheduled.create')).toHaveLength(1);
  });

  it('"Not sent yet" stays beside the autosave until the next Send', async () => {
    await drop([['offer.pdf', 3000]]);
    await send();
    await type('#subject', 'Changed');
    await tick(20_000);
    expect(status()).toMatch(/^Not sent yet\. Draft saved /);
    answer['compose.send'] = () => new Promise(() => undefined);
    await send();
    expect(status()).not.toContain('Not sent yet');
  });

  it('Enter held down on the Send button presses it once', () => {
    const press = (repeat: boolean) => {
      const e = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true });
      act(() => void sendButton().dispatchEvent(e));
      return !e.defaultPrevented; // (then the browser makes a click of it)
    };
    expect([press(false), press(true), press(true)]).toEqual([true, false, false]);
  });

  it('text in To that becomes a recipient meanwhile is no edit', async () => {
    await reopen({ to: [] });
    const input = host.querySelector<HTMLInputElement>('.crow input')!;
    act(() => input.focus());
    await type('.crow input', 'you@example.com');
    await drop([['offer.pdf', 8000]]);
    await send();
    await act(async () => input.blur());
    await tick(500);
    expect(host.querySelector('.crow .chip, .crow [class*="chip"]')).not.toBeNull();
    expect(sendButton().textContent).toBe('Adding file...');
    await tick(9000);
    expect(of('compose.send')[0]!.to[0]!.address).toBe('you@example.com');
    expect(sent()).toEqual([['t1']]);
  });

  it('a file that cannot be read stops it: nothing is sent, and the reason shows', async () => {
    await drop([['a.pdf', 1000, 'bad'], ['b.pdf', 1000]]);
    await send();
    await tick(1500);
    expect(document.body.textContent).toContain('The file could not be read.');
    expect(sendButton().textContent).toBe('Send');
    await tick(5000);
    expect(chips()).toEqual(['b.pdf']);
    expect(sent()).toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });

  it('a removed file that hangs does not hold up the next one', async () => {
    await drop([['a.pdf', 1e6], ['b.pdf', 1000]]);
    await press('Remove the file that is being added');
    await tick(1500);
    expect(chips()).toEqual(['b.pdf']);
    await send();
    expect(sent()).toEqual([['t1']]);
  });

  it.each([true, false])('files from the Attach button, with (%s) or without a focus event after their window', async (focus) => {
    let picked!: (r: unknown) => void;
    answer['compose.pickFiles'] = () => new Promise((r) => (picked = r));
    await press('Attach');
    expect(chips()).toEqual([]); // (the window with the files is open)
    if (focus) act(() => void window.dispatchEvent(new Event('focus')));
    await tick(400);
    expect(chips()).toEqual(focus ? ['Adding file...'] : []);
    await send();
    await tick(3000);
    expect(sent()).toEqual([]);
    await act(async () => picked({ attachments: [{ tokenId: 'p1', filename: 'a.pdf', size: 1, contentType: '' }] }));
    await tick();
    expect(sent()).toEqual([['p1']]);
  });

  it('Attach, then Cancel: no sign of a file, and the question about "attached" is still asked', async () => {
    await reopen({ html: '<div>It is attached.</div>' });
    let picked!: (r: unknown) => void;
    answer['compose.pickFiles'] = () => new Promise((r) => (picked = r));
    await press('Attach');
    act(() => void window.dispatchEvent(new Event('focus')));
    await send();
    await act(async () => picked({ attachments: [] }));
    await tick(400);
    expect(chips()).toEqual([]);
    expect(sent()).toEqual([]);
    expect(dialog()).toContain('Forgot the attachment?');
  });
});

describe('leaving and saving while a file is still being read', () => {
  it.each([
    ['Esc', 'new text'],
    ['X', 'new text'],
    ['Esc', 'only the file'],
    ['X', 'only the file'],
  ])('%s with %s: the draft is saved with the file, then the window closes', async (how, what) => {
    if (what === 'only the file') await reopen({}, { mode: 'new' });
    else await type('#subject', 'Changed');
    await drop([['offer.pdf', 8000]]);
    if (how === 'X') expect(await unload()).toBe(true);
    else await escape();
    await tick(1000);
    expect(status()).toBe('Adding file...');
    expect(close).not.toHaveBeenCalled();
    if (what === 'new text') expect(saved()).toEqual([[]]); // the text is safe already
    await tick(8000);
    expect(saved().at(-1)).toEqual(['t1']);
    expect(close).toHaveBeenCalledTimes(1);
    expect(of('compose.discard')).toEqual([]);
    expect(await unload()).toBe(false);
  });

  it('a file that takes too long: the window asks, and closes by itself if the file comes', async () => {
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 15_000]]);
    await escape();
    await tick(10_500);
    expect(dialog()).toContain('A file is still being added.');
    expect(close).not.toHaveBeenCalled();
    await tick(5000);
    expect(saved().at(-1)).toEqual(['t1']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Close without the file', 1],
    ['Keep editing', 0],
    ['Keep waiting', 0],
  ])('that question, "%s"', async (answered, closed) => {
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 1e6]]);
    await escape();
    await tick(10_500);
    await press(answered);
    await tick(1000);
    expect(dialog()).toBeNull();
    expect(close).toHaveBeenCalledTimes(closed);
    expect(saved()).toEqual([[]]);
    await tick(10_000);
    expect(dialog() !== null).toBe(answered === 'Keep waiting');
    expect(close).toHaveBeenCalledTimes(closed);
  });

  it('"Close without the file" leaves no empty draft', async () => {
    await reopen({}, { mode: 'new' });
    await drop([['offer.pdf', 1e6]]);
    await escape();
    await tick(10_500);
    await press('Close without the file');
    expect(saved()).toEqual([]);
    expect(of('compose.discard')).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('the file fails while closing: the window stays and says why', async () => {
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 3000, 'bad']]);
    await escape();
    await tick(20_000);
    expect(close).not.toHaveBeenCalled();
    expect(status()).not.toBe('Adding file...');
    await escape();
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closing after Send says that the message is not sent yet', async () => {
    await drop([['offer.pdf', 8000]]);
    await send();
    expect(await unload()).toBe(true);
    expect(dialog()).toContain('This message is not sent yet.');
    await press('Close without sending');
    await tick(9000);
    expect(sent()).toEqual([]);
    expect(saved().at(-1)).toEqual(['t1']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Keep waiting', [['t1']]],
    ['Close without sending', []],
  ])('the file comes while that question is open: nothing leaves before the answer (%s)', async (answered, mails) => {
    await drop([['offer.pdf', 3000]]);
    await send();
    await escape();
    await tick(5000);
    expect(dialog()).toContain('This message is not sent yet.');
    expect(sent()).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    await press(answered);
    await tick(100);
    expect(sent()).toEqual(mails);
    if (mails.length === 0) expect(saved().at(-1)).toEqual(['t1']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([1000, 5000])('Esc on that question is "Keep waiting", and does not reach the window (after %s ms)', async (ms) => {
    await drop([['offer.pdf', 3000]]);
    await send();
    await escape();
    await tick(ms);
    expect(document.activeElement?.textContent).toBe('Keep waiting');
    await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await tick(100);
    expect(dialog()).toBeNull();
    if (ms === 1000) expect(sendButton().textContent).toBe('Adding file...');
    await tick(10_000);
    expect(sent()).toEqual([['t1']]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(calls.at(-1)!.channel).toBe('compose.send'); // no draft after it
  });

  it('an open menu (From, a recipient) stops it when the file comes', async () => {
    await drop([['offer.pdf', 3000]]);
    await send();
    const { useMenu } = await import('../../src/renderer/src/components/ui');
    await act(async () => useMenu.setState({ menu: { x: 1, y: 1, items: [{ label: 'Copy', onSelect: () => undefined }], opts: {} } as never }));
    await tick(5000);
    expect(sent()).toEqual([]);
    expect(status()).toBe('Not sent yet');
  });

  it('closing does not wait for files that are still being chosen', async () => {
    await reopen({}, { mode: 'new' });
    answer['compose.pickFiles'] = () => new Promise(() => undefined);
    await press('Attach');
    expect(await unload()).toBe(false);
    expect(of('compose.discard')).toHaveLength(1);
  });

  it('or it goes on waiting, and is sent', async () => {
    await drop([['offer.pdf', 8000]]);
    await send();
    await escape();
    await press('Keep waiting');
    expect(dialog()).toBeNull();
    await tick(9000);
    expect(sent()).toEqual([['t1']]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('Send after Esc wins: the mail goes out, and no draft is written after it', async () => {
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 8000]]);
    await escape();
    await tick(1000);
    await send();
    await tick(9000);
    expect(sent()).toEqual([['t1']]);
    expect(saved()).toEqual([[]]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('Send after Esc wins over a slow save too: its late answer does not close the window', async () => {
    let done!: (v: { savedAt: number }) => void;
    answer['compose.saveDraft'] = () => new Promise((r) => (done = r));
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 20_000]]);
    await escape();
    await tick(10_500);
    expect(dialog()).toContain('This draft could not be saved.');
    await send(); // (not from behind a question)
    expect(dialog()).toContain('This draft could not be saved.');
    await press('Keep editing');
    await send();
    expect(sendButton().textContent).toBe('Adding file...');
    await act(async () => done({ savedAt: 1 }));
    await tick(1000);
    expect(close).not.toHaveBeenCalled();
    await tick(9000);
    expect(sent()).toEqual([['t1']]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['typing', () => write('<div>typed after Esc</div>')],
    ['Insert link', () => key('k')],
    ['one more file', () => drop([['b.pdf', 100]])],
    ['removing the file', () => press('Remove the file that is being added')],
  ])('after Esc, %s keeps the window open', async (name, go) => {
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 5000]]);
    await escape();
    await tick(1000);
    await go();
    await tick(8000);
    expect(close).not.toHaveBeenCalled();
    expect(chips()).toEqual(name === 'removing the file' ? [] : name === 'one more file' ? ['b.pdf', 'offer.pdf'] : ['offer.pdf']);
    if (dialog()) await press('Cancel');
    await tick(12_000);
    expect(saved().at(-1)).toHaveLength(chips().length); // autosave goes on
    await escape();
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a close that was stopped while its save fails: autosave tries again', async () => {
    let fail!: (e: unknown) => void;
    answer['compose.saveDraft'] = () => new Promise((_ok, no) => (fail = no));
    await type('#subject', 'Changed');
    await escape();
    await key('k');
    await act(async () => fail({ code: 'DB_ERROR', message: 'full', retryable: false }));
    await press('Cancel');
    answer['compose.saveDraft'] = () => ({ savedAt: 1 });
    await tick(11_000);
    expect(saved()).toHaveLength(2);
    expect(status()).toContain('Draft saved');
    expect(close).not.toHaveBeenCalled();
  });

  it('a slow save that ends late does not close the window without a file dropped meanwhile', async () => {
    let done!: (v: { savedAt: number }) => void;
    answer['compose.saveDraft'] = () => new Promise((r) => (done = r));
    await type('#subject', 'Changed');
    await escape();
    await tick(10_500);
    expect(dialog()).toContain('This draft could not be saved.');
    await drop([['offer.pdf', 5000]]);
    answer['compose.saveDraft'] = () => ({ savedAt: 2 });
    await act(async () => done({ savedAt: 1 }));
    await tick(1000);
    expect(close).not.toHaveBeenCalled();
    await tick(6000);
    expect(saved().at(-1)).toEqual(['t1']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('X while Send waits for the Attach button asks too, also without a focus event', async () => {
    answer['compose.pickFiles'] = () => new Promise(() => undefined);
    await press('Attach');
    await send();
    expect(await unload()).toBe(true);
    expect(dialog()).toContain('This message is not sent yet.');
    await press('Close without sending');
    await tick(1000);
    expect(close).not.toHaveBeenCalled(); // (the chosen file is still being copied)
  });

  it('files that were given up leave no "Adding file..." behind', async () => {
    answer['compose.pickFiles'] = () => new Promise(() => undefined);
    await type('#subject', 'Changed');
    await press('Attach');
    await drop([['a.pdf', 1e6]]);
    await escape();
    await tick(10_500);
    answer['compose.saveDraft'] = () => Promise.reject({ code: 'DB_ERROR', message: 'full', retryable: false });
    await type('#subject', 'Changed 2');
    await press('Close without the file');
    await tick(100);
    await press('Keep editing');
    act(() => void window.dispatchEvent(new Event('focus')));
    await tick(500);
    expect(chips()).toEqual([]);
  });

  it('Save says that the file is not in yet, and the draft is saved again when it is', async () => {
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 15_000]]);
    await key('s');
    await tick();
    expect(document.body.textContent).toContain('Draft saved. The file is still being added.');
    expect(saved()).toEqual([[]]);
    await tick(26_000);
    expect(saved()).toEqual([[], ['t1']]);
  });

  it('autosave does the same', async () => {
    await type('#subject', 'Changed');
    await drop([['offer.pdf', 15_000]]);
    await tick(12_000);
    expect(saved()).toEqual([[]]);
    await tick(14_000);
    expect(saved()).toEqual([[], ['t1']]);
  });

  it('Discard asks first, also when the file is all there is', async () => {
    await reopen({ to: [], subject: '', html: '' }, { mode: 'new' });
    await drop([['offer.pdf', 8000]]);
    await press('Discard');
    expect(dialog()).toContain('Discard this message?');
    expect(close).not.toHaveBeenCalled();
  });

  it('a file dropped on the text is added once', async () => {
    await drop([['offer.pdf', 100]], '[contenteditable]');
    await tick(500);
    expect(chips()).toEqual(['offer.pdf']);
  });
});
