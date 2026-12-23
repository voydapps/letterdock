// @vitest-environment jsdom
// "Search settings" (DESIGN-SPEC 0.9 G): the hand-written list matches the pages, and the keys work.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../src/main/settings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(window as unknown as { api: unknown }).api = { invoke: () => new Promise(() => undefined), on: () => () => undefined };

const account = { id: 'a1', email: 'anna@example.com', displayName: 'Anna', badge: 'A', color: null, authType: 'password' };

async function mount() {
  const { SettingsPage, NAV } = await import('../../src/renderer/src/features/settings/SettingsPage');
  const { SETTINGS_INDEX, searchSettings } = await import('../../src/renderer/src/features/settings/settingsIndex');
  const { useUi } = await import('../../src/renderer/src/store/ui');
  const { useApp } = await import('../../src/renderer/src/store/app');
  useApp.setState({
    settings: { ...DEFAULT_SETTINGS },
    accounts: [account] as never,
    folders: [],
    oauth: { microsoft: { clientIdOverride: '', tenant: 'common', builtInClientId: 'x', effectiveClientId: 'x' } } as never,
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => useUi.getState().openSettings('accounts', null));
  await act(async () => root.render(createElement(SettingsPage)));
  const pageName = (s: string) => NAV.find(([id]) => id === s)![1];
  return { host, root, useUi, SETTINGS_INDEX, find: (q: string) => searchSettings(q, pageName).map((e) => e.id) };
}
const field = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')!;
const type = (host: HTMLElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(host), value);
    field(host).dispatchEvent(new Event('input', { bubbles: true }));
  });
const key = (el: Element, k: string, more: KeyboardEventInit = {}) =>
  act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...more }));
  });

describe('settings search', () => {
  it('has every id of the list on its page', async () => {
    const { host, root, useUi, SETTINGS_INDEX } = await mount();
    expect(new Set(SETTINGS_INDEX.map((e) => e.id)).size).toBe(SETTINGS_INDEX.length);
    const missing: string[] = [];
    for (const e of SETTINGS_INDEX) {
      await act(async () => useUi.getState().openSettings(e.section, null));
      if (!host.querySelector(`[data-setting="${e.id}"]`)) missing.push(`${e.section}: ${e.id}`);
    }
    expect(missing).toEqual([]);
    await act(async () => root.unmount());
  });

  it('finds by name, page and everyday words; name matches come first', async () => {
    const { root, find } = await mount();
    expect(find('quick')[0]).toBe('quick-replies');
    expect(find('UNDO')).toEqual(['undo-send']);
    expect(find('image')).toEqual(expect.arrayContaining(['remote-images', 'image-cache-size', 'clear-images']));
    expect(find('dark')).toEqual(['dark-mail', 'theme']);
    expect(find('size')).toEqual(expect.arrayContaining(['mail-cache-size', 'image-cache-size', 'compose-window']));
    expect(find('trash')).toContain('after-remove');
    expect(find('pictures')).toContain('remote-images');
    expect(find('privacy pictures')).toContain('remote-images');
    expect(find('quick xyz')).toEqual([]);
    expect(find('   ')).toEqual([]);
    await act(async () => root.unmount());
  });

  it('shows results, jumps to the control, and handles Ctrl+F, Down and Esc', async () => {
    const { host, root, useUi } = await mount();
    await key(document.body, 'f', { ctrlKey: true });
    expect(document.activeElement).toBe(field(host));
    await type(host, 'undo');
    expect(host.querySelector('.scont h1')?.textContent).toBe('Search results');
    expect(host.querySelector('.scount')?.textContent).toBe('1 setting found');
    await key(field(host), 'ArrowDown');
    const row = host.querySelector<HTMLButtonElement>('.sresult')!;
    expect(document.activeElement).toBe(row);
    expect(row.textContent).toBe('Time to undo a sent messageWriting');
    await act(async () => row.click());
    expect(useUi.getState().settingsSection).toBe('writing');
    expect(field(host).value).toBe('');
    const target = host.querySelector('[data-setting="undo-send"]')!;
    expect(target.classList.contains('found')).toBe(true);
    expect(document.activeElement).toBe(target.querySelector('select'));

    // Going to another page and back does not jump or mark again.
    await act(async () => useUi.getState().openSettings('general', null));
    await act(async () => useUi.getState().openSettings('writing', null));
    const again = host.querySelector('[data-setting="undo-send"]')!;
    expect(again.classList.contains('found')).toBe(false);
    expect(document.activeElement).not.toBe(again.querySelector('select'));

    await type(host, 'xyz');
    expect(host.querySelector('.scount')?.textContent).toBe('No setting matches "xyz".');
    expect(host.querySelector('.scont .link')?.textContent).toBe('Clear search');
    await key(field(host), 'Escape');
    expect(field(host).value).toBe('');
    expect(useUi.getState().page).toBe('settings');
    await key(field(host), 'Escape');
    expect(useUi.getState().page).toBe('mail');
    await act(async () => root.unmount());
  });
});

describe('account settings in the search', () => {
  it('names each account, and offers a password only where there is one', async () => {
    const { searchSettings } = await import('../../src/renderer/src/features/settings/settingsIndex');
    const account = (id: string, displayName: string, authType: 'password' | 'oauth2') =>
      ({ id, displayName, email: `${id}@example.com`, authType }) as never;
    const both = [account('a', 'Home', 'password'), account('b', 'Work', 'oauth2')];
    const titles = (q: string) => searchSettings(q, () => 'Accounts', both).map((e) => e.title);
    expect(titles('signature')).toEqual(['Signature (Home)', 'Signature (Work)']);
    expect(titles('change password')).toEqual(['Change password (Home)']);
    expect(searchSettings('signature', () => 'Accounts', [both[0]!]).map((e) => [e.title, e.accountId])).toEqual([['Signature', 'a']]);
  });
});
