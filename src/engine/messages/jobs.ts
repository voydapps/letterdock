// Work that takes a while (a whole folder moved, a clean-up, a search on the servers): one job after the
// other, with progress events and a Stop. Jobs that mostly wait for a server run next to them. Whatever happens in a job, its last event says `finished`.
import type { JobProgress } from '../../shared/ipc';
import { AppException, toAppError } from '../../shared/errors';
import type { EngineContext } from '../context';

export type JobEnd = Omit<JobProgress, 'jobId' | 'finished'>;

export interface JobControl {
  /** "Stop" was pressed (or the engine closes): end between two parts. */
  readonly cancelled: boolean;
  progress(p: { done: number; total: number; failed?: number }): void;
}

export class Jobs {
  private active = new Map<string, { cancelled: boolean }>();
  private lane: Promise<unknown> = Promise.resolve();
  private apart = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(private readonly ctx: EngineContext) {}

  /**
   * Queue a job. Throws only for a job id that is in use; every other problem arrives as its last event.
   * `apart`: a job that mostly waits for servers runs next to the others.
   */
  start(jobId: string, work: (ctl: JobControl) => Promise<JobEnd>, opts: { apart?: boolean } = {}): Promise<JobEnd> {
    if (this.active.has(jobId)) throw new AppException('INVALID_INPUT', 'This job is running already.');
    const state = { cancelled: this.stopped };
    this.active.set(jobId, state);
    let last = { done: 0, total: 0, failed: 0 };
    const ctl: JobControl = {
      get cancelled() {
        return state.cancelled;
      },
      progress: (p) => {
        last = { ...last, ...p };
        this.ctx.hub.emit({ type: 'job:progress', jobId, ...last, finished: false });
      },
    };
    const run = async (): Promise<JobEnd> => {
      let end: JobEnd;
      try {
        end = await work(ctl);
      } catch (e) {
        const error = toAppError(e);
        this.ctx.log.warn({ code: error.code, err: error.details ?? error.message }, 'a job failed');
        end = { ...last, error };
      }
      this.active.delete(jobId);
      this.ctx.hub.emit({ type: 'job:progress', jobId, ...end, finished: true });
      return end;
    };
    if (opts.apart) {
      const mine = run();
      this.apart.add(mine);
      void mine.finally(() => this.apart.delete(mine));
      return mine;
    }
    const mine = this.lane.then(run);
    this.lane = mine;
    return mine;
  }

  cancel(jobId: string): void {
    const j = this.active.get(jobId);
    if (j) j.cancelled = true;
  }

  /** The engine closes: end every job after the part it is at. */
  stop(): void {
    this.stopped = true;
    for (const j of this.active.values()) j.cancelled = true;
  }

  async drain(): Promise<void> {
    await Promise.all([this.lane, ...this.apart]);
  }
}
