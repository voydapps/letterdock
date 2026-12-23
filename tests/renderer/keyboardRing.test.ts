// @vitest-environment jsdom
// Focus ring of the list row and the conversation card (DESIGN-SPEC 0.9 D1): keyboard use only, never white.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { installKeyboardFlag } from '../../src/renderer/src/lib/keyboardFlag';

const app = readFileSync('src/renderer/src/styles/app.css', 'utf8').replace(/\r\n/g, '\n');
const conv = readFileSync('src/renderer/src/styles/conversations.css', 'utf8').replace(/\r\n/g, '\n');

const key = (k: string) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
const click = () => document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
const flag = () => document.documentElement.hasAttribute('data-kb');

describe('keyboard flag', () => {
  it('is set by a key, not by a held modifier, and cleared by the pointer', () => {
    const off = installKeyboardFlag();
    for (const k of ['Shift', 'Control', 'Alt', 'Meta']) key(k);
    expect(flag()).toBe(false);
    key('ArrowDown');
    expect(flag()).toBe(true);
    click();
    expect(flag()).toBe(false);
    for (const k of ['Tab', 'F6']) {
      key(k);
      expect(flag()).toBe(true);
      click();
    }
    off();
    key('ArrowDown');
    expect(flag()).toBe(false);
  });
  it('is heard even when a handler stops the event', () => {
    const off = installKeyboardFlag();
    const stop = (e: Event) => e.stopPropagation();
    document.body.addEventListener('keydown', stop);
    key('Enter');
    expect(flag()).toBe(true);
    document.body.removeEventListener('keydown', stop);
    off();
    click();
    document.documentElement.removeAttribute('data-kb');
  });
});

describe('ring styles', () => {
  it('the dark ring is the accent, not white', () => {
    const dark = app.slice(app.indexOf(":root[data-theme='dark'] {"), app.indexOf('* {'));
    expect(dark).toContain('--ring-o: #479ef5;');
    expect(dark).not.toMatch(/--ring-o:\s*#f{3}(f{3})?;/);
  });
  it('the list row and the conversation card ring need the flag', () => {
    expect(app).toContain('html[data-kb] .msg-scroll:focus .row.focus {');
    expect(app).not.toMatch(/^\.msg-scroll:focus \.row\.focus/m);
    expect(app).not.toMatch(/^\.row\.focus \{/m);
    expect(conv).toContain('html[data-kb] .chead:focus-visible {');
    expect(conv).toMatch(/^\.chead:focus-visible \{\n {2}outline: none;\n {2}box-shadow: none;\n\}/m);
  });
});
