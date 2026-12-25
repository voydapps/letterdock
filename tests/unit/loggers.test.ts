// The log files are limited in size while the app runs (real files: Windows must allow the rename).
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger as engineLogger } from '../../src/engine/logger';
import { createLogger as mainLogger } from '../../src/main/logger';
import { SettingsStore } from '../../src/main/settings';
import { waitFor } from '../fakes/engineHarness';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ld-log-'));
});
afterEach(async () => {
  // Files may still be open for a moment.
  await waitFor('temp folder removed', () => {
    rmSync(dir, { recursive: true, force: true });
    return !existsSync(dir);
  });
});

const numbers = (file: string) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as { n: number }).n);

describe.each([
  ['engine', engineLogger],
  ['main', mainLogger],
])('%s log', (name, createLogger) => {
  it('starts a new file at the size limit while running, keeps some old ones and loses no line', async () => {
    const log = createLogger(dir, name, false, { maxBytes: 4000, keep: 50 });
    const total = 300;
    const files = () => readdirSync(dir).map((f) => join(dir, f));
    for (let n = 0; n < total; n++) {
      log.info({ n }, 'a line of the log that is not very long');
      // Lines that wait in memory when a new file is started go into that one, and are not counted for its size (up to
      // 1 MB, see logger.ts). So wait for the disk every few lines: on a slow one a file would get bigger than below.
      if (n % 10 === 0) await waitFor('lines written', () => files().flatMap(numbers).length === n + 1);
    }
    await waitFor('all lines written', () => files().flatMap(numbers).length === total);
    expect(files().length).toBeGreaterThan(3);
    expect(files().flatMap(numbers).sort((a, b) => a - b)).toEqual(Array.from({ length: total }, (_, i) => i));
    for (const f of files()) expect(statSync(f).size).toBeLessThan(8000);
    log.flush();
  });

  it('never keeps more than the allowed number of old files', async () => {
    const log = createLogger(dir, name, false, { maxBytes: 1000, keep: 2 });
    for (let n = 0; n < 100; n++) {
      log.info({ n }, 'a line of the log that is not very long');
      // Wait for the disk, so that a new file is open before the next one is due (see the test above).
      if (n % 5 === 0) await waitFor('line written', () => readdirSync(dir).some((f) => numbers(join(dir, f)).includes(n)));
    }
    await waitFor('last line written', () => readdirSync(dir).some((f) => numbers(join(dir, f)).includes(99)));
    expect(readdirSync(dir).sort()).toEqual([`${name}.log`, `${name}.log.1`, `${name}.log.2`]);
  });

  it('a full disk does not end the program, and the lines come when there is room again', async () => {
    const log = createLogger(dir, name, false);
    const file = join(dir, `${name}.log`);
    log.info({ n: 1 }, 'before');
    await waitFor('first line', () => existsSync(file) && numbers(file).length === 1);
    let failed = 0;
    const full = vi.spyOn(fs, 'write').mockImplementation(((...args: unknown[]) => {
      failed++;
      const done = args.at(-1) as (e: Error) => void;
      setImmediate(() => done(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })));
    }) as never);
    try {
      log.info({ n: 2 }, 'the disk is full'); // (without care this is an uncaught error, and vitest fails)
      await waitFor('tried', () => failed > 0);
      await new Promise((r) => setTimeout(r, 30));
      log.info({ n: 3 }, 'still full');
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      full.mockRestore();
    }
    log.info({ n: 4 }, 'there is room again');
    await waitFor('all lines', () => numbers(file).length === 4);
    expect(numbers(file)).toEqual([1, 2, 3, 4]);
  });

  it('puts a file that is already too big aside at the start', async () => {
    writeFileSync(join(dir, `${name}.log`), 'x'.repeat(2000));
    const log = createLogger(dir, name, false, { maxBytes: 1000, keep: 2 });
    log.info({ n: 1 }, 'first');
    await waitFor('written', () => existsSync(join(dir, `${name}.log`)) && numbers(join(dir, `${name}.log`)).length === 1);
    expect(statSync(join(dir, `${name}.log.1`)).size).toBe(2000);
  });
});

describe('settings file', () => {
  it('says why it could not be read, but a first run is not a problem', () => {
    const path = join(dir, 'settings.json');
    expect(new SettingsStore(path).loadError).toBeNull();
    writeFileSync(path, '{ broken');
    expect(new SettingsStore(path).loadError).toMatch(/JSON/);
  });
});
