// @vitest-environment jsdom
// The compose toolbar (DESIGN-SPEC 0.9 E). Widths are measured in the browser; here the structure is pinned.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(`src/renderer/src/${path}`, 'utf8').replace(/\r\n/g, '\n');
const app = read('features/compose/ComposeApp.tsx');
const toolbar = app.slice(app.indexOf('<div className="ctool"'), app.indexOf('pausedFor !== null ? ('));

describe('compose toolbar', () => {
  it('has Insert link only in the format bar', () => {
    expect(toolbar).not.toContain('Insert link');
    expect(read('features/compose/RichEditor.tsx').match(/aria-label="Insert link/g)).toHaveLength(1);
  });
  it('keeps a name on every button that can lose its word', () => {
    for (const [cls, name] of [['c-attach', 'Attach'], ['c-quick', 'Quick replies'], ['c-discard', 'Discard'], ['c-save', 'Save']]) {
      expect(toolbar).toContain(`className="${cls}"`);
      expect(toolbar).toContain(`aria-label="${name}"`);
      expect(toolbar).toContain(`<span className="lbl">${name}</span>`);
    }
    expect(toolbar).toContain('label="More actions"');
  });
});
