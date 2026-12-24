// Quit and "Restart to update": the order of the steps, every way back, and that no step can hang.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT_MS, exitSoon, QUIT_LIMITS, QuitFlow, type QuitDeps, type QuitWindow } from '../../src/main/quitFlow';
import type { QuitInfo, SendNowResult } from '../../src/shared/internal';

const never = <T>() => new Promise<T>(() => undefined);

/** `closesAfter`: ms until the window is gone after close(); null: it refuses. */
class FakeWindow implements QuitWindow {
  closed = 0;
  focused = 0;
  constructor(
    private readonly w: World,
    private readonly name: string,
    public closesAfter: number | null = 0,
    private readonly isCrashed = false,
  ) {}
  private gone(): void {
    this.w.windows = this.w.windows.filter((x) => x !== this);
    this.w.order.push(`${this.name} closed`);
  }
  close(): void {
    this.closed++;
    if (this.closesAfter === 0) this.gone();
    else if (this.closesAfter !== null) setTimeout(() => this.gone(), this.closesAfter);
  }
  destroy(): void {
    this.gone();
  }
  crashed(): boolean {
    return this.isCrashed;
  }
  focus(): void {
    this.focused++;
  }
}

class World {
  windows: FakeWindow[] = [];
  order: string[] = [];
  info: () => Promise<QuitInfo> = async () => ({ scheduled: 0, waiting: 0, ready: 0 });
  sendNow: () => Promise<SendNowResult> = async () => ({ unsent: 0, failed: 0 });
  answers: boolean[] = [];
  asked: string[] = [];
  shutdown: (limitMs: number) => Promise<void> = async () => undefined;
  saves: () => Promise<void> = async () => undefined;
  logged: { data: Record<string, unknown>; text: string }[] = [];
  stays = 0;
  /** How long the user looks at a question. */
  think = 0;
  readonly flow: QuitFlow;

  constructor() {
    const d: QuitDeps = {
      composeWindows: () => this.windows,
      waitForSaves: () => {
        this.order.push('saves');
        return this.saves();
      },
      quitInfo: () => this.info(),
      sendNow: () => {
        this.order.push('send');
        return this.sendNow();
      },
      ask: async (q) => {
        this.asked.push(q.message);
        if (this.think > 0) await new Promise((r) => setTimeout(r, this.think));
        return this.answers.shift() ?? false;
      },
      stay: () => void this.stays++,
      showSending: (n) => void this.order.push(`sending ${n}`),
      hideWindows: () => void this.order.push('hide'),
      shutdownEngine: (limitMs) => {
        this.order.push('engine');
        return this.shutdown(limitMs);
      },
      dispose: () => void this.order.push('dispose'),
      log: { info: (o, m) => void this.logged.push({ data: o as Record<string, unknown>, text: m }), warn: () => undefined },
    };
    this.flow = new QuitFlow(d);
  }
}

let w: World;
beforeEach(() => {
  vi.useFakeTimers();
  w = new World();
});
afterEach(() => vi.useRealTimers());

/** Runs the flow with fake time and says how long it took. */
async function run(reason: 'quit' | 'install' = 'quit', maxMs = 120_000): Promise<{ ok: boolean | 'hangs'; ms: number }> {
  const start = Date.now();
  let ok: boolean | 'hangs' = 'hangs';
  let end = start + maxMs;
  void w.flow.run(reason).then((r) => {
    ok = r;
    end = Date.now();
  });
  await vi.advanceTimersByTimeAsync(maxMs);
  return { ok, ms: end - start };
}

describe('QuitFlow', () => {
  it('nothing pending: closes at once, engine first, tray last', async () => {
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.ms).toBeLessThan(100);
    expect(w.order).toEqual(['saves', 'hide', 'engine', 'dispose']);
    expect(w.flow.done).toBe(true);
    expect(w.asked).toEqual([]);
  });

  it('message windows close (and save) before anything is sent or stopped', async () => {
    w.windows = [new FakeWindow(w, 'a', 0), new FakeWindow(w, 'b', 8_000)];
    w.info = async () => ({ scheduled: 0, waiting: 0, ready: 1 });
    expect((await run()).ok).toBe(true);
    expect(w.order).toEqual(['a closed', 'b closed', 'saves', 'sending 1', 'send', 'sending 0', 'hide', 'engine', 'dispose']);
  });

  it('a message window that stays open cancels the quit; everything still works; the next quit can succeed', async () => {
    const stuck = new FakeWindow(w, 'a', null);
    w.windows = [stuck];
    const r = await run();
    expect(r.ok).toBe(false);
    expect(r.ms).toBeGreaterThanOrEqual(QUIT_LIMITS.closeMs);
    expect(r.ms).toBeLessThan(QUIT_LIMITS.closeMs + 500);
    expect(stuck.focused).toBe(1);
    expect(w.order).toEqual([]); // no send, no engine stop, tray untouched
    expect(w.flow.leaving).toBe(false);
    expect(w.flow.done).toBe(false);

    stuck.closesAfter = 0; // the user saved it
    expect((await run()).ok).toBe(true);
    expect(w.asked).toEqual([]);
  });

  it('a window that never closes cannot trap the user: the second quit offers a way out', async () => {
    w.windows = [new FakeWindow(w, 'a', null)];
    expect((await run()).ok).toBe(false);
    expect((await run()).ok).toBe(false); // "Keep Letterdock open"
    expect(w.asked).toEqual(['A message window is still open.']);
    w.answers = [true];
    expect((await run()).ok).toBe(true);
    expect(w.windows).toEqual([]);
  });

  it('a crashed window is closed without waiting', async () => {
    w.windows = [new FakeWindow(w, 'a', null, true)];
    const r = await run();
    expect(r).toMatchObject({ ok: true });
    expect(r.ms).toBeLessThan(100);
  });

  it('offline or scheduled mail: asks first; "Keep" changes nothing at all', async () => {
    w.windows = [new FakeWindow(w, 'a', 0)];
    w.info = async () => ({ scheduled: 1, waiting: 1, ready: 0 });
    expect((await run()).ok).toBe(false);
    expect(w.asked).toEqual(['You have a scheduled message and a message that is not sent yet.']);
    expect(w.windows).toHaveLength(1); // the message window was not touched
    expect(w.stays).toBe(1);
    w.answers = [true];
    expect((await run()).ok).toBe(true);
    expect(w.asked).toHaveLength(2); // asked again, but only once per quit
  });

  it('a message that does not get out in time is asked about once, and "Keep" keeps the app', async () => {
    w.info = async () => ({ scheduled: 0, waiting: 0, ready: 1 });
    w.sendNow = async () => ({ unsent: 1, failed: 0 });
    expect((await run()).ok).toBe(false);
    expect(w.asked).toEqual(['A message is not sent yet.']);
    expect(w.order).not.toContain('engine');
    expect(w.order.at(-1)).toBe('sending 0');
    w.answers = [true];
    expect((await run()).ok).toBe(true);
  });

  it('an update asks nothing about mail (Letterdock starts again), but a stuck window stops it every time', async () => {
    w.info = async () => ({ scheduled: 3, waiting: 2, ready: 1 });
    w.sendNow = async () => ({ unsent: 3, failed: 1 });
    w.windows = [new FakeWindow(w, 'a', null)];
    expect((await run('install')).ok).toBe(false);
    expect((await run('install')).ok).toBe(false);
    expect(w.order).toEqual([]);
    w.windows = [];
    expect((await run('install')).ok).toBe(true);
    expect(w.asked).toEqual([]);
  });

  it('an engine that hangs or fails cannot stop the quit', async () => {
    w.info = () => never();
    let r = await run();
    expect(r.ok).toBe(true);
    expect(r.ms).toBeLessThanOrEqual(2 * QUIT_LIMITS.infoMs + 100);

    w = new World();
    w.info = async () => ({ scheduled: 0, waiting: 0, ready: 1 });
    w.sendNow = () => never();
    w.shutdown = () => Promise.reject(new Error('gone'));
    r = await run();
    expect(r.ok).toBe(true);
    expect(r.ms).toBeLessThanOrEqual(QUIT_LIMITS.sendMs + 1500);
    expect(w.order.at(-1)).toBe('dispose');

    w = new World();
    w.info = () => Promise.reject(new Error('engine is restarting'));
    expect((await run()).ok).toBe(true);
  });

  it('an engine that never says anything: closed after about 10 s in all, and the engine still gets some time', async () => {
    let given = 0;
    w.info = () => never();
    w.shutdown = (ms) => ((given = ms), never());
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.ms + EXIT_MS).toBeLessThanOrEqual(10_500);
    expect(given).toBeGreaterThanOrEqual(QUIT_LIMITS.engineMinMs);
    expect(w.order.at(-1)).toBe('dispose');
  });

  it('... also when a save hangs as well', async () => {
    w.info = () => never();
    w.saves = () => new Promise((r) => setTimeout(r, 3000));
    w.shutdown = () => never();
    expect((await run()).ms + EXIT_MS).toBeLessThanOrEqual(14_000);
  });

  it('the limit does not run while a question is on the screen', async () => {
    let given = 0;
    w.info = async () => ({ scheduled: 1, waiting: 0, ready: 0 });
    w.answers = [true];
    w.think = 5 * 60_000;
    w.shutdown = async (ms) => void (given = ms);
    const r = await run('quit', 10 * 60_000);
    expect(r.ok).toBe(true);
    expect(r.ms).toBeGreaterThanOrEqual(5 * 60_000);
    expect(given).toBe(QUIT_LIMITS.engineMs);
  });

  it('the log says how long each step took', async () => {
    w.info = async () => ({ scheduled: 1, waiting: 0, ready: 1 });
    w.answers = [true];
    w.think = 4000;
    w.sendNow = () => new Promise((r) => setTimeout(() => r({ unsent: 0, failed: 0 }), 700));
    w.windows = [new FakeWindow(w, 'a', 500)];
    w.shutdown = () => new Promise((r) => setTimeout(r, 1200));
    await run();
    const line = w.logged.find((l) => l.text === 'closed; time of each step')!;
    expect(line.data).toMatchObject({ reason: 'quit', ms: { question: 4000, windows: 500, send: 700, engine: 1200 } });
  });

  it('a window that does not let the app go: the process ends all the same', async () => {
    let ended = 0;
    const said: string[] = [];
    exitSoon({ exit: () => void ended++, warn: (m) => void said.push(m) });
    await vi.advanceTimersByTimeAsync(EXIT_MS - 100);
    expect(ended).toBe(0);
    await vi.advanceTimersByTimeAsync(300);
    expect([ended, said.length]).toEqual([1, 1]);
  });

  it('a second quit while one runs joins it; a message window opened meanwhile is closed too', async () => {
    w.info = async () => ({ scheduled: 0, waiting: 0, ready: 1 });
    let late = true;
    w.sendNow = async () => {
      if (late) w.windows = [new FakeWindow(w, 'late', 0)];
      late = false;
      return { unsent: 0, failed: 0 };
    };
    const a = w.flow.run('quit');
    const b = w.flow.run('quit');
    expect(b).toBe(a);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await a).toBe(true);
    expect(w.order.filter((x) => x === 'engine')).toHaveLength(1);
    expect(w.order.indexOf('late closed')).toBeLessThan(w.order.indexOf('engine'));
    await expect(w.flow.run('quit')).resolves.toBe(true);
  });
});
