// The Windows "this file came from the internet" mark (Mark of the Web). It is a small hidden stream next to
// the file content. With it, Office opens a document in Protected View, SmartScreen checks a program, and
// Explorer passes the mark on to files unpacked from a zip. Shared by main and the engine, which give their own
// file writer (this folder has no node imports).

export const ZONE_STREAM = ':Zone.Identifier';
/** Zone 3 = Internet. Nothing about the sender or the message is stored in it. */
export const ZONE_TEXT = '[ZoneTransfer]\r\nZoneId=3\r\n';

/**
 * Marks a file that came out of an email. Never fails: a drive without streams (FAT, some network drives)
 * cannot hold the mark, and the file is still usable. Returns whether the mark was written.
 */
export async function markFromInternet(
  path: string,
  write: (path: string, text: string) => Promise<unknown>,
  isWindows: boolean,
): Promise<boolean> {
  // On other systems the colon is an ordinary character and this would make a second file.
  if (!isWindows) return false;
  try {
    await write(path + ZONE_STREAM, ZONE_TEXT);
    return true;
  } catch {
    return false;
  }
}
