// The small files that must not get lost (settings.json, secrets.bin): read, replace and put aside.
import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | null)?.code ?? '';

export const isMissing = (e: unknown): boolean => codeOf(e) === 'ENOENT';

/**
 * The file is there, but reading it failed (a virus scanner has it open, the drive has a problem). Its content may be
 * fine: it is neither damaged nor may it be overwritten. (A folder with that name is no file and never will be.)
 */
export const isUnreadable = (e: unknown): boolean => codeOf(e) !== '' && codeOf(e) !== 'EISDIR' && !isMissing(e);

const isLocked = (e: unknown): boolean => ['EBUSY', 'EPERM', 'EACCES'].includes(codeOf(e));

/** A lock is mostly gone after a moment: wait up to 250 ms for it. */
function patiently<T>(run: () => T): T {
  for (let i = 0; ; i++) {
    try {
      return run();
    } catch (e) {
      if (i >= 5 || !isLocked(e)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export const readAtOnce = (path: string): Buffer => fs.readFileSync(path);
export const readPatiently = (path: string): Buffer => patiently(() => fs.readFileSync(path));

/** The old file stays until the new one is complete and really on the disk (power cut, full disk). */
export function replaceFile(path: string, content: string | Buffer): void {
  fs.mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flush: true });
    patiently(() => fs.renameSync(tmp, path));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** So many damaged copies of one file are kept. */
const KEEP_DAMAGED = 2;

/** The older ones go: each can hold what the user typed, and nobody looks at the tenth. */
function dropOldDamaged(path: string): void {
  const name = basename(path);
  const ours = (f: string) => f.startsWith(name) && /^(\.\d+(-\d+)?)?\.corrupt$/.test(f.slice(name.length));
  const found = fs
    .readdirSync(dirname(path))
    .filter(ours)
    .map((f) => join(dirname(path), f))
    // (The time of the renaming. The first one has no time in its name.)
    .map((file) => ({ file, at: fs.statSync(file).ctimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { file } of found.slice(KEEP_DAMAGED)) fs.rmSync(file, { force: true });
}

/** Keep a file that cannot be read as <name>.corrupt. The one before it is kept too. */
export function putAside(path: string): void {
  let to = `${path}.corrupt`;
  for (let i = 0; fs.existsSync(to); i++) {
    to = `${path}.${new Date().toISOString().replace(/[^0-9]/g, '')}${i ? `-${i}` : ''}.corrupt`;
  }
  try {
    patiently(() => fs.renameSync(path, to));
  } catch (e) {
    if (!isMissing(e)) throw e;
    return;
  }
  try {
    dropOldDamaged(path);
  } catch {
    /* next time */
  }
}
