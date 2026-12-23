// "Open" on an attachment: what Letterdock does with this type of file, and the words of the question or
// warning. The decision is made here in main, from the real name on disk, whatever the window asked for.
import { basename } from 'node:path';
import { attachmentRisk, pretendedExtension, windowsExtension, worstRisk, type AttachmentRisk } from '../shared/attachmentTypes';
import { displayFileName, fileRisk } from '../shared/fileName';

export type AttachmentChoice = 'open' | 'save' | 'cancel';

export interface AttachmentDialog {
  type: 'warning' | 'question';
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  /** What each button does, in the order of `buttons`. */
  choices: AttachmentChoice[];
  defaultId: number;
  cancelId: number;
  noLink: true;
}

/** The worst of: the name in the message, the cleaned name, and the name the file has on disk right now. */
export function riskOfFile(filename: string, path: string): AttachmentRisk {
  return worstRisk(fileRisk(filename), attachmentRisk(basename(path)));
}

/** A long name is cut in the middle: its real ending always stays visible. */
function shortName(name: string): string {
  const n = [...displayFileName(name)];
  return n.length <= 80 ? n.join('') : `${n.slice(0, 45).join('')}…${n.slice(-30).join('')}`;
}

/** The question to show before opening, or null when the file may open at once. */
export function attachmentDialog(filename: string, path: string): AttachmentDialog | null {
  const risk = riskOfFile(filename, path);
  if (risk === 'open') return null;
  const name = shortName(filename);
  // The ending that made it risky: usually the one of the name, else the one on disk.
  const onDisk = basename(path);
  const named = attachmentRisk(filename) === risk ? filename : onDisk;
  const ext = displayFileName(windowsExtension(named)).slice(0, 20);
  const ofType = ext ? ` (.${ext})` : '';
  if (risk === 'warn') {
    const fake = pretendedExtension(named);
    return {
      type: 'warning',
      title: 'This file can be dangerous',
      message: `"${name}" can harm your PC.`,
      detail:
        (fake ? `The name looks like a .${fake} file, but it is really a .${ext} file.\n\n` : '') +
        `Letterdock does not open this type of file${ofType}. If you know the sender and you expected this file, ` +
        'you can save it and check it first.',
      buttons: ['Save as...', 'Cancel'],
      choices: ['save', 'cancel'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    };
  }
  return {
    type: 'question',
    title: 'Open this file?',
    message: `Do you want to open "${name}"?`,
    detail:
      (ext
        ? `Letterdock cannot tell if this type of file${ofType} is safe.`
        : 'This file has no type in its name, so Letterdock cannot tell if it is safe.') +
      ' Open it only if you know the sender and you expected this file.',
    buttons: ['Open', 'Save as...', 'Cancel'],
    choices: ['open', 'save', 'cancel'],
    defaultId: 1,
    cancelId: 2,
    noLink: true,
  };
}
