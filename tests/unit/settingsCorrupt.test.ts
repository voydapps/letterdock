import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SettingsStore } from '../../src/main/settings';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
function folder(content?: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ld-settings-'));
  dirs.push(dir);
  const path = join(dir, 'settings.json');
  if (content !== undefined) writeFileSync(path, content);
  return { dir, path };
}

describe('unreadable settings.json', () => {
  it.each([['cut off', '{"app": {"theme": "da'], ['zeros', '\0'.repeat(200)], ['null', 'null'], ['a list', '[1]'], ['empty', '']])(
    '%s: starts with the defaults and keeps the file',
    (_n, content) => {
      const { dir, path } = folder(content);
      const s = new SettingsStore(path);
      expect(s.loadError).not.toBeNull();
      expect(s.wasReset).toBe(true);
      expect(s.get()).toEqual(DEFAULT_SETTINGS);
      expect(readFileSync(`${path}.corrupt`, 'utf8')).toBe(content);
      s.set({ theme: 'dark' });
      expect(new SettingsStore(path).get().theme).toBe('dark');
      expect(readFileSync(`${path}.corrupt`, 'utf8')).toBe(content);
      expect(readdirSync(dir).sort()).toEqual(['settings.json', 'settings.json.corrupt']);
    },
  );

  it('a second broken file does not replace the first one that was kept', () => {
    const { dir, path } = folder('first');
    new SettingsStore(path);
    writeFileSync(path, 'second');
    new SettingsStore(path);
    expect(readFileSync(`${path}.corrupt`, 'utf8')).toBe('first');
    expect(readdirSync(dir).filter((f) => f.endsWith('.corrupt'))).toHaveLength(2);
  });

  it('a file that cannot be read at all is moved aside only when new settings are saved', () => {
    const { dir, path } = folder();
    mkdirSync(path); // reading a folder fails with an error that is not about the content
    const s = new SettingsStore(path);
    expect(s.loadError).not.toBeNull();
    expect(readdirSync(dir)).toEqual(['settings.json']);
    s.set({ theme: 'light' });
    expect(new SettingsStore(path).get().theme).toBe('light');
    expect(readdirSync(dir).sort()).toEqual(['settings.json', 'settings.json.corrupt']);
  });

  it('no file is a normal first start', () => {
    const { dir, path } = folder();
    expect(new SettingsStore(path)).toMatchObject({ loadError: null, wasReset: false });
    expect(readdirSync(dir)).toEqual([]);
  });
});

it('of many damaged files the two newest are kept, and nothing of another file goes', async () => {
  const { dir, path } = folder();
  writeFileSync(join(dir, 'secrets.bin.corrupt'), 'other');
  writeFileSync(join(dir, 'settings.json.old.corrupt.txt'), 'mine');
  for (let i = 1; i <= 5; i++) {
    writeFileSync(path, `{ damaged ${i}`);
    expect(new SettingsStore(path).wasReset).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
  }
  const kept = readdirSync(dir).filter((f) => /^settings\.json(\.\d+(-\d+)?)?\.corrupt$/.test(f)).map((f) => readFileSync(join(dir, f), 'utf8'));
  expect(kept.sort()).toEqual(['{ damaged 4', '{ damaged 5']);
  expect(readdirSync(dir)).toEqual(expect.arrayContaining(['secrets.bin.corrupt', 'settings.json.old.corrupt.txt']));
});
