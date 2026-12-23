import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without types
import { releaseNotes } from '../../scripts/lib/changelog.mjs';

const md = [
  '# Changelog',
  '',
  '## 0.2.0 - 2026-02-01',
  '<!-- hero: Big news. -->',
  '### New',
  '- A thing.',
  '### Fixed',
  '- A bug.',
  '',
  '## 0.1.0 to 0.1.2 - 2026-01-01',
  '### Fixed',
  '- Old.',
].join('\r\n');

describe('release notes', () => {
  it('takes only the section of the version, without the hero line', () => {
    expect(releaseNotes(md, '0.2.0')).toBe('### New\n- A thing.\n\n### Fixed\n- A bug.\n');
    expect(releaseNotes(md, '0.1.2')).toBe('### Fixed\n- Old.\n');
  });

  it('fails for a version without a section', () => {
    expect(() => releaseNotes(md, '0.3.0')).toThrow(/no section/);
  });

  it('works for the current version of the real CHANGELOG.md', () => {
    const root = join(__dirname, '../..');
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
    expect(releaseNotes(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version)).toContain('- ');
  });
});
