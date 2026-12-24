import { describe, expect, it } from 'vitest';
import { DISK_FULL_NOTICE, DiskFullNotice } from '../../src/main/diskNotice';
import { DISK_FULL_TEXT, toAppError } from '../../src/shared/errors';

const enospc = Object.assign(new Error("ENOSPC: no space left on device, open 'C:\\x'"), { code: 'ENOSPC' });

describe('a full disk', () => {
  it('has a clear text wherever a file could not be written', () => {
    expect(toAppError(enospc)).toMatchObject({ code: 'DB_ERROR', message: DISK_FULL_TEXT, retryable: true });
    expect(toAppError(new Error('something else'))).toMatchObject({ code: 'INTERNAL' });
  });

  it('is told once an hour, and only when somebody can see it', () => {
    let now = 0;
    const n = new DiskFullNotice(() => now);
    expect(n.next(false)).toBeNull(); // in the tray: the next failed sync with a window tells it
    expect(n.next(true)).toBe(DISK_FULL_NOTICE);
    now += 59 * 60_000;
    expect(n.next(true)).toBeNull();
    now += 2 * 60_000;
    expect(n.next(true)).toBe(DISK_FULL_NOTICE);
  });
});
