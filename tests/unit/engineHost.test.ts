// EngineHost.shutdown(): the engine gets the chance to finish, and never holds the app up.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeChild extends EventEmitter {
  sent: { t: string; id: number; ch: string; p: unknown }[] = [];
  killed = 0;
  /** Channels that get an answer. */
  answers = new Set(['engine.init']);
  postMessage(m: { t: string; id: number; ch: string; p: unknown }): void {
    this.sent.push(m);
    if (this.answers.has(m.ch)) queueMicrotask(() => this.emit('message', { t: 'res', id: m.id, ok: true, v: null }));
  }
  kill(): void {
    this.killed++;
    this.emit('exit', 0);
  }
}
const children: FakeChild[] = [];
vi.mock('electron', () => ({
  utilityProcess: {
    fork: () => {
      const c = new FakeChild();
      children.push(c);
      return c;
    },
  },
}));

const { EngineHost } = await import('../../src/main/engineHost');

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const make = () => {
  const h = new EngineHost({
    entry: 'x',
    buildInit: () => ({}) as never,
    onEvent: () => undefined,
    handleEngineRequest: async () => undefined,
    onFatal: () => undefined,
    onDbProblem: async () => ({ action: 'quit' }),
    log: log as never,
  });
  h.start();
  return h;
};

beforeEach(() => {
  vi.useFakeTimers();
  children.length = 0;
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

async function timed(p: Promise<void>): Promise<number> {
  const start = Date.now();
  let ms = -1;
  void p.then(() => (ms = Date.now() - start));
  await vi.advanceTimersByTimeAsync(60_000);
  return ms;
}

describe('EngineHost.shutdown', () => {
  it('asks the engine to finish, then ends it at once and does not start a new one', async () => {
    const h = make();
    children[0]!.answers.add('engine.shutdown');
    expect(await timed(h.shutdown(10_000))).toBeLessThan(50);
    expect(children[0]!.sent.at(-1)).toMatchObject({ ch: 'engine.shutdown', p: { limitMs: 8500 } });
    expect(children[0]!.killed).toBe(1);
    expect(children).toHaveLength(1);
    await expect(h.request('folders.counts')).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('an engine that does not answer (or never came up) is ended after the limit', async () => {
    const h = make();
    expect(await timed(h.shutdown(10_000))).toBe(10_000);
    expect(children[0]!.killed).toBe(1);
    const h2 = make();
    children[1]!.answers.clear();
    expect(await timed(h2.shutdown(3000))).toBeLessThanOrEqual(3000);
    expect(children).toHaveLength(2);
  });

  it('an engine that dies while it shuts down is no crash: no restart, no waiting', async () => {
    const h = make();
    await vi.advanceTimersByTimeAsync(0);
    const p = h.shutdown(10_000);
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.emit('exit', 1);
    expect(await timed(p)).toBeLessThan(50);
    expect(children).toHaveLength(1);
  });

  it('a second shutdown joins the first: the engine is not cut off in the middle', async () => {
    const h = make();
    await vi.advanceTimersByTimeAsync(0);
    const first = h.shutdown(10_000); // the engine needs a while
    await vi.advanceTimersByTimeAsync(100);
    const second = h.shutdown(3000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(children[0]!.killed).toBe(0);
    expect(children[0]!.sent.filter((m) => m.ch === 'engine.shutdown')).toHaveLength(1);
    const { id } = children[0]!.sent.at(-1)!;
    children[0]!.emit('message', { t: 'res', id, ok: true, v: null });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([first, second]);
    expect(children[0]!.killed).toBe(1);
  });

  it('requests that are still open get an answer', async () => {
    const h = make();
    children[0]!.answers.add('engine.shutdown');
    const open = h.request('messages.list').catch((e: { message: string }) => e.message);
    await vi.advanceTimersByTimeAsync(0);
    await timed(h.shutdown(10_000));
    expect(await open).toMatch(/closing/);
  });
});
