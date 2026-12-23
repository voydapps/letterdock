import { describe, expect, it } from 'vitest';
import { foundMailText } from '../../src/renderer/src/lib/queueFailures';

describe('the line about mail that was missing', () => {
  it('uses the right form for one and for more', () => {
    expect(foundMailText(1)).toBe('Letterdock found 1 message that was missing.');
    expect(foundMailText(3)).toBe('Letterdock found 3 messages that were missing.');
  });
});
