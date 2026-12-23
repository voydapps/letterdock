// @vitest-environment jsdom
// A dialog with steps sets the focus again at every step, and still gives it back at the end.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { Dialog } from '../../src/renderer/src/components/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Dialog with steps', () => {
  it('moves the focus when the step changes and returns it to the opener', async () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const show = (step: 'a' | 'b') =>
      act(async () =>
        root.render(
          createElement(
            Dialog,
            { title: 'T', onClose: () => undefined, focusKey: step, initialFocus: '#f-' + step } as never,
            createElement('button', { id: 'keep' }, 'Cancel'),
            createElement('input', { id: 'f-' + step, key: step }),
          ),
        ),
      );
    await show('a');
    expect(document.activeElement!.id).toBe('f-a');
    await show('b');
    expect(document.activeElement!.id).toBe('f-b');
    await act(async () => root.unmount());
    expect(document.activeElement).toBe(opener);
  });
});
