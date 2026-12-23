// Which copies of a draft on the server are ours (smtp/draftCopies.ts), and how that is written down.
import { describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { ComposeRepo } from '../../src/engine/db/repos/composeRepo';
import { lastWithDate, markUpload, markWord, sortCopies, uidWord } from '../../src/engine/smtp/draftCopies';
import { makeAccount, makeCtx } from '../helpers';

const RAW = Buffer.from('Date: Sun, 20 Dec 2026 10:00:05 +0000\r\nMessage-ID: <a@x>\r\n\r\ntext');
const DATE = Date.parse('2026-12-20T10:00:05Z');

/** `copies`: uid -> the word in the header. All have the same size and date. */
const server = (copies: Record<number, string | null>) => {
  const asked: string[] = [];
  const client = {
    usable: true,
    mailbox: {},
    fetchAll: async (range: string) => {
      asked.push(range);
      return Object.entries(copies)
        .filter(([uid]) => range.split(',').includes(uid))
        .map(([uid, word]) => ({
          uid: Number(uid), size: 5, internalDate: new Date(DATE), flags: new Set<string>(), envelope: { messageId: '<a@x>', date: new Date(DATE) },
          headers: Buffer.from(`References: <r@x>\r\n${word ? `X-Letterdock-Copy: ${word}\r\n` : ''}\r\n`),
        }));
    },
  };
  return { client: client as unknown as ImapFlow, asked };
};

describe('copies of a draft on the server', () => {
  it('ours by UID (nothing is asked) or by the word; the same size and date is not enough', async () => {
    const { raw, mark } = markUpload(RAW);
    expect(raw.toString()).toBe(`X-Letterdock-Copy: ${mark}\r\n${RAW.toString()}`);
    expect(markUpload(RAW).mark).not.toBe(mark);
    const s = server({ 1: null, 3: mark, 5: null, 7: 'other-pc' });
    const known = new Set([uidWord(9, 1), markWord(mark)]);
    const got = await sortCopies(s.client, 9, [1, 3, 5, 7], known);
    expect(got.ours.sort()).toEqual([1, 3]);
    expect(got.others.map((m) => m.uid)).toEqual([5, 7]);
    expect(s.asked).toEqual(['3,5,7']);
    expect(lastWithDate(raw, got)).toBe(5); // 7 has a word: another PC wrote it
    // The same UID after the server numbered the folder again is another mail.
    expect((await sortCopies(s.client, 10, [1], known)).ours).toEqual([]);
  });

  it('a connection that breaks is no answer', async () => {
    const s = server({});
    (s.client as { usable: boolean }).usable = false;
    await expect(sortCopies(s.client, 9, [3], new Set())).rejects.toThrow();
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
    repo.addTombstone('acc-1', '<a@x>', 2, [markWord('w')]);
    expect(repo.tombstone('acc-1', '<a@x>')).toEqual({ known: new Set(['u:9:1', 'm:w']) });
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

  it('many uploads that the server refuses do not push out the words that count, and the list stays small', () => {
    const { repo } = setup();
    repo.upsertDraft({
      draft_id: 'd', account_id: 'acc-1', mode: 'new', source_message_pk: null, in_reply_to: null, references_h: null, message_id: '<a@x>',
      content_json: '{}', server_folder_id: null, updated_at: 1, local_message_pk: null, server_dirty: 1, rev: 1,
    });
    const words = () => repo.draft('d')!.known_copies!.split(' ');
    repo.addKnownCopies('d', ['u:9:1', 'm:lost']); // the answer to this upload got lost: the copy may be there
    for (let i = 0; i < 300; i++) {
      repo.addKnownCopies('d', [`m:no${i}`]);
      repo.uploadRefused('d', `m:no${i}`, true);
    }
    expect(words()).toEqual(['u:9:1', 'm:lost']);
    // "Busy, try again": a few servers keep the copy all the same.
    for (let i = 0; i < 300; i++) {
      repo.addKnownCopies('d', [`m:busy${i}`]);
      repo.uploadRefused('d', `m:busy${i}`, false);
    }
    expect(words()).toEqual(expect.arrayContaining(['u:9:1', 'm:lost', 'm:busy299']));
    expect(words().length).toBeLessThanOrEqual(60);
    // Many copies by number do not push out the words either.
    repo.addKnownCopies('d', Array.from({ length: 300 }, (_, i) => `u:9:${i + 2}`));
    expect(words()).toEqual(expect.arrayContaining(['m:lost', 'u:9:301']));
    expect(words().length).toBeLessThanOrEqual(60);
  });
});
