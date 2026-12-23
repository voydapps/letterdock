// Pure helpers for file names the user sees in a save dialog. No node / electron imports.

import { attachmentRisk, worstRisk, type AttachmentRisk } from './attachmentTypes';
import { replaceControlChars, stripInvisible } from './safety';

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\..*)?$/i;

/** A name that is safe as a Windows file name: no path parts, no reserved characters or names. */
export function safeFileStem(raw: string | null | undefined, fallback: string, maxLength = 120): string {
  let n = replaceControlChars(stripInvisible(raw ?? '').replace(/\s+/g, ' '), '_') // line breaks and tabs in a subject become one space
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();
  n = n.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!n) n = fallback;
  if (RESERVED.test(n)) n = '_' + n;
  if (n.length > maxLength) n = n.slice(0, maxLength).replace(/[. ]+$/, '');
  return n || fallback;
}

/** Default file name for "Save as .eml": the subject (cleaned), else "message". */
export function emlFileName(subject: string | null | undefined): string {
  return `${safeFileStem(subject, 'message', 100)}.eml`;
}

/**
 * An attachment name for the screen: no invisible characters, no text direction tricks, no line breaks, and
 * no long run of spaces that pushes the real ending out of view.
 */
export function displayFileName(name: string): string {
  return replaceControlChars(stripInvisible(name), ' ').replace(/\s+/g, ' ').trim();
}

const MAX_NAME = 120;

/** Make an attachment name safe to use as a Windows file name. */
export function safeFileName(name: string | null | undefined, fallback = 'attachment'): string {
  let n = replaceControlChars(stripInvisible(name ?? ''), '_')
    .replace(/\p{Cs}/gu, '_') // half of a surrogate pair
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  n = n.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  if (!n) n = fallback;
  if (RESERVED.test(n)) n = '_' + n;
  if (n.length > MAX_NAME) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : '';
    // Cutting must not leave half a character, or a dot or space at the end (Windows drops those).
    const stem = n.slice(0, MAX_NAME - ext.length).replace(/[\uD800-\uDBFF]$/, '');
    n = (stem + ext).replace(/[. ]+$/, '');
  }
  return n;
}

/**
 * How careful to be with an attachment: looks at the name in the mail AND at the name the file gets on disk
 * (cleaning and shortening a long name can change its ending). The worst answer counts.
 */
export function fileRisk(name: string): AttachmentRisk {
  return worstRisk(attachmentRisk(name), attachmentRisk(safeFileName(name)));
}
