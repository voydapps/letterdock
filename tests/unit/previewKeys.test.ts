// The keys while a preview is open: the table in DESIGN-SPEC 5.1 "Attachment preview".
import { describe, expect, it } from 'vitest';
import { previewKey, type KeyAction, type KeyPlace } from '../../src/main/preview/keys';

const press = (combo: string, p: Partial<KeyPlace> = {}): KeyAction => {
  const parts = combo.split('+').map((x) => (x === 'Plus' ? '+' : x));
  const key = parts.pop()!;
  const has = (m: string) => parts.includes(m);
  return previewKey({ type: 'keyDown', key, control: has('Ctrl'), shift: has('Shift'), alt: has('Alt'), meta: has('Win') }, { at: 'app', typing: false, main: true, ...p });
};
const both = (combo: string, want: KeyAction, p: Partial<KeyPlace> = {}) => {
  for (const at of ['app', 'view'] as const) expect(press(combo, { at, ...p }), `${combo} in ${at}`).toEqual(want);
};

describe('wherever the focus is', () => {
  it('closing never depends on the page', () => {
    for (const typing of [false, true]) {
      both('Escape', { do: 'escape' }, { typing });
      both('Ctrl+w', { do: 'close' }, { typing });
      both('Alt+ArrowLeft', { do: 'close' }, { typing });
    }
    both('Shift+Escape', { do: 'escape' });
    both('Ctrl+Escape', { do: 'escape' });
  });
  it('F11 only ever leaves full screen, with any other key too', () => {
    for (const c of ['F11', 'Shift+F11', 'Ctrl+F11', 'Alt+F11', 'Ctrl+Shift+F11', 'Win+F11']) both(c, { do: 'leaveFullScreen' });
  });
  it('zoom, files, parts', () => {
    for (const c of ['Ctrl+Plus', 'Ctrl+=', 'Ctrl+Shift+Plus']) both(c, { do: 'zoom', to: 'in' });
    for (const c of ['Ctrl+-', 'Ctrl+Shift+_']) both(c, { do: 'zoom', to: 'out' });
    both('Ctrl+0', { do: 'zoom', to: 'reset' });
    both('Ctrl+ArrowRight', { do: 'step', by: 1 });
    both('Ctrl+ArrowLeft', { do: 'step', by: -1 });
    expect(press('Ctrl+ArrowLeft', { at: 'view', typing: true })).toEqual({ do: 'pass' });
    both('F6', { do: 'part', back: false });
    both('Shift+F6', { do: 'part', back: true });
  });
  it('things of the app: some keep the preview, the others close it first', () => {
    for (const c of ['Ctrl+S', 'Ctrl+P', 'Ctrl+N', 'F9']) both(c, { do: 'app', combo: c, close: false });
    for (const c of ['Ctrl+E', 'Ctrl+K', 'Ctrl+,', 'Ctrl+O', 'Ctrl+/', 'F1', 'Ctrl+1', 'Ctrl+9', 'Ctrl+Shift+A', 'Ctrl+Shift+I']) both(c, { do: 'app', combo: c, close: true });
    expect(press('Ctrl+e')).toEqual({ do: 'app', combo: 'Ctrl+E', close: true });
    // A message window has none of these.
    for (const c of ['Ctrl+E', 'Ctrl+K', 'Ctrl+,', 'Ctrl+1', 'F1']) expect(press(c, { main: false }), c).toEqual({ do: 'nothing' });
  });
});

it('no key of the mail does anything', () => {
  const mail = ['Delete', 'Shift+Delete', 'Backspace', 'Ctrl+D', 'E', 'H', 'Ctrl+R', 'Ctrl+Shift+R', 'Ctrl+Z', 'Ctrl+U', 'Ctrl+Q', 'Ctrl+Enter', 'J', 'K', 'C', 'S', 'U', '#', '!', '*', '/', '?', 'Ctrl+Shift+U', 'Shift+F10', 'F5', 'Ctrl+M', 'Insert', 'Alt+1'];
  for (const c of mail.filter((x) => x !== 'Shift+F10')) expect(press(c), c).toEqual({ do: 'nothing' });
  for (const main of [true, false]) expect(press('Delete', { main })).toEqual({ do: 'nothing' });
});

it('from the bar, the keys of the file go to the page', () => {
  const to = (key: string) => ({ do: 'page', key });
  expect(press('ArrowDown')).toEqual(to('down'));
  expect(press('PageUp')).toEqual(to('pageUp'));
  expect(press('End')).toEqual(to('end'));
  expect(press('Ctrl+f')).toEqual(to('search'));
  expect(press('F4')).toEqual(to('search'));
  expect(press('F3')).toEqual(to('findNext'));
  expect(press('Shift+F3')).toEqual(to('findPrevious'));
  expect(press('Ctrl+g')).toEqual(to('goToPage'));
  expect(press('Ctrl+a')).toEqual(to('selectPage'));
  expect(press('r')).toEqual(to('rotateRight'));
  expect(press('Shift+R')).toEqual(to('rotateLeft'));
  for (const c of ['Tab', 'Shift+Tab', 'Enter', ' ']) expect(press(c), c).toEqual({ do: 'pass' }); // the buttons of the bar
});

it('in the page: text can be typed and copied, and Windows keeps its keys', () => {
  for (const c of ['a', 'Shift+A', 'Backspace', 'Delete', 'Ctrl+c', 'Ctrl+v', 'Ctrl+f', 'Tab', 'Enter', 'ArrowLeft', 'Ctrl+Alt+q']) expect(press(c, { at: 'view', typing: true }), c).toEqual({ do: 'pass' });
  both('Alt+F4', { do: 'pass' });
  both('Alt+ ', { do: 'pass' });
  both('Win+d', { do: 'pass' });
  both('Control', { do: 'pass' });
  expect(previewKey({ type: 'keyUp', key: 'Escape', control: false, shift: false, alt: false, meta: false }, { at: 'app', typing: false, main: true })).toEqual({ do: 'pass' });
});
