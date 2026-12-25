// The page's side of the channel with main (see shared/previewChannel.ts). There is nothing else: no Electron, no Node.
import type { PreviewCommand, SignalName } from '../../shared/previewChannel';

let last = 0;
let line: Promise<unknown> = Promise.resolve();

/** One after the other: main drops a signal that comes after a newer one. */
export function say(name: SignalName, value = ''): void {
  const path = `/signal/${++last}/${name}/${encodeURIComponent(value)}`;
  line = line.then(() => fetch(path)).catch(() => undefined);
}

/** Reads the commands until the preview is over. */
export async function listen(on: (c: PreviewCommand) => void): Promise<void> {
  const answer = await fetch('/commands');
  const reader = answer.body!.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (rest + value).split('\n');
    rest = lines.pop()!;
    for (const l of lines) on(JSON.parse(l) as PreviewCommand);
  }
}
