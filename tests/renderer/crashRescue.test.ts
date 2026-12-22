// @vitest-environment jsdom
// A broken screen: the compose window saves and offers the text; errors nobody caught are logged.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/main/settings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const crash = { now: false };
vi.mock('../../src/renderer/src/features/compose/SendButton', () => ({
  SendButton: () => {
    if (crash.now) throw new Error('broken screen');
    return null;
  },
}));

const draft = {
  draftId: 'd1',
  accountId: 'a1',
  to: [{ name: 'Ann', address: 'ann@example.com' }],
  cc: [],
  bcc: [],
  subject: 'Plans',
  html: '<div>First line</div><div>Second<br>line</div>',
  attachments: [],
};

let save: (req: unknown) => Promise<{ savedAt: number }>;
let calls: { channel: string; req: unknown }[];
let close: ReturnType<typeof vi.fn>;
let copied: string[];
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.resetModules();
  crash.now = false;
  calls = [];
  copied = [];
  save = () => Promise.resolve({ savedAt: 1 });
  (window as unknown as { api: unknown }).api = {
    invoke: (channel: string, req: unknown) => {
      calls.push({ channel, req });
      if (channel === 'compose.saveDraft') return save(req);
      if (channel === 'accounts.list') return Promise.resolve([]);
      if (channel === 'accounts.statuses') return Promise.resolve([]);
      if (channel === 'settings.get') return Promise.resolve(DEFAULT_SETTINGS);
      if (channel === 'compose.prepare') return Promise.resolve(draft);
      if (channel === 'scheduled.count') return Promise.resolve({ total: 0 });
      return Promise.resolve(undefined);
    },
    on: () => () => undefined,
  };
  window.matchMedia = (() => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  document.execCommand = (() => true) as typeof document.execCommand;
  document.queryCommandState = (() => false) as typeof document.queryCommandState;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (t: string) => Promise.resolve(void copied.push(t)) },
  });
  close = vi.fn();
  window.close = close as unknown as () => void;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const wait = () => act(async () => new Promise((r) => setTimeout(r, 20)));
const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === label) as
    HTMLButtonElement | undefined;
const unload = () => {
  const e = new Event('beforeunload', { cancelable: true });
  act(() => void window.dispatchEvent(e));
  return e.defaultPrevented;
};

async function mountAndBreak() {
  const { ComposeApp } = await import('../../src/renderer/src/features/compose/ComposeApp');
  const { ComposeCrash } = await import('../../src/renderer/src/features/compose/ComposeCrash');
  const { ErrorBoundary } = await import('../../src/renderer/src/components/ErrorBoundary');
  await act(async () =>
    root.render(
      createElement(ErrorBoundary, {
        fallback: () => createElement(ComposeCrash),
        children: createElement(ComposeApp, { request: { mode: 'new', draftId: 'd1' } }),
      }),
    ),
  );
  await wait();
  // The user types in the body, then something on screen throws.
  const body = host.querySelector<HTMLElement>('[contenteditable]')!;
  act(() => {
    body.innerHTML += '<div>Typed just now</div>';
    body.dispatchEvent(new Event('input', { bubbles: true }));
  });
  crash.now = true;
  const subject = host.querySelector<HTMLInputElement>('#subject')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      subject,
      'Plans 2',
    );
    subject.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await wait();
}

describe('compose window when its screen breaks', () => {
  it('saves the latest text and offers to copy it', async () => {
    await mountAndBreak();
    const saved = calls.filter((c) => c.channel === 'compose.saveDraft');
    expect(saved).toHaveLength(1);
    expect((saved[0]!.req as { html: string }).html).toContain('Typed just now');
    expect(host.textContent).toContain('Saved to Drafts.');
    await act(async () => button('Copy my text')!.click());
    expect(copied[0]).toBe(
      'To: Ann <ann@example.com>\nSubject: Plans\n\nFirst line\nSecond\nline\nTyped just now',
    );
    expect(unload()).toBe(false);
    expect(calls.some((c) => c.channel === 'log.write')).toBe(true);
  });

  it('holds the window while the draft is not saved', async () => {
    save = () =>
      Promise.reject({ code: 'DB_ERROR', message: 'The disk is full.', retryable: false });
    await mountAndBreak();
    expect(host.textContent).toContain('This draft could not be saved. The disk is full.');
    expect(host.querySelector('textarea')!.value).toContain('Typed just now');
    expect(unload()).toBe(true);
    save = () => Promise.resolve({ savedAt: 2 });
    await act(async () => button('Try again')!.click());
    await wait();
    expect(host.textContent).toContain('Saved to Drafts.');
    expect(unload()).toBe(false);
  });

  it('can be closed without saving on purpose', async () => {
    save = () => Promise.reject(new Error('no'));
    await mountAndBreak();
    act(() => button('Close without saving')!.click());
    expect(close).toHaveBeenCalled();
    expect(unload()).toBe(false);
  });
});

describe('uncaught error reports', () => {
  it('writes errors and rejected promises to the log, once each', async () => {
    const { installErrorReports } = await import('../../src/renderer/src/lib/errorReport');
    installErrorReports('viewer');
    const reject = () => {
      const e = new Event('unhandledrejection') as Event & { reason: unknown };
      e.reason = { code: 'TIMEOUT', message: 'no answer' };
      window.dispatchEvent(e);
    };
    reject();
    reject();
    window.dispatchEvent(new ErrorEvent('error', { message: 'bad thing' }));
    const lines = calls
      .filter((c) => c.channel === 'log.write')
      .map((c) => (c.req as { msg: string }).msg);
    expect(lines).toEqual([
      'viewer window, unhandled rejection: TIMEOUT: no answer',
      'viewer window, uncaught error: bad thing',
    ]);
  });
});
