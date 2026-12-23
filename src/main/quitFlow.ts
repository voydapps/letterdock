// Everything that happens between "Quit" (or "Restart to update") and the end of the process, in order:
//   1. ask about mail that cannot leave while Letterdock is closed (not for an update: it starts again);
//   2. close the message windows; each saves its draft first. One that stays open cancels the quit;
//   3. send what still waits for its undo delay, within a short limit;
//   4. from here on there is no way back: hide the windows, shut the engine down, remove the tray icon.
// Until step 4 the app stays fully usable, and every "no" leads back to it. No step can hang: each has a
// limit, and what fails is skipped, so nobody gets stuck in an app that does not close.
// Without a question, a message window or mail that leaves, all of it takes about 10 s at most. What is not
// finished then is not lost: it is in the database, and the next start goes on from there.
import type { QuitInfo, SendNowResult } from '../shared/internal';
import { quitQuestion, stuckQuestion, unsentQuestion, type QuitQuestion } from './quitGuard';

/** A message window, as far as quitting is concerned. */
export interface QuitWindow {
  /** Asks it to close (it may save first, or refuse). */
  close(): void;
  /** Closes it without asking. */
  destroy(): void;
  /** Its page crashed: it cannot answer. */
  crashed(): boolean;
  focus(): void;
}

export interface QuitDeps {
  /** The message windows that are open now. */
  composeWindows(): QuitWindow[];
  /** Resolves when the saves that are under way have reached the database (it has its own limit). */
  waitForSaves(): Promise<void>;
  quitInfo(): Promise<QuitInfo>;
  sendNow(limitMs: number): Promise<SendNowResult>;
  /** Shows a question with "Keep Letterdock open" and "Quit anyway". True: quit. */
  ask(q: QuitQuestion): Promise<boolean>;
  /** The quit was cancelled: make sure the user sees the app. */
  stay(): void;
  /** `n` messages are being sent before the app closes; 0: that is over. */
  showSending(n: number): void;
  hideWindows(): void;
  /** Resolves when the engine process is finished, or ended after the limit. */
  shutdownEngine(limitMs: number): Promise<void>;
  /** Tray icon and taskbar badge. */
  dispose(): void;
  log: { info(o: object, m: string): void; warn(o: object, m: string): void };
}

export interface QuitLimits {
  infoMs: number;
  closeMs: number;
  sendMs: number;
  /** For the engine to finish. Less when it did not answer before (that time counts), but never below the minimum. */
  engineMs: number;
  engineMinMs: number;
}
export const QUIT_LIMITS: QuitLimits = { infoMs: 2000, closeMs: 15_000, sendMs: 10_000, engineMs: 8500, engineMinMs: 4500 };
/** All steps are done: the process may still wait this long for its windows. */
export const EXIT_MS = 1500;
const POLL_MS = 50;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Step = 'question' | 'windows' | 'saves' | 'info' | 'send' | 'engine';

/** The last step: `app.quit()` waits for every window, without a limit. */
export function exitSoon(d: { exit(): void; warn(m: string): void }): void {
  setTimeout(() => {
    d.warn('the app did not end by itself; ending it now');
    d.exit();
  }, EXIT_MS);
}

export class QuitFlow {
  private current: Promise<boolean> | null = null;
  private state: 'open' | 'leaving' | 'done' = 'open';
  /** The last quit was cancelled because a message window did not close. */
  private stuckBefore = false;
  /** How long each step of this quit took. */
  private ms: Partial<Record<Step, number>> = {};

  constructor(
    private readonly d: QuitDeps,
    private readonly limits: QuitLimits = QUIT_LIMITS,
  ) {}

  /** No way back any more: do not open new windows. */
  get leaving(): boolean {
    return this.state !== 'open';
  }

  /** Everything is done; the process may end. */
  get done(): boolean {
    return this.state === 'done';
  }

  /** Resolves true when the process may end, false when Letterdock stays open. A second call joins the first. */
  run(reason: 'quit' | 'install'): Promise<boolean> {
    if (this.done) return Promise.resolve(true);
    this.current ??= this.go(reason).finally(() => {
      this.current = null;
    });
    return this.current;
  }

  private async timed<T>(step: Step, fn: () => Promise<T>): Promise<T> {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      this.ms[step] = (this.ms[step] ?? 0) + Date.now() - t;
    }
  }

  private async go(reason: 'quit' | 'install'): Promise<boolean> {
    this.ms = {};
    const go = await this.prepare(reason).catch((e: unknown) => {
      this.d.log.warn({ err: String((e as Error)?.message ?? e) }, 'a step before closing failed; closing anyway');
      return true;
    });
    if (!go) {
      this.d.log.info({ reason, ms: this.ms }, 'closing was cancelled');
      return false;
    }
    this.state = 'leaving';
    // (Only the time that the user knows nothing about. A question can stay on the screen for hours.)
    const waited = (this.ms.info ?? 0) + (this.ms.saves ?? 0);
    const engineMs = Math.max(this.limits.engineMinMs, this.limits.engineMs - waited);
    const engine = () => this.timed('engine', () => this.within(this.d.shutdownEngine(engineMs), engineMs + 200));
    for (const step of [() => this.d.hideWindows(), engine, () => this.d.dispose()]) {
      try {
        await step();
      } catch (e) {
        this.d.log.warn({ err: String((e as Error)?.message ?? e) }, 'a step while closing failed');
      }
    }
    this.state = 'done';
    this.d.log.info({ reason, ms: this.ms }, 'closed; time of each step');
    return true;
  }

  /** Steps 1 to 3. False: stay open. */
  private async prepare(reason: 'quit' | 'install'): Promise<boolean> {
    const first = await this.timed('info', () => this.within(this.d.quitInfo(), this.limits.infoMs));
    if (reason === 'quit' && !(await this.agreed(quitQuestion(first)))) return false;
    for (;;) {
      if (!(await this.closeCompose(reason))) return false;
      await this.timed('saves', () => this.d.waitForSaves());
      if (!(await this.sendRest(reason, first?.waiting ?? 0))) return false;
      // A new message window (a mailto: link, the tray menu) while the last mail left: once more.
      if (this.d.composeWindows().length === 0) return true;
    }
  }

  private async agreed(q: QuitQuestion | null): Promise<boolean> {
    if (!q || (await this.asked(q))) return true;
    this.d.stay();
    return false;
  }

  private asked(q: QuitQuestion): Promise<boolean> {
    return this.timed('question', () => this.d.ask(q));
  }

  private async closeCompose(reason: 'quit' | 'install'): Promise<boolean> {
    for (const w of this.d.composeWindows()) {
      if (w.crashed()) w.destroy();
      else w.close();
    }
    const end = Date.now() + this.limits.closeMs;
    await this.timed('windows', async () => {
      while (this.d.composeWindows().length > 0 && Date.now() < end) await sleep(POLL_MS);
    });
    const left = this.d.composeWindows();
    if (left.length === 0) {
      this.stuckBefore = false;
      return true;
    }
    // The window says itself what is wrong (its draft could not be saved). Only when that happens a second
    // time in a row there is a way out without it, for a window that hangs.
    if (reason === 'quit' && this.stuckBefore && (await this.asked(stuckQuestion(left.length)))) {
      for (const w of this.d.composeWindows()) w.destroy();
      return true;
    }
    this.stuckBefore = true;
    left[0]!.focus();
    return false;
  }

  private async sendRest(reason: 'quit' | 'install', known: number): Promise<boolean> {
    const info = await this.timed('info', () => this.within(this.d.quitInfo(), this.limits.infoMs));
    if (!info || info.ready === 0) return true;
    this.d.showSending(info.ready);
    try {
      // The engine keeps the limit; the extra time is for an engine that hangs.
      const r = await this.timed('send', () => this.within(this.d.sendNow(this.limits.sendMs), this.limits.sendMs + 1000));
      return reason === 'install' || (await this.agreed(unsentQuestion(r, known)));
    } finally {
      this.d.showSending(0);
    }
  }

  /** The value, or null when it fails or takes too long. */
  private async within<T>(p: Promise<T>, ms: number): Promise<T | null> {
    let t: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((r) => {
      t = setTimeout(() => r(null), ms);
    });
    try {
      return await Promise.race([p, late]);
    } catch (e) {
      this.d.log.warn({ err: String((e as { message?: string })?.message ?? e) }, 'the engine did not answer while closing');
      return null;
    } finally {
      clearTimeout(t);
    }
  }
}
