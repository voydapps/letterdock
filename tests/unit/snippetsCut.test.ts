// A connection that is gone gives an empty answer, not an error. Previews that were never read must not count as looked at.
import { expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { backfillSnippetBatch } from '../../src/engine/imap/snippets';
import { setupSync } from '../fakes/fakeImapClient';

it.each([['the structure', 1], ['the text', 2]])('the line is lost before the question for %s', async (_n, call) => {
  const s = setupSync();
  s.fake.add(1);
  await s.run();
  s.ctx.db.prepare("UPDATE message SET snippet = '', snippet_checked = 0").run();
  let n = 0;
  const client = {
    usable: true,
    mailbox: {},
    fetchAll: async () => {
      if (++n < call) return [{ uid: 1, bodyStructure: { type: 'text/plain', part: '1', encoding: '7bit' } }];
      client.usable = false;
      return [];
    },
  };
  await expect(backfillSnippetBatch(s.ctx, client as unknown as ImapFlow, s.folder())).rejects.toThrow();
  expect(s.ctx.db.prepare('SELECT snippet_checked FROM message').pluck().get()).toBe(0);
});
