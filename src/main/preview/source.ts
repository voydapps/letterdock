// Gets the file of a preview from the engine, and keeps it until the preview is over. A file from a mailbox stays in
// the cache folder and the engine holds it ("hold"); a file from an .eml message is only in memory.
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { AppException, DISK_FULL_TEXT, toAppError } from '../../shared/errors';
import type { PreparedAttachment, PreviewList, PreviewProgress } from '../../shared/internal';
import type { PreviewProblemCode } from '../../shared/ipc';
import { safeFileName } from '../../shared/fileName';
import type { ReadAt } from './fileCheck';

export interface EngineCalls {
  request<T>(channel: string, payload?: unknown): Promise<T>;
}

/** Where the attachment is. `token`: of a .eml window. */
export interface PreviewSource {
  attachmentId: number;
  token?: string;
}

/** A file that is on this PC, and stays there until `release`. */
export interface HeldFile {
  filename: string;
  size: number;
  /** One of them. */
  path?: string;
  data?: Uint8Array;
  read: ReadAt;
  send: () => ReadableStream<Uint8Array> | Uint8Array;
  /** Lets go of it. Only the first call does something; the file goes when nobody else keeps it (`keep`). */
  release: () => void;
  /** Somebody else needs the file too (a save dialog is open). Returns the way to let go of it. */
  keep: () => () => void;
}

/** `free` runs one time: when the first owner and everybody who called `keep` have let go. */
export function shared(free: () => void): Pick<HeldFile, 'release' | 'keep'> {
  let owners = 0;
  const keep = () => {
    let mine = true;
    owners++;
    return () => {
      if (!mine) return;
      mine = false;
      if (--owners === 0) free();
    };
  };
  return { release: keep(), keep };
}

const PROGRESS_MS = 250;

/** `messageId`: of a mail in the mailbox, once it is known. */
export function listFiles(engine: EngineCalls, s: PreviewSource, messageId: number | null = null): Promise<PreviewList> {
  return engine.request<PreviewList>('preview.list', {
    attachmentId: s.attachmentId,
    ...(s.token === undefined ? {} : { token: s.token }),
    ...(messageId === null ? {} : { messageId }),
  });
}

export async function getFile(
  engine: EngineCalls,
  s: PreviewSource,
  o: { signal: AbortSignal; onProgress?: (p: PreviewProgress) => void },
): Promise<HeldFile> {
  o.signal.throwIfAborted();
  return s.token === undefined ? fromMailbox(engine, s.attachmentId, o) : fromEml(engine, s.token, s.attachmentId, o.signal);
}

async function fromMailbox(
  engine: EngineCalls,
  attachmentId: number,
  o: { signal: AbortSignal; onProgress?: (p: PreviewProgress) => void },
): Promise<HeldFile> {
  const hold = randomUUID();
  let released = false;
  /** Ends the download, or lets go of the file. (An engine that started again holds nothing: no harm.) */
  const owners = shared(() => {
    released = true;
    void engine.request('preview.cancel', { hold }).catch(() => undefined);
  });
  let asking = false;
  const ask = () => {
    if (asking) return;
    asking = true;
    void engine
      .request<PreviewProgress | null>('preview.progress', { hold })
      .then((p) => p && !released && !o.signal.aborted && o.onProgress?.(p))
      .catch(() => undefined)
      .finally(() => (asking = false));
  };
  const timer = o.onProgress ? setInterval(ask, PROGRESS_MS) : undefined;
  try {
    // Cancel does not wait for the engine: whoever asked goes on at once.
    const prep = await orAborted(engine.request<PreparedAttachment>('preview.prepare', { attachmentId, hold }), o.signal);
    return { filename: prep.filename, size: prep.size, path: prep.path, read: readFrom(prep.path), send: () => sendFrom(prep.path, prep.size), ...owners };
  } catch (e) {
    owners.release();
    throw e;
  } finally {
    clearInterval(timer);
  }
}

async function fromEml(engine: EngineCalls, token: string, attachmentId: number, signal: AbortSignal): Promise<HeldFile> {
  const got = await orAborted(engine.request<{ filename: string; data: Uint8Array }>('eml.attachment', { token, attachmentId }), signal);
  let data: Uint8Array | null = got.data;
  const bytes = () => {
    if (!data) throw new Error('released');
    return data;
  };
  return {
    filename: safeFileName(got.filename),
    size: got.data.byteLength,
    get data() {
      return bytes();
    },
    read: (at, length) => Promise.resolve(bytes().subarray(at, at + length)),
    send: bytes,
    ...shared(() => (data = null)),
  };
}

function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new AppException('CANCELLED', 'Cancelled.'));
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

function readFrom(path: string): ReadAt {
  return async (at, length) => {
    const f = await open(path, 'r');
    try {
      const b = new Uint8Array(length);
      const { bytesRead } = await f.read(b, 0, length, at);
      return b.subarray(0, bytesRead);
    } finally {
      await f.close();
    }
  };
}

/** Exactly `size` bytes were promised: what somebody adds to the file later is not sent. */
function sendFrom(path: string, size: number): ReadableStream<Uint8Array> | Uint8Array {
  if (size === 0) return new Uint8Array(0);
  const from = (async function* () {
    const f = await open(path, 'r');
    try {
      yield* f.createReadStream({ start: 0, end: size - 1, autoClose: false }) as AsyncIterable<Buffer>;
    } finally {
      await f.close();
    }
  })();
  return Readable.toWeb(Readable.from(from, { objectMode: false })) as unknown as ReadableStream<Uint8Array>;
}

/** Which of the states of 3.17.6 an error is. `online`: what Windows says about the network. */
export function problemOf(e: unknown, online: boolean): PreviewProblemCode {
  const err = toAppError(e);
  if (err.code === 'DB_ERROR' && err.message === DISK_FULL_TEXT) return 'diskFull';
  if (err.code === 'NOT_FOUND' && !err.retryable) return 'gone';
  return online ? 'failed' : 'offline';
}
