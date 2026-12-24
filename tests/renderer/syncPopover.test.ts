// @vitest-environment jsdom
// Why changes wait (0.9): plain words in the sync popover, the raw text only behind "Details".
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('sync popover', () => {
  it('says why in plain words and keeps the text of the last try behind Details', async () => {
    (window as unknown as { api: unknown }).api = { invoke: async () => [], on: () => () => undefined };
    const { useApp } = await import('../../src/renderer/src/store/app');
    const { SyncPopover } = await import('../../src/renderer/src/features/shell/SyncPopover');
    const raw = 'The server said: [UNAVAILABLE] backend 17 is down';
    const account = (id: string) => ({ id, displayName: id, email: id + '@x', enabled: true, inUnified: true });
    const status = (id: string, pendingCount: number, pendingReason?: string) => ({ accountId: id, state: 'online', error: null, nextRetryAt: null, lastSyncAt: 1, pendingCount, pendingReason });
    useApp.setState({ accounts: [account('a1'), account('a2')] as never, statuses: { a1: status('a1', 4, raw), a2: status('a2', 0) } as never, online: true });
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(SyncPopover, { placement: 'below' })));
    expect(host.textContent).toContain('4 changes waiting to sync');
    // Never "Up to date" above waiting changes.
    expect(host.textContent).toContain('Last checked');
    expect(host.textContent!.split('Up to date')).toHaveLength(2); // (only the account with nothing waiting)
    const why = host.querySelectorAll('.wait-why');
    expect(why).toHaveLength(1);
    expect(why[0]!.firstChild!.textContent).toBe('The mail server is busy. Letterdock tries again by itself.');
    expect(why[0]!.querySelector('details p')!.textContent).toBe(raw);
    expect(why[0]!.querySelector('details')!.open).toBe(false);
    await act(async () => root.unmount());
  });
});
