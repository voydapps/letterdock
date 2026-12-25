// A mail whose text is on this PC and whose files are not is shown at once; its files come later, with the event for a
// changed message.
import { beforeEach, expect, it, vi } from 'vitest';
import type { AppEvent, MessageBody } from '../../src/shared/ipc';
import { loadBody } from '../../src/renderer/src/lib/messageBody';

const body = (files: number, filesUnknown = false) =>
  ({ id: 7, attachments: Array.from({ length: files }, (_, id) => ({ id })), ...(filesUnknown ? { filesUnknown } : {}) }) as unknown as MessageBody;
const changed = (id: number) => listeners.forEach((l) => l({ type: 'messages:changed', folderIds: [], added: [], updated: [id], removed: [] }));
const tick = () => new Promise((r) => setTimeout(r));
let listeners: Set<(e: AppEvent) => void>;
let invoke: ReturnType<typeof vi.fn>;
let answers: (MessageBody | Error)[];
let shown: number[];
let failed: number;

const load = (auto = false) => loadBody(7, auto, (b) => shown.push(b.attachments.length), () => failed++);

beforeEach(() => {
  listeners = new Set();
  answers = [];
  shown = [];
  failed = 0;
  invoke = vi.fn(async () => {
    const a = answers.shift()!;
    if (a instanceof Error) throw a;
    return a;
  });
  (globalThis as unknown as { window: unknown }).window = { api: { invoke, on: (l: (e: AppEvent) => void) => (listeners.add(l), () => listeners.delete(l)) } };
});

it('reads the message again when its files are there, and does not count that as opened', async () => {
  answers = [body(0, true), body(2)];
  const stop = load();
  await tick();
  changed(8);
  changed(7);
  await tick();
  changed(7); // it has all now
  await tick();
  expect(shown).toEqual([0, 2]);
  expect(invoke.mock.calls).toEqual([['messages.get', { messageId: 7 }], ['messages.get', { messageId: 7, auto: true }]]);
  stop();
  expect(listeners.size).toBe(0);
});

it('the event can come before the first answer; a message that has all is not read twice', async () => {
  answers = [body(0, true), body(1)];
  load(true);
  changed(7);
  await tick();
  expect(shown).toEqual([0, 1]);
  answers = [body(1)];
  load();
  changed(7);
  await tick();
  expect(shown).toEqual([0, 1, 1]);
});

it('says when the message cannot be read, but not when only the files do not come; nothing after the end', async () => {
  answers = [new Error('gone')];
  load();
  await tick();
  expect(failed).toBe(1);
  answers = [body(0, true), new Error('later'), body(1)];
  const stop = load();
  await tick();
  changed(7);
  await tick();
  expect([shown, failed]).toEqual([[0], 1]);
  stop();
  changed(7);
  await tick();
  expect(shown).toEqual([0]);
});
