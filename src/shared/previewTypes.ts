// Which attachments can be shown inside Letterdock (DESIGN-SPEC 3.17.5) and the limits. The attachment chips and
// main use this same list. The name only decides if "Show" is offered: what the file really is, main reads from its
// first bytes (main/preview/fileCheck.ts).
import { fileRisk } from './fileName';
import { windowsExtension } from './attachmentTypes';

export type PreviewKind = 'pdf' | 'picture';

export const PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
export const PREVIEW_MAX_PIXELS = 50_000_000;

const KINDS: Readonly<Record<string, PreviewKind>> = {
  pdf: 'pdf',
  png: 'picture',
  jpg: 'picture',
  jpeg: 'picture',
  gif: 'picture',
  webp: 'picture',
};

/** What the name says it is, or null: this file has no preview. (Never SVG or HTML: they can hold scripts.) */
export function previewKind(filename: string | null | undefined): PreviewKind | null {
  if (!filename) return null;
  const ext = windowsExtension(filename);
  const kind = Object.hasOwn(KINDS, ext) ? KINDS[ext]! : null;
  return kind && fileRisk(filename) !== 'warn' ? kind : null;
}

export function canPreview(filename: string | null | undefined): boolean {
  return previewKind(filename) !== null;
}
