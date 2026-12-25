// Imported by pdfWorker.ts before PDF.js. A PDF says how large each of its pictures is, and PDF.js leaves out the ones that
// are too large (`maxImageSize`). But a JPEG has a size of its own, and PDF.js believes that one when it decodes: a file
// that says 100 x 100 and has 30000 x 30000 inside took 1.8 GB at once. Its decoder keeps one number of 16 bits for each
// point in one array, so the array that is too long is not made: the picture is left out, and the page says so.
import { PREVIEW_MAX_PIXELS } from '../../shared/previewTypes';
import { LEFT_OUT } from './leftOut';

/** A little more than the largest picture: the decoder rounds up to whole blocks. */
const MAX_LENGTH = PREVIEW_MAX_PIXELS * 1.1;

export function guard(real: Int16ArrayConstructor, leftOut: () => void): Int16ArrayConstructor {
  return new Proxy(real, {
    construct(target, args: ConstructorParameters<Int16ArrayConstructor>, self) {
      const [length] = args as unknown[];
      if (typeof length === 'number' && length > MAX_LENGTH) {
        leftOut();
        throw new RangeError('This picture is too large.');
      }
      return Reflect.construct(target, args, self) as Int16Array;
    },
  });
}

if ('WorkerGlobalScope' in globalThis) {
  const channel = new BroadcastChannel(LEFT_OUT);
  globalThis.Int16Array = guard(Int16Array, () => channel.postMessage(1));
}
