// A job of the engine always ends with `finished: true`, also when the engine dies in the middle.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEvent } from '../../src/shared/ipc';

class FakeChild extends EventEmitter {
  postMessage(m: { t: string; id: number; ch: string }): void {
    const no = m.ch === 'cleanup.run';
    queueMicrotask(() =>
      this.emit('message', no ? { t: 'res', id: m.id, ok: false, e: { code: 'INVALID_INPUT', message: 'no', retryable: false } } : { t: 'res', id: m.id, ok: true, v: null }),
    );
  }
  kill(): void {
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

beforeEach(() => {
  vi.useFakeTimers();
  children.length = 0;
});
afterEach(() => vi.useRealTimers());

const progress = (jobId: string, done: number, finished = false) => ({
  t: 'evt',
  e: { type: 'job:progress', jobId, done, total: 900, failed: 0, finished },
});

function start(events: AppEvent[]) {
  const host = new EngineHost({
    entry: 'x',
    buildInit: () => ({}) as never,
    onEvent: (e) => events.push(e),
    handleEngineRequest: async () => undefined,
    onFatal: () => undefined,
    onDbProblem: async () => ({ action: 'retry' }),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  });
  host.start();
  return host;
}

describe('jobs when the engine stops', () => {
  it('ends them too when the engine is stopped to repair the database', async () => {
    const events: AppEvent[] = [];
    const host = start(events);
    await host.request('selection.apply', { jobId: 'a' });
    children[0]!.emit('message', { t: 'req', id: 1, ch: 'engine.dbProblem', p: { kind: 'corrupt', detail: 'x' } });
    await vi.advanceTimersByTimeAsync(100);
    expect(children).toHaveLength(2);
    expect(events.filter((e) => e.type === 'job:progress')).toMatchObject([{ jobId: 'a', finished: true, error: { code: 'INTERNAL' } }]);
  });

  it('ends the running ones, once, and only those', async () => {
    const events: AppEvent[] = [];
    const host = start(events);
    for (const jobId of ['a', 'b', 'c']) await host.request('selection.apply', { jobId });
    await host.request('job.cancel', { jobId: 'never-started' });
    await expect(host.request('cleanup.run', { jobId: 'refused' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    children[0]!.emit('message', progress('a', 500));
    children[0]!.emit('message', progress('b', 900, true));
    children[0]!.emit('exit', 1);
    const ends = events.filter((e) => e.type === 'job:progress' && e.finished);
    expect(ends).toMatchObject([
      { jobId: 'b', done: 900 },
      { jobId: 'a', done: 500, total: 900, error: { code: 'INTERNAL' } },
      { jobId: 'c', done: 0, error: { code: 'INTERNAL' } },
    ]);
    // The next engine that dies has nothing to end.
    await vi.advanceTimersByTimeAsync(2000);
    children[1]!.emit('exit', 1);
    expect(events.filter((e) => e.type === 'job:progress' && e.finished)).toHaveLength(3);
  });
});
