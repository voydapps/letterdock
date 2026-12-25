// The array that PDF.js makes for a JPEG in a PDF, when the JPEG is larger than the PDF says (src/renderer/preview/bigJpeg.ts).
import { expect, it, vi } from 'vitest';
import { guard } from '../../src/renderer/preview/bigJpeg';
import { PREVIEW_MAX_PIXELS } from '../../src/shared/previewTypes';

it('an array for more points than a picture may have is not made, and the page is told', () => {
  const leftOut = vi.fn();
  const Guarded = guard(Int16Array, leftOut);
  expect(() => new Guarded(30_000 * 30_000)).toThrow(RangeError);
  expect(leftOut).toHaveBeenCalledTimes(1);
  expect(new Guarded(PREVIEW_MAX_PIXELS).length).toBe(PREVIEW_MAX_PIXELS);
  expect(leftOut).toHaveBeenCalledTimes(1);
});
it('everything else is as before', () => {
  const Guarded = guard(Int16Array, () => undefined);
  const a = new Guarded([1, -2, 70_000]);
  expect([...a]).toEqual([1, -2, 4464]);
  expect(a).toBeInstanceOf(Int16Array);
  expect(Object.getPrototypeOf(a)).toBe(Int16Array.prototype);
  expect(new Guarded(new ArrayBuffer(8), 2, 2).length).toBe(2);
  expect(Guarded.BYTES_PER_ELEMENT).toBe(2);
  expect(Guarded.from([3]).length).toBe(1);
});
