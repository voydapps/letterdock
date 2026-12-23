// The engine process: hang watchdog, slow start, and what happens when the database cannot be used.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbProblem, DbRecovery } from '../../src/shared/internal';
import { AppException } from '../../src/shared/errors';
import type { DbDecision as Decision } from '../../src/main/engineHost';
import type { WireMessage } from '../../src/shared/rpcPeer';
import { nullLogger } from '../../src/engine/logger';

/** A stand-in for the engine process. `mode` says how it behaves. */
class FakeChild extends EventEmitter {
  static all: FakeChild[] = [];
  static script: ((c: FakeChild, ch: string, payload: unknown) => unknown)[] = [];
  pings = 0;
  answersPing = true;
  killed = false;
  init: { recovery?: DbRecovery } | null = null;
  private readonly run = FakeChild.script[FakeChild.all.length] ?? (() => ({}));
  constructor() {
    super();
    FakeChild.all.push(this);
  }
  postMessage(m: WireMessage): void {
    if (m.t !== 'req') return;
    if (m.ch === 'engine.ping') {
      this.pings++;
      if (this.answersPing) this.reply(m.id, undefined);
      return;
    }
    if (m.ch === 'engine.init') this.init = m.p as never;
    void Promise.resolve()
      .then(() => this.run(this, m.ch, m.p))
      .then(
        (v) => this.reply(m.id, v),
        (e: AppException) => this.emit('message', { t: 'res', id: m.id, ok: false, e: e.appError }),
      );
  }
  reply(id: number, v: unknown): void {
    if (!this.killed) queueMicrotask(() => this.emit('message', { t: 'res', id, ok: true, v }));
  }
  ask(ch: string, p: unknown): void {
    this.emit('message', { t: 'req', id: 1, ch, p });
  }
  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit('exit', 1));
    return true;
  }
}

vi.mock('electron', () => ({ utilityProcess: { fork: () => new FakeChild() } }));
const { STILL_PREPARING } = await import('../../src/shared/errors');
const { EngineHost, SLOW_START_MS } = await import('../../src/main/engineHost');

const events: string[] = [];
const problems: { p: DbProblem; running: boolean }[] = [];
let answer: Decision = { action: 'quit' };
/** Instead of `answer`: a question that stays on screen. */
let ask: (() => Promise<Decision>) | null = null;
let host: InstanceType<typeof EngineHost>;
const fatal = vi.fn();
const slowStart = vi.fn();
const repaired = vi.fn();

function start(): void {
  host = new EngineHost({
    entry: 'x',
    buildInit: () => ({ dataDir: 'd', appVersion: '1', settings: {} }) as never,
    onEvent: (e) => events.push(e.type),
    handleEngineRequest: async () => undefined,
    onFatal: fatal,
    onDbProblem: async (p, running) => {
      problems.push({ p, running });
      return ask ? ask() : answer;
    },
    onSlowStart: slowStart,
    onRepaired: repaired,
    watchdog: true,
    log: nullLogger(),
  });
  host.start();
}
const dbError = (kind: string) => () => {
  throw new AppException('DB_ERROR', 'x', { details: JSON.stringify({ kind, detail: 'why', backupAt: null }) });
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  FakeChild.all = [];
  FakeChild.script = [];
  events.length = 0;
  problems.length = 0;
  answer = { action: 'quit' };
  ask = null;
  fatal.mockReset();
  slowStart.mockReset();
  repaired.mockReset();
});
afterEach(async () => {
  void host.shutdown(0);
  await vi.advanceTimersByTimeAsync(10);
  vi.useRealTimers();
});

describe('watchdog', () => {
  it('restarts an engine that does not answer for a minute, and only then', async () => {
    start();
    await pass(10 * 60_000);
    expect(FakeChild.all).toHaveLength(1);
    expect(FakeChild.all[0]!.pings).toBeGreaterThan(50);
    FakeChild.all[0]!.answersPing = false;
    await pass(55_000);
    expect(FakeChild.all[0]!.killed).toBe(false);
    await pass(20_000);
    expect(FakeChild.all[0]!.killed).toBe(true);
    expect(FakeChild.all).toHaveLength(2);
    expect(events).toEqual(['engine:restarted']);
    await pass(5 * 60_000); // the new one is fine
    expect(FakeChild.all).toHaveLength(2);
  });

  it('sleep does not count', async () => {
    start();
    await pass(20_000);
    const c = FakeChild.all[0]!;
    c.answersPing = false;
    for (let i = 0; i < 5; i++) {
      await pass(40_000);
      vi.setSystemTime(Date.now() + 8 * 3_600_000); // the PC slept; timers stood still
    }
    expect(c.killed).toBe(false);
    host.resumed();
    await pass(50_000);
    expect(c.killed).toBe(false);
    c.answersPing = true;
  });

  it('announced long work gets much more time', async () => {
    start();
    await pass(12_000);
    const c = FakeChild.all[0]!;
    c.ask('engine.longTask', { running: true, label: 'remove account' });
    c.answersPing = false;
    await pass(15 * 60_000);
    expect(c.killed).toBe(false);
    c.ask('engine.longTask', { running: false, label: 'remove account' });
    await pass(70_000);
    expect(c.killed).toBe(true);
  });

  it('does nothing after stop()', async () => {
    start();
    await pass(10_000);
    FakeChild.all[0]!.answersPing = false;
    void host.shutdown(0);
    await pass(10 * 60_000);
    expect(FakeChild.all).toHaveLength(1);
  });
});

describe('closing', () => {
  it('no restart while the app closes, also when the engine hangs or is slow to finish', async () => {
    FakeChild.script = [(_c, ch) => (ch === 'engine.shutdown' ? new Promise(() => undefined) : {})];
    start();
    await pass(10_000);
    const c = FakeChild.all[0]!;
    c.answersPing = false;
    await pass(55_000); // nearly a minute of silence, then the user quits
    void host.shutdown(30_000);
    await pass(29_000);
    expect(c.killed).toBe(false); // it gets its time
    await pass(10 * 60_000);
    expect(c.killed).toBe(true);
    expect(FakeChild.all).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('quitting during a very long start opens no dialog and starts nothing', async () => {
    FakeChild.script = [() => new Promise(() => undefined)];
    start();
    await pass(10_000);
    void host.shutdown(3000);
    await pass(10 * 60_000);
    expect(slowStart).not.toHaveBeenCalled();
    expect(problems).toEqual([]);
    expect(FakeChild.all).toHaveLength(1);
  });

  it('a repair of a running engine lets it finish its work first', async () => {
    const asked: string[] = [];
    FakeChild.script = [(_c, ch) => { asked.push(ch); return {}; }];
    answer = { action: 'recover', recovery: 'repair' };
    start();
    await pass(100);
    FakeChild.all[0]!.ask('engine.dbProblem', { kind: 'corrupt', detail: 'x' });
    await pass(100);
    expect(asked).toEqual(['engine.init', 'engine.shutdown']);
    expect(FakeChild.all).toHaveLength(2);
  });
});

describe('start', () => {
  it('a very slow start (big update) is not cut off; requests fail meanwhile and work afterwards', async () => {
    let finish!: () => void;
    FakeChild.script = [(_c, ch) => (ch === 'engine.init' ? new Promise<object>((r) => (finish = () => r({}))) : 'pong')];
    start();
    const early = host.request('x').catch((e: unknown) => e);
    await pass(SLOW_START_MS + 1000);
    expect(await early).toMatchObject({ retryable: true, details: STILL_PREPARING }); // (the window says it calmly)
    expect(slowStart).toHaveBeenCalledTimes(1);
    const done = slowStart.mock.calls[0]![0] as AbortSignal;
    await pass(20 * 60_000);
    expect(FakeChild.all[0]!.killed).toBe(false);
    expect(done.aborted).toBe(false);
    finish();
    await pass(10);
    expect(done.aborted).toBe(true); // closes the dialog
    expect(events).toEqual(['engine:restarted']); // the windows load their content now
    await expect(host.request('x')).resolves.toBe('pong');
  });

  it('a damaged database: asks, starts again with the repair, and tells what was kept', async () => {
    const summary = { movedTo: 'x', backupAt: null, accounts: 1, rules: 0, scheduled: 0, drafts: 0, outbox: 0, marked: 0, looseFiles: 0, looseDir: null };
    FakeChild.script = [dbError('corrupt'), () => ({ repaired: summary })];
    answer = { action: 'recover', recovery: 'repair' };
    start();
    await pass(100);
    expect(problems).toEqual([{ p: { kind: 'corrupt', detail: 'why', backupAt: null }, running: false }]);
    expect(FakeChild.all).toHaveLength(2);
    expect(FakeChild.all[0]!.killed).toBe(true);
    expect(FakeChild.all[1]!.init!.recovery).toBe('repair');
    expect(repaired).toHaveBeenCalledWith(summary);
    expect(events).toEqual(['engine:restarted']);
  });

  it('"Quit" starts nothing more, and requests fail at once (the quit question must not wait)', async () => {
    FakeChild.script = [dbError('full')];
    start();
    await pass(60_000);
    expect(FakeChild.all).toHaveLength(1);
    await expect(host.request('scheduled.nextDue')).rejects.toMatchObject({ retryable: true });
  });

  it('an engine that dies again and again while it starts ends in the question, not in a dead app', async () => {
    FakeChild.script = Array.from({ length: 6 }, () => (c: FakeChild) => {
      c.kill();
      return new Promise(() => undefined);
    });
    answer = { action: 'recover', recovery: 'repair' };
    start();
    await pass(5 * 60_000);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.p.kind).toBe('other');
    expect(fatal).not.toHaveBeenCalled();
    expect(FakeChild.all[6]!.init!.recovery).toBe('repair');
  });

  it('damage found while running: "Later" changes nothing, "Repair now" restarts', async () => {
    answer = { action: 'later' };
    start();
    await pass(100);
    FakeChild.all[0]!.ask('engine.dbProblem', { kind: 'corrupt', detail: 'page 3' });
    await pass(100);
    expect(problems[0]).toMatchObject({ running: true });
    expect(FakeChild.all).toHaveLength(1);
    answer = { action: 'recover', recovery: 'repair' };
    FakeChild.all[0]!.ask('engine.dbProblem', { kind: 'corrupt', detail: 'page 3' });
    await pass(100);
    expect(FakeChild.all).toHaveLength(2);
    expect(FakeChild.all[1]!.init!.recovery).toBe('repair');
  });

  it('the engine dies while the question is on screen: after "Later" the user is asked again, not left without an engine', async () => {
    let choose!: (d: Decision) => void;
    ask = () => new Promise((r) => (choose = r));
    FakeChild.script = [() => ({}), dbError('corrupt')];
    start();
    await pass(100);
    FakeChild.all[0]!.ask('engine.dbProblem', { kind: 'corrupt', detail: 'page 3' });
    await pass(100);
    FakeChild.all[0]!.kill();
    await pass(5000); // the restarted engine cannot open the database
    expect(FakeChild.all).toHaveLength(2);
    expect(problems).toHaveLength(1);
    ask = null;
    answer = { action: 'recover', recovery: 'repair' };
    choose({ action: 'later' });
    await pass(100);
    expect(problems).toHaveLength(2);
    expect(problems[1]).toMatchObject({ running: false, p: { kind: 'corrupt', detail: 'why' } });
    expect(FakeChild.all[2]!.init!.recovery).toBe('repair');
  });

  it('"Later" with an engine that is up again asks nothing more', async () => {
    let choose!: (d: Decision) => void;
    ask = () => new Promise((r) => (choose = r));
    start();
    await pass(100);
    FakeChild.all[0]!.ask('engine.dbProblem', { kind: 'corrupt', detail: 'page 3' });
    await pass(100);
    FakeChild.all[0]!.kill();
    await pass(5000);
    FakeChild.all[1]!.ask('engine.dbProblem', { kind: 'corrupt', detail: 'page 3' });
    await pass(100);
    choose({ action: 'later' });
    await pass(100);
    expect(problems).toHaveLength(1);
    expect(FakeChild.all).toHaveLength(2);
  });
});
