// @vitest-environment jsdom
// The one growing Undo toast and the steps behind Ctrl+Z (DESIGN-SPEC 0.8 C5).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: string[] = [];
let answer: (token: string) => Promise<unknown>;
let root: Root | null = null;

async function setup(mode: 'wide' | 'narrow' = 'wide') {
  vi.resetModules();
  calls.length = 0;
  // Token "t5-3" restores 3 messages (ids do not matter).
  answer = async (token) => ({
    restored: Array.from({ length: Number(token.split('-')[1] ?? 1) }, (_, i) => i),
  });
  (window as unknown as { api: unknown }).api = {
    invoke: async (c: string, r: { undoToken?: string }) => {
      if (c === 'messages.undo') {
        calls.push(r.undoToken!);
        return answer(r.undoToken!);
      }
      return { items: [], nextCursor: null, canLoadOlderFromServer: false, total: 0 };
    },
    on: () => () => undefined,
  };
  const undo = await import('../../src/renderer/src/store/undo');
  const toasts = (await import('../../src/renderer/src/store/toasts')).useToasts;
  const ui = (await import('../../src/renderer/src/store/ui')).useUi;
  const view = await import('../../src/renderer/src/features/shell/UndoToast');
  ui.setState({ mode });
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement('div', null, createElement(view.ToastStack), createElement(view.UndoDock)),
    ),
  );
  const push = (token: string, kind: 'delete' | 'archive' | 'spam' | 'move' | 'other' = 'delete') =>
    act(async () =>
      undo.useUndo
        .getState()
        .push({ tokens: [token], count: Number(token.split('-')[1] ?? 1), kind }),
    );
  const text = () => document.querySelector('.toast.undo .tx')?.firstChild?.textContent ?? null;
  const detail = () => document.querySelector('.toast.undo .tx small')?.textContent ?? null;
  const button = () => document.querySelector<HTMLButtonElement>('.toast.undo .link');
  const announced = () => document.querySelector('[data-testid=undo-announce]')!.textContent;
  const click = (el: Element) =>
    act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  return { undo, toasts, push, text, detail, button, announced, click, tick };
}

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('one growing toast', () => {
  it('20 single deletes give one toast; Undo all restores 20, newest first', async () => {
    const t = await setup();
    await t.push('a-1');
    expect(t.text()).toBe('1 message deleted');
    expect(t.button()!.textContent).toBe('Undo');
    for (let i = 2; i <= 20; i++) await t.push(`t${i}-1`);
    expect(document.querySelectorAll('.toast')).toHaveLength(1);
    expect(t.text()).toBe('20 messages deleted');
    expect(t.button()!.textContent).toBe('Undo all');
    expect(t.button()!.getAttribute('aria-label')).toBe('Undo all, 20 messages');
    await t.click(t.button()!);
    await t.tick(0);
    expect(calls).toHaveLength(20);
    expect(calls[0]).toBe('t20-1');
    expect(calls.at(-1)).toBe('a-1');
    expect(t.text()).toBe('20 messages restored.');
    await t.tick(10_000);
    expect(t.text()).toBeNull();
  });

  it('mixed kinds say "moved" with a detail line; pin and snooze stay out of it', async () => {
    const t = await setup();
    await t.push('a-20');
    await t.push('b-3', 'archive');
    await t.push('c-1', 'other');
    expect(t.text()).toBe('23 messages moved');
    expect(t.detail()).toBe('20 deleted, 3 archived');
  });

  it('reads the new total once, after 1 s of quiet', async () => {
    const t = await setup();
    await t.push('a-1');
    await t.tick(600);
    await t.push('b-1');
    await t.tick(600);
    expect(t.announced()).toBe('');
    await t.tick(500);
    expect(t.announced()).toBe('2 messages deleted');
  });

  it('stays 10 s after the last action, pauses on hover, and x hides without undoing', async () => {
    const t = await setup();
    await t.push('a-1');
    await t.tick(9_000);
    await t.push('b-1');
    await t.tick(9_000);
    expect(t.text()).toBe('2 messages deleted');
    const box = document.querySelector('.toast.undo')!;
    await act(async () => void box.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    await t.tick(60_000);
    expect(t.text()).toBe('2 messages deleted');
    await t.click(document.querySelector('.toast.undo [aria-label="Close"]')!);
    expect(t.text()).toBeNull();
    expect(calls).toHaveLength(0);
    // Ctrl+Z still works after the toast is gone.
    await act(async () => void t.undo.undoLast());
    await t.tick(0);
    expect(calls).toEqual(['b-1']);
  });

  it('says how many could not be restored and keeps that line', async () => {
    const t = await setup();
    await t.push('a-21');
    await t.push('b-2');
    answer = async (token) => {
      if (token === 'b-2') throw { code: 'NOT_FOUND', message: 'gone' };
      return { restored: Array.from({ length: 21 }, (_, i) => i) };
    };
    await t.click(t.button()!);
    await t.tick(60_000);
    expect(t.text()).toBe('21 of 23 restored.');
  });

  it('says what the server did not tell yet, and Ctrl+Z takes back the rest later', async () => {
    const t = await setup();
    await t.push('a-8');
    answer = async () => ({ restored: [1, 2, 3, 4], asked: 8, gone: 1, later: 2, unsure: 1 });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe(
      '4 of 8 restored. 1 is no longer in Trash. 2 can be restored when you are online. 1 could not be checked yet.',
    );
    answer = async () => ({ restored: [5, 6, 7], asked: 3, gone: 0, later: 0, unsure: 0 });
    await act(async () => t.undo.undoLast());
    expect(calls).toEqual(['a-8', 'a-8']);
    expect(t.text()).toBe('3 messages restored.');
    await act(async () => t.undo.undoLast());
    expect(calls).toHaveLength(2);
  });

  it('nothing came back yet, but it still can: that is not "too late"', async () => {
    const t = await setup();
    await t.push('a-3');
    answer = async () => ({ restored: [], asked: 3, gone: 0, later: 2, unsure: 1 });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe(
      '0 of 3 restored. 2 can be restored when you are online. 1 could not be checked yet.',
    );
    expect(t.toasts.getState().items).toEqual([]);
    expect(t.undo.useUndo.getState().steps).toMatchObject([{ tokens: ['a-3'], count: 3 }]);
    answer = async () => ({ restored: [], asked: 3, gone: 3, later: 0, unsure: 0 });
    await act(async () => t.undo.undoLast());
    expect(t.text()).toBe('0 of 3 restored. 3 are no longer in Trash.');
    expect(t.toasts.getState().items).toEqual([]);
    expect(t.undo.useUndo.getState().steps).toEqual([]);
  });

  it('says that mail is still in Trash when that is known', async () => {
    const t = await setup();
    await t.push('a-6');
    answer = async () => ({ restored: [1, 2], asked: 6, gone: 0, later: 0, unsure: 4, still: 3 });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe('2 of 6 restored. 3 are still in Trash. 1 could not be checked yet.');
    await t.push('b-1', 'archive');
    answer = async () => ({ restored: [], asked: 2, gone: 0, later: 1, unsure: 1, still: 1 });
    await act(async () => t.undo.undoLast());
    expect(t.text()).toBe(
      '0 of 2 restored. 1 is still where it was moved to. 1 can be restored when you are online.',
    );
  });

  it('says where to look when it is not certain, and does not offer the same again', async () => {
    const t = await setup();
    await t.push('a-3');
    answer = async () => ({ restored: [1], asked: 3, gone: 0, later: 0, unsure: 2, maybe: 2 });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe('1 of 3 restored. 2 may still be in Trash. Please look there.');
    expect(t.undo.useUndo.getState().steps).toEqual([]);
  });

  it('nothing came back and it is not certain: the words of the engine, and no second try', async () => {
    const t = await setup();
    await t.push('a-3');
    const message =
      'Letterdock could not tell for sure which messages to put back. They may still be in Trash. Please look there.';
    answer = async () => {
      throw { code: 'SERVER_REJECTED', message, retryable: false };
    };
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.toasts.getState().items.map((i) => i.message)).toEqual([message]);
    expect(t.undo.useUndo.getState().steps).toEqual([]);
  });

  it('the server refuses the way back: the line is corrected, and Ctrl+Z tries again', async () => {
    const t = await setup();
    await t.push('a-3');
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe('3 messages restored.');
    await act(async () =>
      t.undo.undoChanged({ refused: [{ undoToken: 'a-3', count: 2, maybe: 0 }] }),
    );
    expect(t.text()).toBe('1 of 3 restored. 2 are still in Trash.');
    expect(t.undo.useUndo.getState().steps).toMatchObject([{ tokens: ['a-3'], count: 2 }]);
    await act(async () => t.undo.undoLast());
    expect(calls).toEqual(['a-3', 'a-3']);
    // Not one that this window took back.
    await act(async () =>
      t.undo.undoChanged({ refused: [{ undoToken: 'x', count: 2, maybe: 0 }] }),
    );
    expect(t.text()).toBe('3 messages restored.');
  });

  it('that answer comes before the last part is undone, and after a new action', async () => {
    const t = await setup();
    await act(async () =>
      t.undo.useUndo.getState().push({ tokens: ['a-3', 'b-2'], count: 5, kind: 'archive' }),
    );
    const early = { undoToken: 'b-2', count: 2, maybe: 2 };
    answer = async (token) => {
      if (token === 'a-3') void t.undo.undoChanged({ refused: [early] });
      return { restored: Array.from({ length: Number(token.split('-')[1]) }, (_, i) => i) };
    };
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe(
      '3 of 5 restored. 2 may still be where they were moved to. Please look there.',
    );
    await t.push('c-1');
    await act(async () =>
      t.undo.undoChanged({ refused: [{ undoToken: 'a-3', count: 3, maybe: 0 }] }),
    );
    expect(t.text()).toBe('1 message deleted');
    expect(t.toasts.getState().items.map((i) => i.message)).toEqual([
      '0 of 5 restored. 3 are still where they were moved to. 2 may still be where they were moved to. Please look there.',
    ]);
    expect(t.undo.useUndo.getState().steps.map((s) => s.tokens)).toEqual([['a-3', 'b-2'], ['c-1']]);
  });

  it('a window of its own: the correction takes the place of "restored"', async () => {
    const t = await setup();
    // No growing toast here, as in the message window.
    await act(async () => root!.unmount());
    root = null;
    await act(async () => void (await t.undo.undoWithToken('w-1')));
    await act(async () =>
      t.undo.undoChanged({ refused: [{ undoToken: 'w-1', count: 1, maybe: 0 }] }),
    );
    expect(t.toasts.getState().items).toHaveLength(1);
    expect(t.toasts.getState().items[0]!.message).toBe(
      'The message was not restored. It is still where it was moved to.',
    );
    // A copy the server kept takes the same place.
    await act(async () => void (await t.undo.undoWithToken('w-2')));
    await act(async () => t.undo.undoChanged({ copies: [{ undoToken: 'w-2', count: 1 }] }));
    expect(t.toasts.getState().items).toHaveLength(1);
    expect(t.toasts.getState().items[0]!.message).toContain('A copy also stays');
  });

  it('the server kept a copy: the line says so, and nothing is offered again', async () => {
    const t = await setup();
    await t.push('a-3');
    await t.click(t.button()!);
    await t.tick(0);
    await act(async () => t.undo.undoChanged({ copies: [{ undoToken: 'a-3', count: 1 }] }));
    const why = 'because the mail server does not let Letterdock delete';
    expect(t.text()).toBe(`3 messages restored. A copy also stays in Trash, ${why} it there.`);
    await t.tick(60_000);
    expect(t.text()).toContain('A copy also stays'); // (it stays until it is closed)
    expect(t.undo.useUndo.getState().steps).toEqual([]);
    // One that this window did not take back: only the main window says it.
    const others = {
      copies: [
        { undoToken: 'cleanup:7', count: 2 },
        { undoToken: null, count: 1 },
      ],
    };
    await act(async () => t.undo.undoChanged(others));
    expect(t.toasts.getState().items).toEqual([]);
    await act(async () => t.undo.undoChanged(others, true));
    expect(t.toasts.getState().items.map((i) => i.message)).toEqual([
      `2 messages restored. 2 copies also stay in Trash, ${why} them there.`,
      `1 message restored. A copy also stays where it was moved to, ${why} it there.`,
    ]);
  });

  it('a window of its own: "nothing to restore" is not "too late"', async () => {
    const t = await setup();
    answer = async () => ({ restored: [], asked: 0, gone: 0, later: 0, unsure: 0 });
    await act(async () => t.undo.undoWithToken('v-1'));
    expect(t.text()).toBe('Nothing to restore. Your mail is where it was before.');
    expect(t.toasts.getState().items).toEqual([]);
  });

  it('nothing had to be restored: that is not "too late"', async () => {
    const t = await setup();
    await t.push('a-3');
    answer = async () => ({ restored: [], asked: 0, gone: 0, later: 0, unsure: 0 });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe('Nothing to restore. Your mail is where it was before.');
    expect(t.toasts.getState().items).toEqual([]);
    expect(t.undo.useUndo.getState().steps).toEqual([]);
  });

  it.each([
    [{ unsure: 1, still: 1 }, 'delete', 'It is still in Trash.'],
    [{ unsure: 1, still: 1 }, 'archive', 'It is still where it was moved to.'],
    [{ unsure: 1, maybe: 1 }, 'delete', 'It may still be in Trash. Please look there.'],
    [{ gone: 1 }, 'delete', 'It is no longer in Trash.'],
    [{ unsure: 1 }, 'delete', 'It could not be checked yet.'],
    [{ later: 1 }, 'delete', null],
  ] as const)('one message, not back (%o, %s)', async (what, kind, words) => {
    const t = await setup();
    expect(
      t.undo.restoreWords({ asked: 1, restored: 0, ...what, notTrash: kind !== 'delete' }),
    ).toBe(
      words
        ? `The message was not restored. ${words}`
        : 'The message can be restored when you are online.',
    );
  });

  it('one message that was deleted in Trash is not "too late"; a token that is over is', async () => {
    const t = await setup();
    await t.push('a-1');
    answer = async () => ({ restored: [], asked: 1, gone: 1, later: 0, unsure: 0 });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe('The message was not restored. It is no longer in Trash.');
    await t.push('b-1');
    answer = async () => {
      throw { code: 'NOT_FOUND', message: 'This can no longer be undone.', retryable: false };
    };
    await act(async () => t.undo.undoLast());
    expect(t.toasts.getState().items.map((i) => i.message)).toEqual([
      "It's too late to undo this.",
    ]);
  });

  it('the message window has no undo toast of its own: the same words in a plain one', async () => {
    const t = await setup();
    await act(async () => root?.unmount());
    root = null;
    await act(async () =>
      t.undo.useUndo.getState().push({ tokens: ['w-1'], count: 1, kind: 'delete' }),
    );
    answer = async () => ({ restored: [], asked: 1, gone: 1, later: 0, unsure: 0 });
    await act(async () => t.undo.undoWithToken('w-1'));
    expect(t.toasts.getState().items.map((i) => i.message)).toEqual([
      'The message was not restored. It is no longer in Trash.',
    ]);
  });

  it('one message that the server refuses to put back', async () => {
    const t = await setup();
    await t.push('a-1');
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe('1 message restored.');
    await act(async () =>
      t.undo.undoChanged({ refused: [{ undoToken: 'a-1', count: 1, maybe: 0 }] }),
    );
    expect(t.text()).toBe('The message was not restored. It is still in Trash.');
    // The History: of one message, and of one of many.
    expect(t.undo.stillThereText(1, 0, 1)).toBe(t.text());
    expect(t.undo.stillThereText(1, 1, 1)).toBe(
      'The message was not restored. It may still be in Trash. Please look there.',
    );
    expect(t.undo.stillThereText(1, 0, 3)).toBe(
      '1 message could not be put back. It is still in Trash.',
    );
  });

  it('counts what the engine was asked for: a mail that was never moved is not missing', async () => {
    const t = await setup();
    await t.push('a-5');
    answer = async () => ({ restored: [1, 2, 3, 4], asked: 4, gone: 0, later: 0, unsure: 0 });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe('4 messages restored.');
  });

  it.each([
    [1, '1 is no longer where it was moved to.'],
    [2, '2 are no longer where they were moved to.'],
  ])('mail that was archived (%i gone)', async (gone, words) => {
    const t = await setup();
    await t.push('a-5', 'archive');
    answer = async () => ({
      restored: Array.from({ length: 5 - gone }, (_, i) => i),
      asked: 5,
      gone,
      later: 0,
      unsure: 0,
    });
    await t.click(t.button()!);
    await t.tick(0);
    expect(t.text()).toBe(`${5 - gone} of 5 restored. ${words}`);
  });

  it('an undo that failed for now can be tried again; one that is over cannot', async () => {
    const t = await setup();
    await t.push('a-2', 'archive');
    answer = async () => {
      throw { code: 'HOST_UNREACHABLE', message: 'Not now.', retryable: true };
    };
    await act(async () => t.undo.undoLast());
    expect(t.undo.useUndo.getState().steps).toMatchObject([{ tokens: ['a-2'], count: 2 }]);
    answer = async () => {
      throw { code: 'NOT_FOUND', message: 'gone', retryable: false };
    };
    await act(async () => t.undo.undoLast());
    expect(t.undo.useUndo.getState().steps).toEqual([]);
  });
});

describe('Ctrl+Z', () => {
  it('takes back one step at a time and counts the toast down', async () => {
    const t = await setup();
    await t.push('a-17');
    await t.push('b-3');
    await act(async () => void t.undo.undoLast());
    await t.tick(1100);
    expect(calls).toEqual(['b-3']);
    expect(t.text()).toBe('17 messages deleted');
    expect(t.announced()).toBe('3 messages restored. 17 still deleted.');
    await act(async () => void t.undo.undoLast());
    await t.tick(0);
    expect(calls).toEqual(['b-3', 'a-17']);
    expect(t.text()).toBe('17 messages restored.');
    await act(async () => void t.undo.undoLast());
    expect(t.toasts.getState().items.at(-1)!.message).toBe('Nothing to undo.');
  });

  it('goes back 20 steps and no further, and forgets steps after 10 minutes', async () => {
    const t = await setup();
    for (let i = 1; i <= 25; i++) await t.push(`t${i}-1`);
    for (let i = 0; i < 22; i++) await act(async () => void t.undo.undoLast());
    await t.tick(0);
    expect(calls).toHaveLength(20);
    expect(calls.at(-1)).toBe('t6-1');
    await t.push('new-1');
    await t.tick(10 * 60_000 + 1);
    calls.length = 0;
    await act(async () => void t.undo.undoLast());
    expect(calls).toHaveLength(0);
  });
});

describe('narrow window', () => {
  it('the toast is a strip in the flow, not in the floating stack', async () => {
    const t = await setup('narrow');
    await t.push('a-1');
    expect(document.querySelector('.undo-dock .toast.undo')).not.toBeNull();
    expect(document.querySelector('.toasts .toast.undo')).toBeNull();
  });
});
