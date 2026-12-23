// The undo records live 10 minutes and only the newest 100 are kept (DESIGN-SPEC 0.8 C5).
import { afterEach, describe, expect, it } from 'vitest';
import { UNDO_MAX_STEPS, UNDO_WINDOW_MS, type ApplyActionRes } from '../../src/shared/ipc';
import { LightUndo } from '../../src/engine/messages/lightShared';
import { createHarness, waitFor, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';

let server: FakeImapServer | null = null;
let h: Harness | null = null;

afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = null;
  server = null;
});

describe('how long Undo works', () => {
  it('an action can be undone after 9 minutes, not after 11', async () => {
    let offset = 0;
    server = await startFakeImap({
      inbox: [1, 2].map((i) => ({ raw: rawMessage({ subject: `M ${i}` }) })),
    });
    h = await createHarness(server, { now: () => Date.now() + offset });
    const acc = await h.addAccount();
    await waitFor('inbox synced', () => h!.inboxMessages(acc.id).length === 2);
    await waitFor('folders listed', () => h!.engine.ctx.folders.rowByRole(acc.id, 'trash'));
    await h.engine.actions.drain();
    const [a, b] = h.inboxMessages(acc.id);
    const del = (id: number) =>
      h!.engine.handle('messages.apply', {
        messageIds: [id],
        action: { type: 'delete' },
      }) as Promise<ApplyActionRes>;
    const first = await del(a!.id);
    const second = await del(b!.id);
    await h.engine.actions.drain();

    offset = UNDO_WINDOW_MS - 60_000;
    await expect(
      h.engine.handle('messages.undo', { undoToken: first.undoToken }),
    ).resolves.toMatchObject({ restored: [a!.id] });
    offset = UNDO_WINDOW_MS + 60_000;
    await expect(
      h.engine.handle('messages.undo', { undoToken: second.undoToken }),
    ).rejects.toMatchObject({ appError: { code: 'NOT_FOUND' } });
  });

  it('says how many messages the token puts back, and an auto open does not count as opened', async () => {
    server = await startFakeImap({
      inbox: [1, 2].map((i) => ({ raw: rawMessage({ subject: `M ${i}` }) })),
    });
    h = await createHarness(server);
    const acc = await h.addAccount();
    await waitFor('inbox synced', () => h!.inboxMessages(acc.id).length === 2);
    await waitFor('folders listed', () => h!.engine.ctx.folders.rowByRole(acc.id, 'trash'));
    await h.engine.actions.drain();
    const [a, b] = h.inboxMessages(acc.id);
    const openedAt = (id: number) =>
      (
        h!.engine.ctx.db
          .prepare('SELECT opened_at AS o FROM body WHERE message_pk = ?')
          .get(id) as { o: number | null }
      ).o;
    // Opened by the app itself: fetched and cached, but not "opened", until it is asked for again.
    await h.engine.handle('messages.get', { messageId: a!.id, auto: true });
    expect(openedAt(a!.id)).toBeNull();
    await h.engine.handle('messages.get', { messageId: a!.id, auto: true });
    expect(openedAt(a!.id)).toBeNull();
    await h.engine.handle('messages.get', { messageId: a!.id });
    expect(openedAt(a!.id)).toBeTypeOf('number');

    // One of the two is already in the archive: the token holds only the other.
    const archive = (ids: number[]) =>
      h!.engine.handle('messages.apply', {
        messageIds: ids,
        action: { type: 'archive' },
      }) as Promise<ApplyActionRes>;
    await archive([a!.id]);
    const both = await archive([a!.id, b!.id]);
    expect(both.succeeded).toHaveLength(2);
    expect(both.undoCount).toBe(1);
  });

  it('keeps the newest 100 undo records of snooze, pin and mute', () => {
    const store = new LightUndo(() => 0);
    const tokens = Array.from({ length: UNDO_MAX_STEPS + 2 }, () => store.add(async () => []));
    expect(store.has(tokens[0]!)).toBe(false);
    expect(store.has(tokens[1]!)).toBe(false);
    expect(store.has(tokens[2]!)).toBe(true);
    expect(store.has(tokens.at(-1)!)).toBe(true);
  });
});
