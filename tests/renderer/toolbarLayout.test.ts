// @vitest-environment jsdom
// The reading toolbar lines up with the mail (DESIGN-SPEC 0.9 C). Sizes are measured in the browser; here the
// rules that make it so are pinned, and the fold width the "..." menu reads.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOOLBAR_FOLDS_BELOW, toolbarFolded } from '../../src/renderer/src/features/reading/toolbarBits';

const css = readFileSync('src/renderer/src/styles/app.css', 'utf8').replace(/\r\n/g, '\n');
const rule = (selector: string) => {
  const at = css.indexOf(`\n${selector} {`);
  expect(at, selector).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf('}', at));
};

describe('reading toolbar', () => {
  it('has the same side padding and scroll-bar room as the mail below it', () => {
    for (const sel of ['.rtool', '.rbody']) expect(rule(sel)).toContain('scrollbar-gutter: stable both-edges;');
    expect(rule('.rtool')).toContain('padding: 0 24px;');
    expect(rule('.rbody')).toContain('padding: 20px 24px var(--rbody-pb);');
    expect(rule('.rtool-in')).toContain('max-width: 760px;');
    expect(rule('.rtool-in')).toContain('width: 100%;');
  });
  it('folds by the width of the button row, at the same width in the CSS and in the menu', () => {
    expect(TOOLBAR_FOLDS_BELOW).toBe(480);
    expect(css).toContain(`@container rtool (max-width: ${TOOLBAR_FOLDS_BELOW - 1}px) {\n  .rtool .fold {`);
    const bar = document.createElement('div');
    bar.innerHTML = '<div class="rtool-in"><button></button></div>';
    const row = bar.firstElementChild!;
    const button = row.firstElementChild!;
    const width = (w: number) => Object.defineProperty(row, 'clientWidth', { value: w, configurable: true });
    width(479);
    expect(toolbarFolded(button)).toBe(true);
    width(480);
    expect(toolbarFolded(button)).toBe(false);
    row.classList.add('draft');
    width(559);
    expect(toolbarFolded(button)).toBe(true);
    width(560);
    expect(toolbarFolded(button)).toBe(false);
    expect(css).toContain('@container rtool (max-width: 559px) {\n  .rtool-in.draft .fold {');
    width(0); // not laid out
    expect(toolbarFolded(button)).toBe(false);
  });
});
