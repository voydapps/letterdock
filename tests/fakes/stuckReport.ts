// When a test is about to run into its time limit, print what it is waiting for: the open `waitFor`s and
// other steps by name, the state of every engine and the last lines of every IMAP connection. Vitest itself
// only says "Test timed out". Costs nothing while tests pass (a few strings in memory).
import { clearTimeout as clearReal, setTimeout as setReal } from 'node:timers';

interface Step {
  name: string;
  since: number;
  /** What the step saw last (an error, a value). */
  last?: string;
}

const steps = new Set<Step>();
const sources = new Set<() => string>();

/** Names something the test waits for until the returned function is called. */
export function openStep(name: string): Step & { done(): void } {
  const s = { name, since: Date.now(), done: () => void steps.delete(s) };
  steps.add(s);
  return s;
}

/** Names a promise the test waits for. */
export async function step<T>(name: string, p: Promise<T>): Promise<T> {
  const s = openStep(name);
  try {
    return await p;
  } finally {
    s.done();
  }
}

/** Adds something to the report (an engine, a server). Returns a function that takes it away again. */
export function reportSource(fn: () => string): () => void {
  sources.add(fn);
  return () => void sources.delete(fn);
}

export function stuckReport(): string {
  const now = Date.now();
  const lines = [...steps].map((s) => `  - ${s.name} (${now - s.since} ms)${s.last ? `: ${s.last}` : ''}`);
  const more = [...sources].map((fn) => {
    try {
      return fn();
    } catch (e) {
      return `(no report: ${String(e)})`;
    }
  });
  return [`Waiting for:`, ...(lines.length ? lines : ['  - nothing that has a name']), ...more].join('\n');
}

/** Prints the report shortly before `limitMs` is over. Returns a function that calls it off. */
export function watchTest(name: string, limitMs: number, print: (text: string) => void = (t) => console.error(t)): () => void {
  steps.clear();
  if (!(limitMs > 0) || limitMs === Infinity) return () => undefined;
  const at = Math.max(limitMs - 1000, limitMs * 0.8);
  // The timers of Node itself: a test may have replaced the global ones by a fake clock.
  const t = setReal(() => print(`"${name}" is close to its time limit of ${limitMs} ms.\n${stuckReport()}`), at);
  t.unref();
  return () => clearReal(t);
}
