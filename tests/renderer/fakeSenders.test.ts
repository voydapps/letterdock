// @vitest-environment jsdom
// The fake API that the Senders UI is built against behaves like the engine where it matters.
import { describe, expect, it } from 'vitest';
import type { AppEvent, CleanupLogRes, CleanupPreview, JobProgress, SendersListRes, SenderUnsubscribe, UndoRes } from '../../src/shared/ipc';

window.history.replaceState(null, '', '/?fake=1&scenario=senders');
const { installFakeApi } = await import('../../src/renderer/src/dev/fakeApi');
installFakeApi();
const call = <T>(channel: string, req?: unknown) => (window.api.invoke as (c: string, r?: unknown) => Promise<unknown>)(channel, req) as Promise<T>;
const events: AppEvent[] = [];
window.api.on((e) => void events.push(e));
const NEWS = 'news@brightloop.example';

const finished = async (jobId: string): Promise<JobProgress> => {
  for (;;) {
    const e = events.find((x) => x.type === 'job:progress' && x.jobId === jobId && x.finished);
    if (e) return e as JobProgress;
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('the fake senders', () => {
  it('lists, previews, cleans up, undoes and offers', async () => {
    const list = () => call<SendersListRes>('senders.list', { period: '90', sort: 'mail', chip: 'all' });
    const row = async () => (await list()).items.find((i) => i.address === NEWS)!;
    expect((await list()).items.length).toBeGreaterThan(25);
    const before = await row();
    expect(before).toMatchObject({ toClean: 32, newsletter: true, protected: false, accountIds: expect.arrayContaining(['a1', 'a2']) });
    const p = await call<CleanupPreview>('cleanup.preview', { addresses: [NEWS] });
    expect(p).toMatchObject({ total: 32, kept: { flaggedPinned: 2, snoozed: 0 } });
    expect(p.perAccount.map((a) => a.total)).toEqual([25, 7]);
    const info = await call<SenderUnsubscribe[]>('senders.unsubscribeInfo', { addresses: [NEWS] });
    expect(info).toHaveLength(2);

    await call('cleanup.run', { jobId: 'j', addresses: [NEWS], includeProtected: false, choice: { mode: 'trash' } });
    const end = await finished('j');
    expect(end).toMatchObject({ done: 32, undoCount: 32, choicesSaved: 1 });
    expect(await row()).toMatchObject({ toClean: 0, mail: before.mail, choice: { mode: 'trash' } });
    expect((await call<CleanupLogRes>('cleanupLog.list', {})).items[0]).toMatchObject({ count: 32, address: NEWS });
    expect((await call<UndoRes>('messages.undo', { undoToken: end.undoToken })).restored).toHaveLength(32);
    expect(await row()).toMatchObject({ toClean: 32, choice: null });

    const mails = await call<{ items: { id: number; seen: boolean }[] }>('messages.list', { scope: { kind: 'sender', address: NEWS }, cursor: null, limit: 100 });
    const ids = mails.items.filter((m) => !m.seen).slice(0, 3).map((m) => m.id);
    await call('messages.apply', { messageIds: ids, action: { type: 'delete' } });
    await new Promise((r) => setTimeout(r, 300));
    expect(events.filter((e) => e.type === 'cleanup:offer')).toMatchObject([{ address: NEWS, count: 3 }]);
  });
});
