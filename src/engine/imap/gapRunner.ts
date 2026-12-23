// When the check for missing mail (gapCheck.ts) runs: in the background, one folder after the other, Inbox
// first, after the normal sync, and never again and again.
import type { ImapFlow } from 'imapflow';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { changesWait, gapCheckDue, gapStep, newGapWork, takeFound, type GapAnswer, type GapWork } from './gapCheck';

/** Wait after the first sync, so that starting the app and reading come first. */
const START_DELAY_MS = 15_000;
const PAUSE_MS = 300;
// How long a folder is left alone after a check, as a multiple of START_DELAY_MS (so tests can be quick).
/** Something waited or changed meanwhile, or it was enough for one time: 2 minutes. The connection broke: 2, 4, 8, ... */
const LATER = 8;
/** Between two checks, whatever a sync says: 15 minutes. */
const SETTLED = 60;
/** The server refused, or did not answer: 1 hour, then 2, 4, ... up to a day. */
const FAILED = 240;
const FAILED_MAX = 24 * FAILED;
/** The connection was good for this long: 2 hours. A pause because it broke ends then. */
const CALM = 2 * FAILED;
/** A check that is put off again and again holds back the line about found mail for 1 hour at most. */
const HOLD = FAILED;
/** setTimeout runs at once when it should wait longer than this. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** Steps (of 50 mails) of one check of one folder at most. */
const MAX_STEPS = 10;

/** Adds up what all accounts found, so that the app shows one line and not one per folder. */
class FoundMail {
  private running = 0;
  private count = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly ctx: EngineContext) {}

  begin(): void {
    this.running++;
    clearTimeout(this.timer);
  }

  end(found: number): void {
    this.running--;
    this.count += found;
    if (this.running > 0 || this.count === 0) return;
    // Another account may start in a moment.
    this.timer = setTimeout(() => {
      this.ctx.hub.emit({ type: 'mail:found', count: this.count });
      this.count = 0;
    }, this.ctx.gapCheckDelayMs ?? START_DELAY_MS);
    this.timer.unref?.();
  }
}
const foundMail = new WeakMap<EngineContext, FoundMail>();
function foundMailOf(ctx: EngineContext): FoundMail {
  let f = foundMail.get(ctx);
  if (!f) foundMail.set(ctx, (f = new FoundMail(ctx)));
  return f;
}

export interface GapHost {
  /** The folders that are synced, Inbox first. */
  folders(): FolderRow[];
  days(): number;
  ready(): boolean;
  /** Run a step on a work connection, if nothing else works on the folder ('later' if something does). */
  step(folderId: number, fn: (c: ImapFlow) => Promise<GapAnswer>): Promise<GapAnswer>;
}

interface Pause {
  until: number;
  length: number;
  /** Because the connection broke. */
  broken: boolean;
}

/** Checks the folders of one account. */
export class GapRunner {
  private active = false;
  private running = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerAt = 0;
  // (Both stay when the connection is lost: one that comes and goes must not start the same check every time.)
  private pauses = new Map<number, Pause>();
  private failures = new Map<number, number>();
  /** Folders whose check goes on soon, and since when. Until then the user is not told what was found. */
  private putOff = new Map<number, number>();
  /** The last time that a connection broke. */
  private brokeAt = 0;

  constructor(
    private readonly ctx: EngineContext,
    private readonly host: GapHost,
  ) {}

  /** The account is online and its folders were synced. */
  start(): void {
    this.active = true;
    this.plan();
  }

  stop(): void {
    this.active = false;
    this.brokeAt = this.ctx.now();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A sync of this folder ended. */
  synced(folderId: number): void {
    const f = this.active ? this.ctx.folders.row(folderId) : null;
    const wait = f && this.waitOf(f);
    if (wait !== null) this.plan(Math.max(wait, this.base));
  }

  private get base(): number {
    return this.ctx.gapCheckDelayMs ?? START_DELAY_MS;
  }

  /** Null: this folder needs no check. Else the time until it may have one. */
  private waitOf(f: FolderRow): number | null {
    if (!gapCheckDue(this.ctx, f, this.host.days())) return null;
    const p = this.pauses.get(f.id);
    if (!p) return 0;
    const until = p.broken ? Math.min(p.until, this.brokeAt + CALM * this.base) : p.until;
    const left = Math.max(0, until - this.ctx.now());
    return left > p.length ? 0 : left; // (longer than the whole pause: the clock was set back)
  }

  private on(): boolean {
    return this.active && this.host.ready();
  }

  private plan(ms = this.base): void {
    if (this.running) this.again = true;
    const at = Date.now() + ms;
    if (!this.active || this.running || (this.timer && this.timerAt <= at)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, Math.min(ms, MAX_TIMEOUT_MS));
    this.timer.unref?.();
  }

  private async run(): Promise<void> {
    const all = foundMailOf(this.ctx);
    all.begin();
    this.running = true;
    this.again = false;
    let found = 0;
    try {
      for (const { id } of this.on() ? this.host.folders() : []) {
        const f = this.on() ? this.ctx.folders.row(id) : null;
        if (!f || this.waitOf(f) !== 0) continue;
        const work = newGapWork();
        const how = await this.check(f, work);
        if (how !== 'later' && how !== 'broken') this.putOff.delete(id);
        else if (!this.putOff.has(id)) this.putOff.set(id, this.ctx.now());
        if (how === 'broken') this.brokeAt = this.ctx.now();
        const length = this.pauseAfter(id, how) * this.base;
        this.pauses.set(id, { until: this.ctx.now() + length, length, broken: how === 'broken' });
      }
      const folders = this.host.folders();
      // (When the connection is gone, the next one goes on, and tells it then.)
      const holds = (f: FolderRow): boolean => {
        const since = this.putOff.get(f.id);
        return since !== undefined && Math.abs(this.ctx.now() - since) < HOLD * this.base && this.waitOf(f) !== null;
      };
      if (this.on() && !folders.some(holds)) {
        found = folders.reduce((sum, f) => sum + takeFound(this.ctx, f), 0);
      }
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'the check for missing mail stopped');
    } finally {
      this.running = false;
      all.end(found);
      if (this.again) this.plan();
      else if (this.on()) this.planNext();
    }
  }

  private pauseAfter(id: number, how: 'done' | 'later' | 'failed' | 'broken'): number {
    if (how === 'later') return LATER;
    const fails = how === 'done' ? 0 : (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, fails);
    return how === 'done' ? SETTLED : Math.min((how === 'broken' ? LATER : FAILED) * 2 ** (fails - 1), FAILED_MAX);
  }

  private planNext(): void {
    const waits = this.host.folders().map((f) => this.waitOf(f)).filter((w) => w !== null);
    if (waits.length > 0) this.plan(Math.max(this.base, Math.min(...waits)));
  }

  private async check(f: FolderRow, work: GapWork): Promise<'done' | 'later' | 'failed' | 'broken'> {
    let client: ImapFlow | null = null;
    try {
      for (let steps = 1; ; steps++) {
        if (!this.on() || changesWait(this.ctx, f)) return 'later';
        const how = await this.host.step(f.id, (c) => gapStep(this.ctx, (client = c), f.id, () => this.host.days(), work));
        if (how === 'later') return how;
        await new Promise<void>((r) => setTimeout(r, this.ctx.gapPauseMs ?? PAUSE_MS));
        if (how === 'done') return how;
        if (steps >= MAX_STEPS) {
          this.ctx.log.info(
            { accountId: f.account_id, folderId: f.id, role: f.role, fetched: work.fetched, left: work.todo?.length ?? 0 },
            'much mail was missing in a folder; going on in a few minutes',
          );
          return 'later';
        }
      }
    } catch (e) {
      if (!this.on() || (client as ImapFlow | null)?.usable === false) return 'broken';
      this.ctx.log.info(
        { accountId: f.account_id, folderId: f.id, fetched: work.fetched, err: String((e as Error)?.message ?? e) },
        'could not check a folder for missing mail; trying again later',
      );
      return 'failed';
    }
  }
}
