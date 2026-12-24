// @vitest-environment jsdom
// Original colors and back for a Simple HTML mail in the dark theme (DESIGN-SPEC 0.9 D3).
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { MessageBody } from '../../src/shared/ipc';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import type { ColorToggle } from '../../src/renderer/src/features/reading/colorChoice';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no ResizeObserver; the mail frame uses one to follow its height.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const body = (html: string): MessageBody =>
  ({
    id: 1,
    header: { id: 1, from: { name: 'A', address: 'a@x.example' } },
    html,
    text: null,
    bcc: [],
    replyTo: [],
    attachments: [],
    hasRemoteImages: false,
    senderImagesAllowed: false,
    truncated: false,
  }) as unknown as MessageBody;

async function panel(html: string, dark: boolean, emailDarkMode: 'auto' | 'light' = 'auto') {
  (window as unknown as { api: unknown }).api = { invoke: () => Promise.resolve({}), on: () => () => undefined };
  const { useApp } = await import('../../src/renderer/src/store/app');
  const { useUi } = await import('../../src/renderer/src/store/ui');
  const { useThemeState } = await import('../../src/renderer/src/lib/hooks');
  const { BodyPanel } = await import('../../src/renderer/src/features/reading/ReadingPane');
  useApp.setState({ settings: DEFAULT_SETTINGS });
  useUi.setState({ emailDarkMode });
  useThemeState.setState({ dark });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const colorRef = createRef<ColorToggle | null>() as { current: ColorToggle | null };
  await act(async () => {
    root.render(createElement(BodyPanel, { body: body(html), senderAddress: 'a@x.example', colorRef }));
  });
  const settle = async () => {
    for (let i = 0; i < 50 && !host.querySelector('iframe'); i++) {
      await act(async () => new Promise((r) => setTimeout(r, 10)));
    }
  };
  await settle();
  return { host, root, colorRef };
}

const SIMPLE = '<div>Hello, a simple mail with no background of its own.</div>';
const DESIGNED = '<table bgcolor="#ffffff" width="600"><tr><td bgcolor="#1f6feb" style="color:#fff">Big news</td></tr></table>';
const srcdoc = (host: HTMLElement) => host.querySelector('iframe')!.getAttribute('srcdoc')!;

describe('colors of a Simple mail in the dark theme', () => {
  it('offers original colors in the menu only, and goes back to the dark plan', async () => {
    const { host, root, colorRef } = await panel(SIMPLE, true);
    const darkDoc = srcdoc(host);
    expect(colorRef.current).toMatchObject({ label: 'Show original colors', icon: 'sun', button: false });
    expect(host.querySelector('.mtoggle')).toBeNull();

    await act(async () => colorRef.current!.run());
    expect(colorRef.current).toMatchObject({ label: 'Show in dark mode', icon: 'moon', button: false });
    expect(srcdoc(host)).not.toBe(darkDoc);

    await act(async () => colorRef.current!.run());
    expect(colorRef.current).toMatchObject({ label: 'Show original colors' });
    expect(srcdoc(host)).toBe(darkDoc);
    await act(async () => root.unmount());
  });
  it('has no entry with "Always light background" or in the light theme', async () => {
    for (const [dark, mode] of [[true, 'light'], [false, 'auto']] as const) {
      const { root, colorRef } = await panel(SIMPLE, dark, mode);
      expect(colorRef.current).toBeNull();
      await act(async () => root.unmount());
    }
  });
  it('Designed mail keeps its button above the mail', async () => {
    const { host, root, colorRef } = await panel(DESIGNED, true);
    expect(colorRef.current).toMatchObject({ button: true });
    expect(host.querySelector('.mtoggle button')?.textContent).toBe(colorRef.current!.label);
    await act(async () => root.unmount());
  });
});
