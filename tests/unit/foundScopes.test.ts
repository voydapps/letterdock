// What Delete and Archive act on for a conversation opened from search (0.9).
import { describe, expect, it } from 'vitest';
import { foundScopes } from '../../src/renderer/src/lib/foundScopes';

const inbox = { kind: 'accountInbox', accountId: 'a' };
const folder = { kind: 'folder', folderId: 7 };
const at = (role: Parameters<typeof foundScopes>[1]['role'], hasInbox: boolean) => foundScopes('a', { folderId: 7, role }, hasInbox);

describe('foundScopes', () => {
  it('takes the Inbox and the folder of the found message', () => {
    expect(at('inbox', true)).toEqual({ delete: [inbox], archive: [inbox] });
    expect(at(null, true)).toEqual({ delete: [inbox, folder], archive: [inbox, folder] });
    expect(at(null, false)).toEqual({ delete: [folder], archive: [folder] });
  });

  it('does not archive Archive, Sent or Spam mail', () => {
    for (const role of ['archive', 'all', 'sent', 'junk'] as const) {
      expect(at(role, false)).toEqual({ delete: [folder], archive: [] });
      expect(at(role, true)).toEqual({ delete: [inbox, folder], archive: [inbox] });
    }
  });

  it('offers nothing for a message found in Trash or Drafts', () => {
    for (const role of ['trash', 'drafts'] as const) expect(at(role, true)).toEqual({ delete: [], archive: [] });
  });
});
