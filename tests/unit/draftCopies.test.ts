// Which copies of a draft on the server are ours (smtp/draftCopies.ts), and how that is written down.
import { describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { ComposeRepo } from '../../src/engine/db/repos/composeRepo';
import { markOf, markWord, sortCopies, uidWord, uploadMark } from '../../src/engine/smtp/draftCopies';
import { makeAccount, makeCtx } from '../helpers';

const DATE = Date.parse('2026-12-20T10:00:05Z');
const RAW = Buffer.from('Date: Sun, 20 Dec 2026 10:00:05 +0000\r\nMessage-ID: <a@x>\r\n\r\ntext');

/** `copies`: uid -> size and date the server tells. */
const server = (copies: Record<number, { size: number; date: number }>) => {
  const asked: string[] = [];
  const client = {
    usable: true,
    mailbox: {},
    fetchAll: async (range: string) => {
      asked.push(range);
      return Object.entries(copies)
        .filter(([uid]) => range.split(',').includes(uid))
        .map(([uid, c]) => ({ uid: Number(uid), size: c.size, internalDate: new Date(c.date), flags: new Set<string>(), envelope: { messageId: '<a@x>', date: new Date(c.date) } }));
    },
  };
  return { client: client as unknown as ImapFlow, asked };
};

describe('copies of a draft on the server', () => {
  it('ours by UID (nothing is asked), by size and date, and all others', async () => {
    const s = server({ 1: { size: 5, date: 0 }, 3: { size: RAW.length, date: DATE }, 5: { size: RAW.length + 1, date: DATE }, 7: { size: RAW.length, date: DATE + 1000 } });
    const known = new Set([uidWord(9, 1), markWord(uploadMark(RAW, true))]);
    const got = await sortCopies(s.client, 9, [1, 3, 5, 7], known, true);
    expect(got.ours.sort()).toEqual([1, 3]);
    expect(got.others.map((m) => m.uid)).toEqual([5, 7]);
    expect(s.asked).toEqual(['3,5,7']);
    // The same UID after the server numbered the folder again is another mail.
    expect((await sortCopies(s.client, 10, [1], known, true)).ours).toEqual([]);
  });

  it('a server that only guesses the size (Exchange): the date decides', async () => {
    const s = server({ 3: { size: 1234, date: DATE }, 7: { size: 1234, date: DATE + 1000 } });
    const got = await sortCopies(s.client, 9, [3, 7], new Set([markWord(uploadMark(RAW, false))]), false);
    expect(got.ours).toEqual([3]);
    expect(got.others.map((m) => m.uid)).toEqual([7]);
  });

  it('a connection that breaks is no answer', async () => {
    const s = server({});
    (s.client as { usable: boolean }).usable = false;
    await expect(sortCopies(s.client, 9, [3], new Set(), true)).rejects.toThrow();
  });
});

describe('the order to delete copies', () => {
  const setup = () => {
    const t = makeCtx();
    t.ctx.accounts.insert(makeAccount(), 1);
    return { ...t, repo: new ComposeRepo(t.db) };
  };

  it('a second order adds to the first; an order of an older version stays "every copy"', () => {
    const { repo, db } = setup();
    repo.addTombstone('acc-1', '<a@x>', 1, ['u:9:1']);
    repo.addTombstone('acc-1', '<a@x>', 2, [markWord(markOf(5, 6000))]);
    expect(repo.tombstone('acc-1', '<a@x>')).toEqual({ known: new Set(['u:9:1', 'm:5|6']) });
    db.prepare("INSERT INTO draft_tombstone (account_id, message_id, created_at) VALUES ('acc-1', '<old@x>', 1)").run();
    repo.addTombstone('acc-1', '<old@x>', 2, ['u:9:1']);
    expect(repo.tombstone('acc-1', '<old@x>')).toEqual({ known: null });
    expect(repo.tombstone('acc-1', '<none@x>')).toBeNull();
  });

  it('the draft is saved again (a cancelled schedule): the next upload replaces those copies', () => {
    const { repo } = setup();
    repo.addTombstone('acc-1', '<a@x>', 1, ['u:9:1']);
    repo.upsertDraft({
      draft_id: 'd', account_id: 'acc-1', mode: 'new', source_message_pk: null, in_reply_to: null, references_h: null, message_id: '<a@x>',
      content_json: '{}', server_folder_id: null, updated_at: 1, local_message_pk: null, server_dirty: 1, rev: 1,
    });
    expect(repo.hasTombstone('acc-1', '<a@x>')).toBe(false);
    expect(repo.draft('d')!.known_copies).toBe('u:9:1');
  });
});
