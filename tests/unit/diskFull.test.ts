import { describe, expect, it, vi } from 'vitest';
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

  it('goes away by itself when there is space again, and is told at once when the disk is full once more', async () => {
    vi.useFakeTimers();
    const n = new DiskFullNotice(() => 0);
    expect(n.next(true)).toBe(DISK_FULL_NOTICE);
    let free = 1024;
    const gone = vi.fn();
    n.watch(async () => free, gone);
    n.watch(async () => free, gone);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(gone).not.toHaveBeenCalled();
    free = 1024 ** 3;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(n.next(true)).toBe(DISK_FULL_NOTICE);
    vi.useRealTimers();
  });

  it('goes away when new mail was saved again, also with little space', async () => {
    vi.useFakeTimers();
    let now = 0;
    const n = new DiskFullNotice(() => now);
    const gone = vi.fn();
    n.saved(); // nothing was told: nothing happens
    expect(n.next(true)).toBe(DISK_FULL_NOTICE);
    n.watch(async () => 1024, gone);
    n.saved();
    n.saved();
    expect(gone).toHaveBeenCalledTimes(1);
    // Nearly full: some mail fits and some does not. The notice must not come and go with every mail.
    now += 9 * 60_000;
    expect(n.next(true)).toBeNull();
    now += 60_000;
    expect(n.next(true)).toBe(DISK_FULL_NOTICE);
    let free = 1024;
    n.watch(async () => free, gone);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(gone).toHaveBeenCalledTimes(1);
    free = 1024 ** 3;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(gone).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
