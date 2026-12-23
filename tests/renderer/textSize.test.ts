// @vitest-environment jsdom
// "Text size of messages" and the Windows accent colour reach a window that is already open (0.9 H, I2).
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/main/settings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('a settings change from another window', () => {
  it('resizes the text of the open mail and applies the accent colour', async () => {
    (window as unknown as { api: unknown }).api = { invoke: () => Promise.resolve([]), on: () => () => undefined };
    window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;
    const { useApp } = await import('../../src/renderer/src/store/app');
    const { useThemeEffect } = await import('../../src/renderer/src/lib/hooks');
    const { TextBody } = await import('../../src/renderer/src/features/reading/TextBody');
    useApp.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
    const Window = () => {
      useThemeEffect();
      return createElement(TextBody, { text: 'Hello' });
    };
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(Window)));
    const text = () => host.firstElementChild as HTMLElement;
    expect(text().style.fontSize).toBe('14px');
    await act(async () =>
      useApp.getState().handleEvent({
        type: 'settings:changed',
        settings: { ...DEFAULT_SETTINGS, mailTextSize: 20, useWindowsAccent: true, windowsAccent: '#8e24aa' },
        oauth: useApp.getState().oauth!,
      }),
    );
    expect(text().style.fontSize).toBe('20px');
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#8e24aa');
    await act(async () => root.unmount());
  });
});
