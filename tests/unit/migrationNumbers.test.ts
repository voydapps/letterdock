// The list of migrations, checked against the .sql files. The app runs every migration whose number is higher
// than the one in the database, once. So a number that is used twice, left out, or listed under another number
// than its file would be skipped on some PCs, or stop the start. Typical cause: two branches that both added one.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, type Migration } from '../../src/engine/db/migrations';

const dir = join(__dirname, '..', '..', 'src', 'engine', 'db', 'migrations');
const text = (s: string) => s.replace(/\r\n/g, '\n');
const nnn = (n: number) => String(n).padStart(3, '0');

/** Everything that is wrong, in plain words. `files`: name -> content. */
function problems(files: Map<string, string>, list: Migration[]): string[] {
  const out: string[] = [];
  const byNumber = new Map<number, string[]>();
  for (const name of files.keys()) {
    const m = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name);
    if (!m) out.push(`${name}: the name must look like 022_what_it_does.sql`);
    else byNumber.set(Number(m[1]), [...(byNumber.get(Number(m[1])) ?? []), name]);
  }
  for (const [n, names] of byNumber) {
    if (names.length > 1) out.push(`${nnn(n)} is used by ${names.length} files (${names.join(', ')}): give the newer one the next free number`);
  }
  const versions = list.map((m) => m.version);
  const last = Math.max(0, ...versions, ...byNumber.keys());
  for (let n = 1; n <= last; n++) {
    const listed = list.filter((m) => m.version === n);
    const file = byNumber.get(n)?.[0];
    if (!file && listed.length === 0) out.push(`${nnn(n)} is missing: there is no file and no entry (is a branch not merged yet?)`);
    else if (!file) out.push(`${nnn(n)} is in index.ts, but there is no file with that number`);
    else if (listed.length === 0) out.push(`${file} is not in index.ts`);
    if (listed.length > 1) out.push(`${nnn(n)} is in index.ts ${listed.length} times`);
    if (file && listed.length === 1 && text(listed[0]!.sql) !== text(files.get(file)!)) {
      out.push(`${nnn(n)} in index.ts imports another file than ${file}`);
    }
  }
  if (versions.some((v, i) => i > 0 && v < versions[i - 1]!)) out.push('index.ts: the entries are not in order');
  return out;
}

describe('migration numbers', () => {
  it('are 001, 002, 003, ... without a gap or a double, and every file is in index.ts under its own number', () => {
    const files = new Map(
      readdirSync(dir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .map((f) => [f, readFileSync(join(dir, f), 'utf8')]),
    );
    expect(problems(files, MIGRATIONS)).toEqual([]);
  });

  it('the check finds every kind of mistake and says what is wrong', () => {
    const files = (...names: string[]) => new Map(names.map((n) => [n, n]));
    const list = (...l: [number, string][]) => l.map(([version, sql]) => ({ version, sql }));
    const good = files('001_a.sql', '002_b.sql');
    expect(problems(good, list([1, '001_a.sql'], [2, '002_b.sql']))).toEqual([]);
    expect(problems(files('001_a.sql', '003_c.sql'), list([1, '001_a.sql'], [3, '003_c.sql']))).toEqual([
      '002 is missing: there is no file and no entry (is a branch not merged yet?)',
    ]);
    expect(problems(files('001_a.sql', '002_b.sql', '002_c.sql'), list([1, '001_a.sql'], [2, '002_b.sql'], [2, '002_c.sql']))).toEqual([
      '002 is used by 2 files (002_b.sql, 002_c.sql): give the newer one the next free number',
      '002 is in index.ts 2 times',
    ]);
    expect(problems(good, list([1, '001_a.sql']))).toEqual(['002_b.sql is not in index.ts']);
    expect(problems(files('001_a.sql'), list([1, '001_a.sql'], [2, 'x']))).toEqual(['002 is in index.ts, but there is no file with that number']);
    expect(problems(good, list([1, '002_b.sql'], [2, '002_b.sql']))).toEqual(['001 in index.ts imports another file than 001_a.sql']);
    expect(problems(good, list([2, '002_b.sql'], [1, '001_a.sql']))).toEqual(['index.ts: the entries are not in order']);
    expect(problems(files('1_a.sql'), [])).toEqual(['1_a.sql: the name must look like 022_what_it_does.sql']);
  });
});
