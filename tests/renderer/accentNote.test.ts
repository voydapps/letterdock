// Grey is told apart from a color that only needs a lighter or darker shade.
import { describe, expect, it } from 'vitest';
import { accentVars, isGrey } from '../../src/renderer/src/lib/accent';

describe('accent note', () => {
  it('knows grey, and shifts a very light color instead of refusing it', () => {
    expect(isGrey('#808080')).toBe(true);
    expect(isGrey('#ffb900')).toBe(false);
    expect(accentVars('#ffb900', false)!['--accent']).not.toBe('#ffb900');
  });
});
