// Writes the CHANGELOG.md section of the package.json version to a file (the release workflow uses it as the
// GitHub release text). Usage: node scripts/release-notes.mjs <out-file>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseNotes } from './lib/changelog.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2];
if (!out) throw new Error('usage: node scripts/release-notes.mjs <out-file>');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const notes = releaseNotes(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), version);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, notes);
console.log(notes);
