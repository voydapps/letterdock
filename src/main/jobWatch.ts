// The windows wait for the last event of a job (`finished: true`). An engine that stops cannot send it any
// more, so main remembers the jobs it knows of and ends them itself. No Electron imports (tested directly).
import type { AppEvent, JobProgress } from '../shared/ipc';
import { makeError } from '../shared/errors';

export class JobWatch {
  private running = new Map<string, JobProgress>();

  /** A request goes to the engine: does it start a job? `job.cancel` names one too, but starts none. */
  request(channel: string, payload: unknown, answer: Promise<unknown>): void {
    const jobId = (payload as { jobId?: unknown } | null | undefined)?.jobId;
    if (typeof jobId !== 'string' || channel === 'job.cancel' || this.running.has(jobId)) return;
    const job: JobProgress = { jobId, done: 0, total: 0, failed: 0, finished: false };
    this.running.set(jobId, job);
    // Refused: no job, no events. (When the engine stops, `engineStopped` comes first.)
    answer.catch(() => this.running.get(jobId) === job && this.running.delete(jobId));
  }

  /** An event of the engine. */
  event(e: AppEvent): void {
    if (e.type !== 'job:progress') return;
    if (e.finished) this.running.delete(e.jobId);
    else if (this.running.has(e.jobId)) {
      this.running.set(e.jobId, { jobId: e.jobId, done: e.done, total: e.total, failed: e.failed, finished: false });
    }
  }

  /** The engine is gone. Returns the last events of its jobs. */
  engineStopped(): AppEvent[] {
    const out = [...this.running.values()].map(
      (p): AppEvent => ({
        type: 'job:progress',
        ...p,
        finished: true,
        error: makeError('INTERNAL', 'The mail engine stopped before this was done. Some messages were not changed. Try again.', {
          retryable: true,
        }),
      }),
    );
    this.running.clear();
    return out;
  }
}
