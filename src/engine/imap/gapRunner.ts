// When the check for missing mail (gapCheck.ts) runs: in the background, one folder after the other, Inbox
// first, after the normal sync, and never again and again.
import type { ImapFlow } from 'imapflow';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { changesWait, gapCheckDue, gapStep, newGapWork, type GapAnswer, type GapWork } from './gapCheck';

/** Wait after the first sync, so that starting the app and reading come first. */
const START_DELAY_MS = 15_000;
const PAUSE_MS = 300;
/** Something waited, or changed meanwhile. */
const LATER_MS = 2 * 60_000;
/** The server refused, or did not answer. */
const FAILED_MS = 60 * 60_000;
/** Between two checks of a folder, whatever a sync says. */
const SETTLED_MS = 15 * 60_000;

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

/** Checks the folders of one account. */
export class GapRunner {
  private active = false;
  private running = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private notBefore = new Map<number, number>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly host: GapHost,
  ) {}

  /** The account is online and its folders were synced. */
  start(): void {
    this.active = true;
    this.notBefore.clear();
    this.plan();
  }

  stop(): void {
    this.active = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A sync of this folder ended. */
  synced(folderId: number): void {
    const f = this.active ? this.ctx.folders.row(folderId) : null;
    if (f && this.due(f)) this.plan();
  }

  private due(f: FolderRow): boolean {
    return (this.notBefore.get(f.id) ?? 0) <= this.ctx.now() && gapCheckDue(this.ctx, f, this.host.days());
  }

  private on(): boolean {
    return this.active && this.host.ready();
  }

  private plan(ms = this.ctx.gapCheckDelayMs ?? START_DELAY_MS): void {
    if (this.running) this.again = true;
    if (!this.active || this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, ms);
    this.timer.unref?.();
  }

  private async run(): Promise<void> {
    const all = foundMailOf(this.ctx);
    all.begin();
    this.running = true;
    this.again = false;
    let found = 0;
    let later = false;
    try {
      for (const { id } of this.on() ? this.host.folders() : []) {
        const f = this.on() ? this.ctx.folders.row(id) : null;
        if (!f || !this.due(f)) continue;
        const work = newGapWork();
        const how = await this.check(f, work);
        found += work.found;
        if (how === 'later') later = true;
        else this.notBefore.set(id, this.ctx.now() + (how === 'done' ? SETTLED_MS : FAILED_MS));
      }
    } catch (e) {
      this.ctx.log.warn({ err: String((e as Error)?.message ?? e) }, 'the check for missing mail stopped');
    } finally {
      this.running = false;
      all.end(found);
      if (this.again) this.plan();
      else if (later) this.plan(LATER_MS);
    }
  }

  private async check(f: FolderRow, work: GapWork): Promise<'done' | 'later' | 'failed'> {
    try {
      for (;;) {
        if (!this.on() || changesWait(this.ctx, f)) return 'later';
        const how = await this.host.step(f.id, (c) => gapStep(this.ctx, c, f.id, () => this.host.days(), work));
        if (how === 'later') return how;
        await new Promise<void>((r) => setTimeout(r, this.ctx.gapPauseMs ?? PAUSE_MS));
        if (how === 'done') return how;
      }
    } catch (e) {
      if (!this.on()) return 'later'; // the next connection starts again
      this.ctx.log.info(
        { accountId: f.account_id, folderId: f.id, fetched: work.fetched, err: String((e as Error)?.message ?? e) },
        'could not check a folder for missing mail; trying again later',
      );
      return 'failed';
    }
  }
}
