// @vitest-environment jsdom
// Notices that stay until closed, and the pop-up for a message that was not confirmed.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(window as unknown as { api: unknown }).api = {
  invoke: vi.fn(async () => []),
  on: () => () => undefined,
};

const { useNotices, handleNoticeEvent } = await import('../../src/renderer/src/store/notices');
const { Notices } = await import('../../src/renderer/src/features/shell/Notices');
const { handleOutboxEvent } = await import('../../src/renderer/src/store/outbox');
const { useToasts } = await import('../../src/renderer/src/store/toasts');

afterEach(() => {
  useNotices.setState({ items: [] });
  useToasts.setState({ items: [] });
  document.body.innerHTML = '';
});

describe('notices', () => {
  it('stay until closed, show once each, and the disk one goes when there is space', async () => {
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => root.render(createElement(Notices)));
    await act(async () => {
      handleNoticeEvent({ type: 'ui:notice', id: 'settingsReset', message: 'Settings.' });
      handleNoticeEvent({ type: 'ui:notice', id: 'diskFull', message: 'Full.' });
      handleNoticeEvent({ type: 'ui:notice', id: 'diskFull', message: 'Full.' });
    });
    expect(document.querySelectorAll('.banner')).toHaveLength(2);
    await act(async () => handleNoticeEvent({ type: 'ui:noticeGone', id: 'diskFull' }));
    expect(document.body.textContent).toBe('Settings.');
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label=Dismiss]')!.click(),
    );
    expect(document.querySelector('.banner')).toBeNull();
    await act(async () => root.unmount());
  });
});

describe('a send that was not confirmed', () => {
  const said = () => useToasts.getState().items.map((t) => t.message);

  it('the server did not confirm', () => {
    handleOutboxEvent({ type: 'send:result', outboxId: 1, ok: false, maybeSent: true });
    expect(said()).toEqual([
      'Your message may have been sent. The mail server did not confirm it.',
    ]);
  });

  it('the Sent folder could not be searched: nothing was sent this time', () => {
    handleOutboxEvent({
      type: 'send:result',
      outboxId: 2,
      ok: false,
      maybeSent: true,
      notLooked: true,
    });
    expect(said()).toEqual([
      'Your message was not sent this time, because your Sent folder could not be checked. Try again from the Outbox.',
    ]);
  });
});
