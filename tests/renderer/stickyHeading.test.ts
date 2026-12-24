import { describe, expect, it } from 'vitest';
import { stickyLabel } from '../../src/renderer/src/lib/listGroups';

// "Back from snooze" with two rows of 68 px, then "Today". Headings are 32 px high.
const flat = [
  { type: 'header', label: 'Back from snooze' },
  { type: 'row', label: 'Back from snooze' },
  { type: 'row', label: 'Back from snooze' },
  { type: 'header', label: 'Today' },
  { type: 'row', label: 'Today' },
];
const sizes = [32, 68, 68, 32, 68];
const items = sizes.map((size, index) => {
  const start = sizes.slice(0, index).reduce((a, b) => a + b, 0);
  return { index, start, end: start + size };
});
const TODAY = 168;

describe('the group heading over the top of the list', () => {
  it('is not there at the top of the list or right on its own heading', () => {
    expect(stickyLabel(items, flat, 0, 32)).toBeNull();
    expect(stickyLabel(items, flat, TODAY, 32)).toBeNull();
  });

  it('names the group of the rows below it', () => {
    expect(stickyLabel(items, flat, 40, 32)).toBe('Back from snooze');
    expect(stickyLabel(items, flat, TODAY + 40, 32)).toBe('Today');
  });

  it('never stands right above the next heading with no row of its own to see', () => {
    // 24 px of the last row are left: the 32 px heading would cover them and sit on "Today".
    expect(stickyLabel(items, flat, TODAY - 24, 32)).toBeNull();
    expect(stickyLabel(items, flat, TODAY - 40, 32)).toBeNull();
    expect(stickyLabel(items, flat, TODAY - 60, 32)).toBe('Back from snooze');
  });
});
