// The first thing that runs in the preview page and in each of its workers: it takes away what they never need. (Always the
// first import.) A file that manages to run code of its own here can then not use it against the app.
//
// Why: some interfaces of the browser cost main time without any event that could be counted (viewHost.ts counts the
// others). Measured with a page that uses one in a loop for 3 seconds: `navigator.locks` and `caches` stopped main for
// more than a minute, most of it after the preview was closed. No switch and no header can turn these off, and a page
// that belongs to no origin (it has none of them) could not start its workers.
//
// takenAway.json: "global", "navigator" and "document" are these objects, "worker" is only for the workers, and the others
// are kinds of elements. What Chromium can switch off itself is switched off in viewHost.ts too: that also counts in a new
// frame, where all of this would be back. A page that makes a frame is ended (30 ms).
//
// What stays, and what it costs main at most (measured, a loop of 3 seconds each): a click on a button that sends a form
// up to 0.9 s (a page without the right to send forms costs the same); every other one that was tried less than 0.1 s, or
// main ends the page. After a real click of the user a script can still open the small window to choose a colour.
//
// The job `escape` in docs/test-desktop compares the real page and the real workers with this list and with
// tests/fixtures/previewKept.txt. A new version of Electron brings new names: the job prints them, and each one goes
// into one of the two lists. It compares what stands in the window, in `navigator` and in `document`, not the members of
// all the other interfaces: those in takenAway.json were found by reading.
import takenAway from './takenAway.json';

/** PDF.js starts two for a file. (A page that starts them in a loop stopped main for 4 seconds, and took 500 MB of it.) */
export const MAX_WORKERS = 4;

export function onlyAFew(real: typeof Worker, most: number): typeof Worker {
  let made = 0;
  const few = new Proxy(real, {
    construct(target, args: ConstructorParameters<typeof Worker>, self) {
      if (++made > most) throw new Error('too many workers');
      return Reflect.construct(target, args, self) as Worker;
    },
  });
  real.prototype.constructor = few; // (otherwise every worker leads back to the real one)
  return few;
}

const inWorker = !('document' in globalThis);

/** For our own menu "Copy". Nobody else in the page can reach it: a real click of the user is needed too (main.ts). */
export const copySelection: () => void = inWorker ? () => undefined : document.execCommand.bind(document, 'copy');

for (const [place, names] of Object.entries(takenAway)) {
  if (place === 'worker' && !inWorker) continue;
  const kind = (globalThis as unknown as Record<string, { prototype: object } | undefined>)[place]?.prototype;
  const start: object | undefined = place === 'global' || place === 'worker' ? globalThis : place === 'navigator' ? navigator : place === 'document' ? (inWorker ? undefined : document) : kind;
  // The name can stand in the object or in anything it inherits from.
  for (let o: object | null = start ?? null; o; o = Object.getPrototypeOf(o) as object | null) for (const name of names) Reflect.deleteProperty(o, name);
}
if (!inWorker) globalThis.Worker = onlyAFew(Worker, MAX_WORKERS);
