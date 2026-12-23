// "Select all" in "Mail from this sender" takes what that list shows.
import { afterEach, describe, expect, it } from 'vitest';
import type { ListMessagesRes, SelectionSnapshot } from '../../src/shared/ipc';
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

describe('select all of one sender', () => {
  it('counts the same messages as the list', async () => {
    const from = 'Shop <news@shop.example>';
    server = await startFakeImap({
      inbox: [1, 2, 3]
        .map((i) => ({ raw: rawMessage({ subject: `S ${i}`, from }) }))
        .concat({ raw: rawMessage({ subject: 'other' }) }),
    });
    h = await createHarness(server);
    const acc = await h.addAccount();
    await waitFor('inbox synced', () => h!.inboxMessages(acc.id).length === 4);
    const scope = { kind: 'sender', address: 'news@shop.example' };
    const list = (await h.engine.handle('messages.list', {
      scope,
      cursor: null,
      limit: 50,
    })) as ListMessagesRes;
    const snap = (await h.engine.handle('selection.create', {
      scope,
      unreadOnly: false,
      grouped: false,
    })) as SelectionSnapshot;
    expect(list.items).toHaveLength(3);
    expect(snap.messages).toBe(3);
  });
});
