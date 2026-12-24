// Pure helpers of the message window (no Electron), so tests can import them.
import { emlErrorHashOf, type EmlErrorItem } from '../shared/emlErrors';

/** Hash value the viewer renderer reads: `#msg=<messageId>`. */
export function viewerHash(messageId: number): string {
  return `msg=${encodeURIComponent(String(messageId))}`;
}

/** Hash value of a message window for an opened .eml file: `#eml=<token>`. The path is never in the URL. */
export function emlHash(token: string): string {
  return `eml=${encodeURIComponent(token)}`;
}

/** Hash of the small error window (app started by files that could not be opened): `#emlerror=<code>&emlfile=<name>`, once per file. */
export function emlErrorHash(items: readonly EmlErrorItem[]): string {
  return emlErrorHashOf(items);
}
