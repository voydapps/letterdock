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
