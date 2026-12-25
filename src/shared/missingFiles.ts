// Files that belong to a message and could not be attached to it (Forward, a draft that is opened again). The compose
// window shows this text, and "Send" is refused once with it, so that no message leaves without a file unnoticed.
import { displayFileName } from './fileName';
import type { MissingAttachment } from './ipc';

const WHY: Record<MissingAttachment['reason'], string> = {
  tooLarge: 'larger than 25 MB',
  offline: 'could not be downloaded',
  diskFull: 'the disk is full',
  unreadable: 'could not be read',
  gone: 'no longer available',
};
const MAX_LISTED = 5;
/** Stands after the names when "Send" is refused for them (the window knows the refusal by it). */
export const MISSING_HELP = ' Add what you need, or send again to leave it out.';

type Named = { filename: string | null };
const count = (attached: readonly Named[], filename: string | null): number => attached.filter((a) => a.filename === filename).length;

/** With how many attached files have the same name now (`have`): one more later, and the user has added it. */
export function withHave<T extends Named>(files: readonly T[], attached: readonly Named[]): (T & { have: number })[] {
  return files.map((f) => ({ ...f, have: count(attached, f.filename) }));
}

/** What is still missing: not what the user has added since. */
export function stillMissing<T extends Named & { have: number }>(files: readonly T[], attached: readonly Named[]): T[] {
  const added = new Map<string | null, number>();
  return files.filter((f) => {
    const left = added.get(f.filename) ?? count(attached, f.filename) - f.have;
    added.set(f.filename, left - 1);
    return left <= 0;
  });
}

function nameOf(f: MissingAttachment): string {
  if (f.filename === null) return f.original ? 'the attachments of the original message' : 'a file';
  const chars = [...displayFileName(f.filename)];
  // (the real ending always stays)
  return `"${chars.length <= 80 ? chars.join('') : `${chars.slice(0, 45).join('')}…${chars.slice(-30).join('')}`}"`;
}

/** Empty when nothing is missing. */
export function missingFilesText(files: readonly MissingAttachment[]): string {
  if (files.length === 0) return '';
  const list = files.slice(0, MAX_LISTED).map((f) => `${nameOf(f)} (${WHY[f.reason]})`);
  if (files.length > MAX_LISTED) list.push(`and ${files.length - MAX_LISTED} more`);
  return `Not attached: ${list.join(', ')}.`;
}
