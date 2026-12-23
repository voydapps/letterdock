// "Text size of messages" never adds sideways scrolling (0.9).
import { describe, expect, it } from 'vitest';
import { fittingZoom } from '../../src/renderer/src/lib/fittingZoom';

describe('fittingZoom', () => {
  const largest = 20 / 14;

  it('keeps the chosen size while the mail fits', () => {
    expect(fittingZoom(largest, 640, 648)).toBe(largest);
    expect(fittingZoom(12 / 14, 2000, 648)).toBe(12 / 14);
  });

  it('grows a wide newsletter only as far as it fits', () => {
    const zoom = fittingZoom(largest, 880, 648); // 616 px wide at Normal
    expect(zoom).toBeGreaterThan(1);
    expect((880 / largest) * zoom).toBeLessThanOrEqual(648);
  });

  it('stays at Normal when the mail already scrolls there', () => {
    expect(fittingZoom(largest, 1450, 648)).toBe(1);
  });
});
