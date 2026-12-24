// @vitest-environment jsdom
// The Settings pages (DESIGN-SPEC 0.9 G): names, icons, old links, and what is on each page.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/main/settings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(window as unknown as { api: unknown }).api = { invoke: () => new Promise(() => undefined), on: () => () => undefined };

const load = async () => ({
  ...(await import('../../src/renderer/src/features/settings/SettingsPage')),
  ...(await import('../../src/renderer/src/store/ui')),
  ...(await import('../../src/renderer/src/store/app')),
});

describe('Settings pages', () => {
  it('has the 12 pages in order, each with its own icon', async () => {
    const { NAV } = await load();
    expect(NAV.map(([, label]) => label)).toEqual([
      'Accounts', 'General', 'Appearance', 'Reading', 'Writing', 'Privacy', 'Storage', 'Rules', 'Notifications', 'Shortcuts', 'Advanced', 'About',
    ]);
    expect(new Set(NAV.map(([, , icon]) => icon)).size).toBe(NAV.length);
  });

  it("sends the old name 'mail' to Reading, and the quick-replies link to Writing", async () => {
    const { useUi } = await load();
    useUi.getState().openSettings('mail', null);
    expect(useUi.getState().settingsSection).toBe('reading');
    useUi.getState().openSettings('mail', null, 'quick-replies');
    expect(useUi.getState().settingsSection).toBe('writing');
    expect(useUi.getState().settingsAnchor).toBe('quick-replies');
    useUi.getState().openSettings('keys', null);
    expect(useUi.getState().settingsSection).toBe('keys');
  });

  it('shows the settings of each new page', async () => {
    const { SettingsPage, useUi, useApp } = await load();
    useApp.setState({ settings: { ...DEFAULT_SETTINGS }, accounts: [] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(SettingsPage)));
    const ids = async (section: 'reading' | 'writing' | 'privacy' | 'storage') => {
      await act(async () => useUi.getState().openSettings(section, null));
      expect(host.querySelector('.scont h1')?.textContent?.toLowerCase()).toBe(section);
      expect(host.querySelector('.snav [aria-current="page"]')?.textContent?.toLowerCase()).toBe(section);
      return [...host.querySelectorAll<HTMLElement>('[data-setting]')].map((e) => e.dataset.setting);
    };
    expect(await ids('reading')).toEqual(['text-size', 'mark-read', 'after-remove', 'conversations', 'cleanup-offer', 'snooze-times']);
    expect(await ids('writing')).toEqual(['undo-send', 'cc-bcc', 'compose-window', 'suggestions', 'quick-replies']);
    expect(await ids('privacy')).toEqual(['remote-images', 'allowed-senders', 'tracker-note', 'unsubscribe-history']);
    expect(await ids('storage')).toEqual(['mail-cache-size', 'prefetch', 'image-cache-size', 'image-cache-age', 'clear-images']);
    // The list of pages for narrow windows offers the same pages.
    expect(host.querySelectorAll('select[aria-label="Settings page"] option')).toHaveLength(12);
    await act(async () => root.unmount());
  });
});
