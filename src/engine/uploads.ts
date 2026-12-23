// What this program uploads now, over all accounts: they share one line. While it is full, every command waits
// behind the upload, and a connection that works looks silent.

/** An upload is given at least this speed before it counts as dead. */
const MIN_BYTES_PER_MS = 32;

const running = new Map<symbol, number>();

/** The time that an upload of this size may take. */
export const uploadTimeMs = (bytes: number): number => Math.ceil(bytes / MIN_BYTES_PER_MS);

/** The same for everything that is uploaded now. */
export function uploadsTimeMs(): number {
  let bytes = 0;
  for (const b of running.values()) bytes += b;
  return uploadTimeMs(bytes);
}

export async function whileUploading<T>(bytes: number, fn: () => Promise<T>): Promise<T> {
  const id = Symbol('upload');
  running.set(id, bytes);
  try {
    return await fn();
  } finally {
    running.delete(id);
  }
}
