import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';

export type Logger = pino.Logger;

const REDACT = [
  'password',
  'accessToken',
  'refreshToken',
  'authorization',
  '*.password',
  '*.accessToken',
  '*.refreshToken',
  '*.authorization',
  '*.secret',
];

export interface LogLimits {
  /** A log file that reaches this size is put aside and a new one is started. */
  maxBytes: number;
  /** How many old files stay (`name.log.1` is the newest). */
  keep: number;
}

/** Lines that wait while the file cannot be written; more than this is dropped. */
const MAX_WAITING_BYTES = 1024 * 1024;

const LIMITS: LogLimits = { maxBytes: 5 * 1024 * 1024, keep: 5 };

const sizeOf = (file: string): number => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** name.log -> name.log.1 -> name.log.2 ... Returns false when the file could not be renamed. */
function shiftFiles(file: string, keep: number): boolean {
  try {
    const oldest = `${file}.${keep}`;
    if (existsSync(oldest)) unlinkSync(oldest);
    for (let i = keep - 1; i >= 1; i--) {
      if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    }
    renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false; // for example a virus scanner holds the file: keep writing to it
  }
}

/**
 * A log file with a size limit that also works while the app runs for weeks (checked at the start and
 * on every line). The same code is in src/main/logger.ts: the two processes may not share files.
 */
export function createLogger(dir: string, name: string, verbose: boolean, limits: LogLimits = LIMITS): Logger {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.log`);
  let size = sizeOf(file);
  if (size >= limits.maxBytes && shiftFiles(file, limits.keep)) size = 0;
  let nextCheck = Math.max(limits.maxBytes, size + limits.maxBytes / 5);
  const dest = pino.destination({ dest: file, sync: false, maxLength: MAX_WAITING_BYTES });
  // A full disk: without this the error would end the program. The line waits, and goes out with a later one.
  dest.on('error', () => undefined);
  const write = dest.write.bind(dest);
  dest.write = (line: string) => {
    const ok = write(line);
    size += Buffer.byteLength(line);
    // `dest.file` is empty until the file is open for the first time; the next line tries again.
    if (size >= nextCheck && (dest as unknown as { file: string | null }).file) {
      // Windows allows renaming the open file. Lines that are still on their way go to the old file.
      if (shiftFiles(file, limits.keep)) {
        size = 0;
        nextCheck = limits.maxBytes;
        dest.reopen(file);
      } else {
        nextCheck = size + limits.maxBytes / 5;
      }
    }
    return ok;
  };
  return pino({ level: verbose ? 'debug' : 'info', redact: { paths: REDACT, censor: '[redacted]' } }, dest);
}

export function nullLogger(): Logger {
  return pino({ level: 'silent' });
}
