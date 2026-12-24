// "Load older" while the first sync of the same account is still running (200 messages).
// Kept in its own file: a worker crash seen in this situation must not take other tests down.
// The first sync writes the folder cursors last, so "load older" has to wait for it.
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

const DAY = 86_400_000;
const RECENT = 150;
const OLD = 50;
let server: FakeImapServer | null = null;
let h: Harness | null = null;

afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
});

/**
 * 150 messages inside the 30-day window and 50 far outside it (only "load older" fetches them). With `hold` the first sync
 * gets its first part of them, and the rest when the answer of this function is called: so it is not over before that.
 */
async function start(hold = false): Promise<() => void> {
  const now = Date.now();
  const msg = (i: number, daysAgo: number) => ({
    raw: rawMessage({
      subject: `M ${i}`,
      messageId: `<m${i}@fake.test>`,
      date: new Date(now - daysAgo * DAY - i * 1000),
    }),
    internaldate: new Date(now - daysAgo * DAY - i * 1000),
  });
  server = await startFakeImap({
    inbox: [
      ...Array.from({ length: OLD }, (_, i) => msg(i, 400)),
      ...Array.from({ length: RECENT }, (_, i) => msg(OLD + i, 2)),
    ],
  });
  const fetch = server.raw.getCommandHandler('UID FETCH') as (...a: unknown[]) => void;
  let parts = 0;
  let held: (() => void)[] | null = hold ? [] : null;
  server.raw.setCommandHandler('UID FETCH', ((...a: unknown[]) => {
    const headers = JSON.stringify((a[1] as { attributes?: unknown }).attributes).includes('ENVELOPE');
    if (held && headers && ++parts > 1) held.push(() => fetch(...a));
    else fetch(...a);
  }) as never);
  h = await createHarness(server, { prefetchGapMs: 0 });
  return () => {
    const list = held ?? [];
    held = null;
    for (const go of list) go();
  };
}

describe('loadOlder during the first sync', () => {
  it('waits for the first sync, then fetches the older page; history is not marked complete early', async () => {
    const goOn = await start(true);
    const a = await h!.addAccount({ syncDays: 30 });
    await waitFor('first rows', () => h!.inboxMessages(a.id).length > 0);
    const inboxId = h!.folderByRole(a.id, 'inbox').id;
    // The first sync is not over: the cursors are still missing.
    expect(h!.engine.ctx.folders.syncState(inboxId)!.oldestSyncedUid).toBeNull();

    const asked = h!.engine.handle('sync.loadOlder', { folderId: inboxId });
    goOn();
    const res = (await asked) as { fetched: number; reachedStart: boolean };
    expect(res).toEqual({ fetched: OLD, reachedStart: true });
    expect(h!.inboxMessages(a.id)).toHaveLength(RECENT + OLD);
    expect(h!.engine.ctx.folders.syncState(inboxId)!.historyComplete).toBe(true);
  });

  it('a second request for the same folder shares the running one; nothing is stored twice', async () => {
    const goOn = await start(true);
    const a = await h!.addAccount({ syncDays: 30 });
    await waitFor('first rows', () => h!.inboxMessages(a.id).length > 0);
    const inboxId = h!.folderByRole(a.id, 'inbox').id;
    const calls = Array.from({ length: 4 }, async (_, i) => {
      await new Promise((r) => setTimeout(r, i * 3));
      return h!.engine.handle('sync.loadOlder', { folderId: inboxId });
    });
    setTimeout(goOn, 20); // (all four have asked)
    const results = await Promise.all(calls);
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(h!.inboxMessages(a.id)).toHaveLength(RECENT + OLD);
  });

  /** `old1`..: dated long ago, but with the highest numbers: somebody copied them into the folder later. */
  async function startCopied(): Promise<{ acc: string; inboxId: number; subjects: () => string[]; more: () => Promise<{ fetched: number; reachedStart: boolean }> }> {
    const now = Date.now();
    const msg = (subject: string, days: number) => ({
      raw: rawMessage({ subject, messageId: `<${subject}@fake.test>`, date: new Date(now - days * DAY) }),
      internaldate: new Date(now - days * DAY),
    });
    server = await startFakeImap({ inbox: [msg('low1', 500), msg('new1', 2), msg('new2', 1), msg('old1', 400), msg('old2', 401), msg('old3', 402)] });
    h = await createHarness(server, { prefetchGapMs: 0, gapCheckDelayMs: 3_600_000 });
    const acc = (await h.addAccount({ syncDays: 30 })).id;
    await waitForBootstrap(acc);
    const inboxId = h.folderByRole(acc, 'inbox').id;
    return {
      acc,
      inboxId,
      subjects: () => h!.inboxMessages(acc).map((m) => m.subject).sort(),
      more: () => h!.engine.handle('sync.loadOlder', { folderId: inboxId }) as Promise<{ fetched: number; reachedStart: boolean }>,
    };
  }

  it('old mail that was copied into the folder later comes with "load older"', async () => {
    const b = await startCopied();
    expect(b.subjects()).toEqual(['new1', 'new2']);
    expect(await b.more()).toEqual({ fetched: 4, reachedStart: true });
    expect(b.subjects()).toEqual(['low1', 'new1', 'new2', 'old1', 'old2', 'old3']);
    expect(h!.eventsOfType('notify:newMail' as never)).toEqual([]);
  });

  it('... also when there is nothing with a lower number', async () => {
    const b = await startCopied();
    const box = server!.mailbox('INBOX').messages;
    box.splice(box.findIndex((m) => String(m.raw).includes('Subject: low1')), 1);
    h!.engine.ctx.folders.saveSyncState(b.inboxId, { oldestSyncedUid: 1 });
    const list = () => h!.engine.handle('messages.list', { scope: { kind: 'folder', folderId: b.inboxId }, limit: 50 }) as Promise<{ canLoadOlderFromServer: boolean }>;
    expect((await list()).canLoadOlderFromServer).toBe(true);
    expect(await b.more()).toEqual({ fetched: 3, reachedStart: true });
    expect((await list()).canLoadOlderFromServer).toBe(false);
  });

  it('... but not mail that was moved away here, while the server does not know it yet', async () => {
    const b = await startCopied();
    server!.rejectNext(['UID MOVE', 'MOVE'], { times: 50, text: 'Server busy, try again later', code: 'UNAVAILABLE' });
    const archive = h!.engine.ctx.folders.rowsForAccount(b.acc).find((f) => f.role !== 'inbox' && f.selectable === 1)!;
    const id = h!.inboxMessages(b.acc).find((m) => m.subject === 'new2')!.id;
    await h!.engine.handle('messages.apply', { messageIds: [id], action: { type: 'move', destFolderId: archive.id } });
    expect(b.subjects()).toEqual(['new1']);
    expect(h!.engine.sessions.get(b.acc).getStatus().pendingCount).toBe(1);
    expect((await b.more()).fetched).toBe(1); // (only what has a lower number: now is no time to compare)
    expect(b.subjects()).not.toContain('new2');
  });

  it('without cursors it neither fetches nor claims the start of the mailbox', async () => {
    await start();
    const a = await h!.addAccount({ syncDays: 30 });
    const inboxId = await waitFor('inbox row', () => h!.folderByRole(a.id, 'inbox').id);
    // Ask the lowest level directly: whatever the sync state, a folder without cursors is untouched.
    const { loadOlder } = await import('../../src/engine/imap/syncFolder');
    h!.engine.ctx.folders.resetSyncState(inboxId);
    const r = await loadOlder(h!.engine.ctx, null as never, inboxId);
    expect(r).toEqual({ fetched: 0, reachedStart: false });
    expect(h!.engine.ctx.folders.syncState(inboxId)!.historyComplete).toBe(false);
  });

  /** Every folder has had its first sync (so no other folder is still syncing in the background). */
  async function waitForBootstrap(accountId: string): Promise<void> {
    await waitFor('all folders synced once', () =>
      h!.engine.ctx.folders
        .rowsForAccount(accountId)
        .filter((f) => f.selectable === 1)
        .every((f) => f.uidvalidity !== null),
    );
    await new Promise((r) => setTimeout(r, 100));
    // ... and the last folder is really done: its run would be counted as a second writer.
    await waitFor('no sync runs', () => h!.engine.sessions.get(accountId).getStatus().state === 'online');
  }

  /** Count jobs that run at the same time on the account (sync and load older use `run`, or `read` for the user). */
  function watchRuns(accountId: string) {
    const session = h!.engine.sessions.get(accountId);
    type Run = typeof session.run;
    const run = session.run.bind(session);
    const read = session.read.bind(session);
    const st = { cur: 0, max: 0, failNext: false };
    const watch = (orig: Run): Run => async (prio, fn) => {
      // Only the two folder writers count (not backfills, folder discovery, ...).
      if (!/loadOlder|syncFolder/.test(fn.toString())) return orig(prio, fn);
      st.cur++;
      st.max = Math.max(st.max, st.cur);
      try {
        await new Promise((r) => setTimeout(r, 15)); // widen the window for an overlap
        if (st.failNext) {
          st.failNext = false;
          throw new Error('boom');
        }
        return await orig(prio, fn);
      } finally {
        st.cur--;
      }
    };
    session.run = watch(run);
    const watched = watch((_prio, fn) => read(fn));
    session.read = (fn) => watched('user', fn);
    return st;
  }

  it('a sync that starts during a load older queues behind it (never two writers)', async () => {
    await start();
    const a = await h!.addAccount({ syncDays: 30 });
    await waitForBootstrap(a.id);
    const inboxId = h!.folderByRole(a.id, 'inbox').id;
    const st = watchRuns(a.id);
    const older = h!.engine.handle('sync.loadOlder', { folderId: inboxId });
    const syncs = [1, 2, 3].map(() => h!.engine.sessions.get(a.id).syncFolderById(inboxId));
    await Promise.all([older, ...syncs]);
    expect(st.max).toBe(1);
    expect(h!.inboxMessages(a.id)).toHaveLength(RECENT + OLD);
  });

  it('an error inside the locked section gives the lock back', async () => {
    await start();
    const a = await h!.addAccount({ syncDays: 30 });
    await waitForBootstrap(a.id);
    const inboxId = h!.folderByRole(a.id, 'inbox').id;
    const st = watchRuns(a.id);
    st.failNext = true;
    await expect(h!.engine.handle('sync.loadOlder', { folderId: inboxId })).rejects.toBeTruthy();
    const res = (await h!.engine.handle('sync.loadOlder', { folderId: inboxId })) as { fetched: number };
    expect(res.fetched).toBe(OLD);
    await h!.engine.sessions.get(a.id).syncFolderById(inboxId);
  });
});
