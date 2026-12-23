// @vitest-environment jsdom
// Clean up, Senders, History and the offer (DESIGN-SPEC 0.8 C1 to C4), on the preview's fake API.
import { act, createElement } from 'react';
import type { AppEvent } from '../../src/shared/ipc';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.history.replaceState(null, '', '/?fake=1&scenario=senders');
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);

const { installFakeApi } = await import('../../src/renderer/src/dev/fakeApi');
installFakeApi();
const { useApp } = await import('../../src/renderer/src/store/app');
const { useUi } = await import('../../src/renderer/src/store/ui');
const { useCleanup, cleanUpSender, showOffer, withdrawOffer } =
  await import('../../src/renderer/src/store/cleanup');
const { useUndo } = await import('../../src/renderer/src/store/undo');
const { useToasts } = await import('../../src/renderer/src/store/toasts');
const { useBulk } = await import('../../src/renderer/src/lib/bulk');
const { CleanupHost } = await import('../../src/renderer/src/features/senders/CleanupHost');
const { default: SendersPage } =
  await import('../../src/renderer/src/features/senders/SendersPage');
const { useSenders } = await import('../../src/renderer/src/features/senders/sendersStore');
const { runCleanup } = await import('../../src/renderer/src/features/senders/cleanupRun');
const { ToastStack } = await import('../../src/renderer/src/features/shell/UndoToast');

const NEWS = 'news@brightloop.example';
const roots: Root[] = [];
const sent: { channel: string; req: unknown }[] = [];

const tick = (ms = 30) => act(async () => new Promise<void>((r) => setTimeout(r, ms)));
/** Wait until the page says it (the fake answers after short delays). */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await tick(20);
  }
  throw new Error(`timed out: ${what}\n${document.body.textContent?.slice(0, 2000)}`);
}
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const text = () => document.body.textContent ?? '';
const button = (name: string | RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => {
    const n = b.getAttribute('aria-label') ?? b.textContent ?? '';
    return typeof name === 'string' ? n === name : name.test(n);
  })!;
const click = async (el: Element) => {
  await act(
    async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })),
  );
  await tick();
};
const key = async (el: Element, k: string, init: KeyboardEventInit = {}) => {
  await act(
    async () =>
      void el.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }),
      ),
  );
  await tick();
};
const go = () => $<HTMLButtonElement>('.cl-go')!;
const select = async (value: string) => {
  const el = $<HTMLSelectElement>('.cl-choice select')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await tick();
};

async function mount(component: () => unknown) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(createElement(component as never)));
  await tick();
}

beforeAll(async () => {
  await act(async () => useApp.getState().loadAll());
  const real = window.api.invoke;
  window.api.invoke = ((c: string, r?: unknown) => {
    sent.push({ channel: c, req: r });
    return (real as (c: string, r?: unknown) => Promise<unknown>)(c, r);
  }) as typeof window.api.invoke;
  // The app's own event wiring lives in a hook; the parts this test needs are these.
  window.api.on((e) => {
    useApp.getState().handleEvent(e);
    if (e.type === 'job:progress') useBulk.getState().event(e);
    if (e.type === 'cleanup:offer') showOffer(e);
    if (e.type === 'cleanup:offerWithdrawn') withdrawOffer(e.address);
  });
  await mount(CleanupHost);
  await mount(ToastStack);
});
beforeEach(async () => {
  localStorage.clear();
  await act(async () => {
    useCleanup.setState({ dialog: null, offer: null });
    useToasts.setState({ items: [] });
    useUndo.setState({ steps: [], shown: [], result: null, note: null });
  });
  await tick();
});
afterAll(async () => {
  await act(async () => roots.forEach((r) => r.unmount()));
});

describe('Clean up this sender', () => {
  it('counts, follows the account ticks, moves exactly the number shown and undoes it', async () => {
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => go()?.textContent === 'Move 32 to Trash', 'first count');
    expect($('.cl-total')!.textContent).toBe('Move 32 messages to Trash');
    expect($('.cl-kept')!.textContent).toBe('2 flagged or pinned will stay. You can undo this.');
    expect($('.cl-details summary')!.textContent).toBe('Details (all mail on this PC)');
    expect(document.activeElement!.textContent).toBe('Cancel');
    const work = [...document.querySelectorAll<HTMLInputElement>('.cl-accounts input')][1]!;
    await act(async () => work.click());
    await until(() => go().textContent === 'Move 25 to Trash', 'one account');
    await click(go());
    await until(() => useUndo.getState().note !== null, 'undo toast');
    expect(useUndo.getState().note).toBe('25 messages from Brightloop Weekly moved to Trash');
    const run = sent.filter((s) => s.channel === 'cleanup.run').at(-1)!.req as Record<
      string,
      unknown
    >;
    expect(run).toMatchObject({ addresses: [NEWS], includeProtected: false, accountIds: ['a1'] });
    expect(run.asOf).toBeTypeOf('number');
    await click(button('Undo, 25 messages'));
    await until(() => text().includes('25 messages restored.'), 'restored');
  });

  it('"keep only the newest" moves older mail and locks the move box', async () => {
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => go()?.textContent === 'Move 32 to Trash', 'count');
    await select('newest');
    await until(() => go().textContent === 'Save and move 30', 'newest stays per account');
    const box = $<HTMLInputElement>('.cl-options input')!;
    expect(box.checked && box.disabled).toBe(true);
    expect(text()).toContain('Also: only their newest mail will stay.');
  });

  it('does not move mail of a person you write to unless ticked, and asks again for a choice', async () => {
    await act(async () => cleanUpSender('ana@rossi.example', 'Ana Rossi'));
    await until(() => text().includes('You write to this address.') && !!go(), 'person line');
    expect($<HTMLInputElement>('.cl-options input')!.checked).toBe(false);
    await until(
      () => $<HTMLSelectElement>('.cl-choice select')!.value === 'trash',
      'her paused choice',
    );
    expect(go().disabled).toBe(true);
    await select('7');
    await until(() => !go().disabled, 'save possible');
    await click($('.cl-options input')!);
    await until(() => go().textContent === 'Save and move 6', 'age choice ticks the box');
  });

  it('choice only: saves it without moving anything', async () => {
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => go()?.textContent === 'Move 32 to Trash', 'count');
    await select('trash');
    await act(async () => $<HTMLInputElement>('.cl-options input')!.click());
    await until(() => go().textContent === 'Save', 'save');
    const runs = sent.filter((s) => s.channel === 'cleanup.run').length;
    await click(go());
    await until(
      () => useToasts.getState().items.some((t) => t.message === 'Choice for new mail saved.'),
      'saved',
    );
    expect(sent.filter((s) => s.channel === 'cleanup.run')).toHaveLength(runs);
    await act(async () => useToasts.getState().items.at(-1)!.onAction!());
    await tick(200);
  });
});

describe('the quiet offer', () => {
  it('shows without taking focus, opens the dialog with "always", and can be switched off', async () => {
    const offer = () =>
      (window as unknown as { __fakeSenders: (n: string) => void }).__fakeSenders('offer');
    await act(async () => offer());
    await tick();
    expect($('.toast.offer')!.textContent).toContain(
      'You deleted 3 messages from Brightloop Weekly without opening them.',
    );
    expect($('.toast.offer')!.contains(document.activeElement)).toBe(false);
    await click(button('Clean up...'));
    await until(() => $<HTMLSelectElement>('.cl-choice select')?.value === 'trash', 'preset');
    // Never beside a dialog.
    await act(async () => offer());
    await tick();
    expect($('.toast.offer')).toBeNull();
    await act(async () => useCleanup.getState().close());
    await tick();
    await click(button('Turn off these offers'));
    expect(text()).toContain('Offers are off.');
    await until(() => useApp.getState().settings?.offerCleanup === false, 'setting saved');
  });

  it('shows every offer of the engine, which decides how often; a withdrawn one goes away', async () => {
    const offer = { address: NEWS, name: 'Brightloop Weekly', count: 3, accountId: 'a1' };
    const open = () => useCleanup.getState().offer?.address;
    await act(async () => showOffer(offer));
    // 24 hours later it can be the same day here (the clock was changed), and the card was closed long ago.
    await act(async () => useCleanup.getState().setOffer(null));
    await act(async () => showOffer({ ...offer, address: 'other@x.example' }));
    expect(open()).toBe('other@x.example');
    await act(async () => withdrawOffer(NEWS)); // (not the one on screen)
    expect(open()).toBe('other@x.example');
    await act(async () => withdrawOffer('other@x.example'));
    expect(open()).toBeUndefined();
  });
});

describe('the Senders page', () => {
  it('ticks everyone but people you write to, asks before moving, opens a sender, keeps its place', async () => {
    await act(async () => useUi.getState().setView({ kind: 'senders' }));
    await mount(SendersPage);
    await until(() => !!$('.snd-scroll .snd-row'), 'rows');
    const grid = $('[role=grid]')!;
    // A long second line cuts the address, never the number: they are two parts.
    expect($('.snd-scroll .snd-addr')!.textContent).toContain('@');
    expect($('.snd-scroll .snd-move')!.textContent).toMatch(/[\d,]+ can move to Trash/);
    await click(button('Select all senders shown'));
    await until(() => text().includes('1 person you write to was not selected.'), 'note');
    expect([...useSenders.getState().ticked.keys()]).not.toContain('ana@rossi.example');
    await click(button('Clear'));
    await key(grid, ' ');
    const first = useSenders.getState().rows[0]!;
    expect([...useSenders.getState().ticked.keys()]).toEqual([first.address]);
    await key(grid, 'Delete');
    await until(() => /Move [\d,]+ messages? to Trash\?/.test(text()), 'question');
    expect(document.activeElement!.textContent).toBe('Cancel');
    await click(button('Cancel'));
    await key(grid, 'ArrowDown');
    await key(grid, 'Enter');
    expect(useUi.getState().view).toMatchObject({
      kind: 'sender',
      address: useSenders.getState().rows[1]!.address,
    });
    expect(useSenders.getState().ticked.size).toBe(1);
    await act(async () => useUi.getState().setView({ kind: 'senders' }));
  });

  it('Esc with focus lost closes the dialog only, not the page behind it', async () => {
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => !!$('.cl-dlg'), 'dialog');
    await act(async () => (document.activeElement as HTMLElement).blur());
    await act(
      async () =>
        void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    await tick();
    expect($('.cl-dlg')).toBeNull();
    expect(useUi.getState().view).toMatchObject({ kind: 'senders' });
  });

  it('a person with an age choice: the second question says how much moves now', async () => {
    await act(async () => cleanUpSender('ana@rossi.example', 'Ana Rossi'));
    await until(() => !!$('.cl-options input'), 'count');
    await select('7');
    await until(() => !go().disabled, 'ready');
    await click(go());
    expect(text()).toMatch(
      /Move new mail from a person you write to\?.*\d+ messages? moves? to Trash now\./s,
    );
    await click(button('Cancel'));
    await act(async () => useCleanup.getState().close());
    await tick();
  });

  it('History Undo also takes the step off Ctrl+Z', async () => {
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => go()?.textContent === 'Move 32 to Trash', 'count');
    await click(go());
    await until(() => useUndo.getState().steps.length === 1, 'step');
    await act(async () => useCleanup.setState({ tab: 'history' }));
    await until(() => !!button(/^Undo, 32 messages, Brightloop/), 'entry');
    await click(button(/^Undo, 32 messages, Brightloop/));
    await until(() => text().includes('32 messages restored.'), 'restored');
    expect(useUndo.getState().steps).toHaveLength(0);
  });

  it('History says how much came back, and keeps the focus in the row', async () => {
    const fake = (n: string) =>
      (window as unknown as { __fakeSenders: (n: string) => void }).__fakeSenders(n);
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => /^Move \d+ to Trash$/.test(go()?.textContent ?? ''), 'count');
    const n = Number(go().textContent!.match(/\d+/)![0]);
    await click(go());
    await until(() => useUndo.getState().steps.length === 1, 'step');
    await act(async () => useCleanup.setState({ tab: 'history' }));
    const name = new RegExp(`^Undo, ${n} messages, Brightloop`);
    await until(() => !!button(name), 'entry');
    fake('undoUnsure');
    button(name).focus();
    await click(button(name));
    const half = Math.ceil(n / 2);
    await until(() => text().includes(`${n - half} could not be checked yet.`), 'unsure');
    expect(text()).toContain(`${half} of ${n} restored.`);
    expect(document.activeElement!.closest('.snd-log')).not.toBeNull();
    // The rest can still be undone.
    await until(() => !!button(new RegExp(`^Undo, ${n - half} messages?, Brightloop`)), 'rest');
    await click(button(new RegExp(`^Undo, ${n - half} messages?, Brightloop`)));
    await until(() => text().includes('Restored'), 'all back');
  });

  it('History does not go on saying "restored" when the server refused it', async () => {
    const emit = (window as unknown as { __fakeEmit: (e: AppEvent) => void }).__fakeEmit;
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => /^Move \d+ to Trash$/.test(go()?.textContent ?? ''), 'count');
    await click(go());
    await until(() => useUndo.getState().steps.length === 1, 'step');
    const undoToken = useUndo.getState().steps[0]!.tokens[0]!;
    await act(async () => useCleanup.setState({ tab: 'history' }));
    const row = (sel: string) => $(`[data-log="${undoToken.split(':')[1]}"] ${sel}`);
    await until(() => !!row('button[aria-label^="Undo"]'), 'entry');
    await click(row('button[aria-label^="Undo"]') as HTMLButtonElement);
    const said = () => row('.snd-said')?.textContent ?? '';
    await until(() => /restored\.$/.test(said()), 'said');
    await act(async () =>
      emit({ type: 'undo:changed', notBack: 0, refused: [{ undoToken, count: 2, maybe: 0 }] }),
    );
    expect(said()).toBe('2 messages could not be put back. They are still in Trash.');
  });

  it.each(['refused', 'copies'] as const)(
    'History knows what the server did not do, also before the undo answers and in parts (%s)',
    async (what) => {
      const emit = (window as unknown as { __fakeEmit: (e: AppEvent) => void }).__fakeEmit;
      await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
      await until(() => /^Move \d+ to Trash$/.test(go()?.textContent ?? ''), 'count');
      await click(go());
      await until(() => useUndo.getState().steps.length === 1, 'step');
      const undoToken = useUndo.getState().steps[0]!.tokens[0]!;
      await act(async () => useCleanup.setState({ tab: 'history' }));
      const row = (sel: string) => $(`[data-log="${undoToken.split(':')[1]}"] ${sel}`);
      await until(() => !!row('button[aria-label^="Undo"]'), 'entry');
      const late = (count: number) =>
        act(async () =>
          emit({
            type: 'undo:changed',
            notBack: 0,
            ...(what === 'refused'
              ? { refused: [{ undoToken, count, maybe: 0 }] }
              : { copies: [{ undoToken, count }] }),
          }),
        );
      await click(row('button[aria-label^="Undo"]') as HTMLButtonElement);
      expect(row('.snd-said')).toBeNull(); // (no answer yet)
      await late(2);
      await until(() => !!row('.snd-said'), 'said');
      const said = () => row('.snd-said')?.textContent ?? '';
      const words = (n: number) =>
        what === 'refused'
          ? new RegExp(`^${n} messages could not be put back. They are still in Trash.$`)
          : new RegExp(
              `^\\d+ messages restored. ${n} copies also stay in Trash, because the mail server does not let Letterdock delete them there.$`,
            );
      expect(said()).toMatch(words(2));
      await late(1);
      expect(said()).toMatch(words(3));
    },
  );

  it('a move that cannot start keeps the dialog, or saves the choice and offers it again', async () => {
    await act(async () => useCleanup.setState({ tab: 'senders' }));
    await act(async () => cleanUpSender(NEWS, 'Brightloop Weekly'));
    await until(() => !!go() && !go().disabled, 'ready');
    await act(async () =>
      useBulk.setState({ progress: { jobId: 'x', verb: 'Moving', done: 0, total: 900 } }),
    );
    const before = sent.length;
    await click(go());
    expect($('.cl-dlg')).not.toBeNull();
    expect(sent.slice(before).map((s) => s.channel)).not.toContain('cleanup.run');
    await act(async () => useCleanup.getState().close());
    await act(async () =>
      runCleanup({
        req: { addresses: [NEWS], includeProtected: false, choice: { mode: 'trash' } },
        total: 3,
        from: 'from Brightloop Weekly',
        extra: 'Unsubscribed.',
      }),
    );
    expect(useToasts.getState().items.at(-1)).toMatchObject({
      message: 'Unsubscribed. No mail was moved. The choice for new mail was saved.',
      actionLabel: 'Try again',
    });
    expect(sent.slice(before).map((s) => s.channel)).toContain('senderChoice.set');
    await act(async () => useBulk.setState({ progress: null }));
    await act(
      async () => void (await window.api.invoke('senderChoice.remove', { addresses: [NEWS] })),
    );
  });

  it('Automatic lists the choices and says which one is paused', async () => {
    await act(async () => useCleanup.setState({ tab: 'auto' }));
    await until(() => text().includes('Paused: you write to them.'), 'paused row');
    expect(document.querySelectorAll('.snd-item').length).toBeGreaterThanOrEqual(4);
    await act(async () => useCleanup.setState({ tab: 'senders' }));
  });
});
