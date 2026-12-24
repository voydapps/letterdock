// The small files that must not get lost (settings.json, secrets.bin): read, replace and put aside.
import fs from 'node:fs';
import { dirname } from 'node:path';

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

/** Keep a file that cannot be read as <name>.corrupt. An older one is not overwritten. */
export function putAside(path: string): void {
  let to = `${path}.corrupt`;
  for (let i = 0; fs.existsSync(to); i++) {
    to = `${path}.${new Date().toISOString().replace(/[^0-9]/g, '')}${i ? `-${i}` : ''}.corrupt`;
  }
  try {
    patiently(() => fs.renameSync(path, to));
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}
