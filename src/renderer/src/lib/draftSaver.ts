// Saving a compose draft without ever losing text: one write at a time, an explicit result with the
// reason when it fails, and a way to stop waiting without giving up on the write.

export type SaveResult = { ok: true } | { ok: false; reason: string | null };

/** How long closing waits for a save before the "could not be saved" dialog appears. */
export const CLOSE_SAVE_TIMEOUT_MS = 10_000;

export interface DraftSaver {
  /** Writes the draft if it changed since the last good write. Joins a write that is already under way. */
  save: () => Promise<SaveResult>;
  /** True when what is on screen is what was last written. */
  isClean: () => boolean;
  /** Marks a state as already stored (a reopened draft). */
  markSaved: (snapshot: string) => void;
  /** Resolves when the write under way (if any) has ended. */
  idle: () => Promise<unknown>;
}

export function createDraftSaver(opts: {
  snapshot: () => string;
  write: () => Promise<{ savedAt: number }>;
  onSaved: (savedAt: number) => void;
  onFailed: (e: unknown) => string | null;
}): DraftSaver {
  let saved = '';
  let inflight: { snap: string; done: Promise<SaveResult> } | null = null;

  const save = (): Promise<SaveResult> => {
    const snap = opts.snapshot();
    if (inflight) {
      // A second write must never run beside the first: the older one could land last.
      return inflight.snap === snap ? inflight.done : inflight.done.then(save);
    }
    if (snap === saved) return Promise.resolve({ ok: true });
    const done = (async (): Promise<SaveResult> => {
      try {
        const r = await opts.write();
        saved = snap;
        opts.onSaved(r.savedAt);
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: opts.onFailed(e) };
      } finally {
        inflight = null;
      }
    })();
    inflight = { snap, done };
    return done;
  };

  return {
    save,
    isClean: () => inflight === null && opts.snapshot() === saved,
    idle: () => inflight?.done ?? Promise.resolve(),
    markSaved: (s) => {
      saved = s;
    },
  };
}

/** The result of `p`, or 'timeout'. `p` itself keeps running. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const h = setTimeout(() => resolve('timeout'), ms);
    p.then(
      (v) => {
        clearTimeout(h);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(h);
        reject(
          e instanceof Error
            ? e
            : new Error(String((e as { message?: unknown } | null)?.message ?? e)),
        );
      },
    );
  });
}
