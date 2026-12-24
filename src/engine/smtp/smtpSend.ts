// One SMTP delivery with a clear answer: accepted, refused (certainly not delivered, a new try is safe) or
// unknown (the server got the whole message, but its answer never came).
//
// The point of no return is the end-of-message mark ("<CR><LF>.<CR><LF>"): a server may deliver only after
// it. nodemailer writes that mark when the message stream ends, so the stream it reads from is wrapped:
// before the stream may end, `beforeEnd` runs (the caller writes "handed over" to the database). If that
// fails, the stream fails too and the mark is never sent.
import { Readable } from 'node:stream';
import type { Transporter } from 'nodemailer';
import { whileUploading } from '../uploads';

export type SendOutcome =
  | { kind: 'accepted'; rejected: string[] }
  /** The server did not take the message (or never got all of it). */
  | { kind: 'refused'; error: unknown }
  | { kind: 'unknown'; error: unknown };

/** The 4xx / 5xx answer of the server in a nodemailer error, or null when there was no such answer. */
export function smtpRefusalCode(e: unknown): number | null {
  const code = (e as { responseCode?: unknown } | null)?.responseCode;
  return typeof code === 'number' && code >= 400 && code < 600 ? code : null;
}

/**
 * Small pieces, so that the stream follows the speed of the connection. As one big piece a message with
 * attachments would count as handed over while most of it still waits to be uploaded.
 */
const PIECE_BYTES = 64 * 1024;

async function* passThenConfirm(src: Readable, beforeEnd: () => Promise<void> | void): AsyncGenerator<Buffer> {
  for await (const chunk of src) {
    const b = chunk as Buffer;
    for (let i = 0; i < b.length; i += PIECE_BYTES) yield b.subarray(i, i + PIECE_BYTES);
  }
  await beforeEnd();
}

interface StreamStep {
  message: { createReadStream(options?: unknown): Readable };
}

export async function sendOnce(
  transport: Transporter,
  mail: { envelope: { from: string; to: string[] }; raw: Buffer },
  beforeEnd: () => Promise<void> | void,
): Promise<SendOutcome> {
  let handedOver = false;
  const confirm = async () => {
    await beforeEnd();
    handedOver = true;
  };
  transport.use('stream', (step: unknown, done: (err?: Error | null) => void) => {
    const { message } = step as StreamStep;
    const make = message.createReadStream.bind(message);
    message.createReadStream = (options) => {
      const src = make(options);
      const out = Readable.from(passThenConfirm(src, confirm), { objectMode: false });
      out.once('close', () => src.destroy());
      return out;
    };
    done();
  });
  try {
    const info = (await whileUploading(mail.raw.length, () => transport.sendMail(mail))) as { rejected?: (string | { address: string })[] };
    // Cannot happen with the nodemailer we ship (smtpSend.test.ts checks it); without the mark the promise
    // "never sent twice" would be empty, so it must be noticed.
    if (!handedOver) throw new HandOverMissed();
    return { kind: 'accepted', rejected: (info.rejected ?? []).map((r) => (typeof r === 'string' ? r : r.address)) };
  } catch (error) {
    if (error instanceof HandOverMissed) return { kind: 'unknown', error };
    return { kind: handedOver && smtpRefusalCode(error) === null ? 'unknown' : 'refused', error };
  } finally {
    transport.close();
  }
}

class HandOverMissed extends Error {
  constructor() {
    super('the message was sent without the hand-over mark');
  }
}
