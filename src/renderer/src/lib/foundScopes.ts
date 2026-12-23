// Delete and Archive for a conversation opened from a search result (there is no list row to act on).
import type { AccountId, FolderId, FolderRole, ListScope } from '../../../shared/ipc';

export interface FoundScopes {
  delete: ListScope[];
  archive: ListScope[];
}

/**
 * Which views the action runs in: the Inbox, when the conversation has mail there, and the folder of the
 * message the user found, so that the open message goes too. Found in Trash or Drafts: nothing, so a button
 * never deletes for good. Archive leaves Sent, Archive and Spam mail where it is.
 */
export function foundScopes(accountId: AccountId, found: { folderId: FolderId; role: FolderRole | null | undefined }, hasInbox: boolean): FoundScopes {
  if (found.role === 'trash' || found.role === 'drafts') return { delete: [], archive: [] };
  const inbox: ListScope[] = hasInbox ? [{ kind: 'accountInbox', accountId }] : [];
  const own: ListScope[] = found.role === 'inbox' ? [] : [{ kind: 'folder', folderId: found.folderId }];
  const stays = found.role === 'sent' || found.role === 'archive' || found.role === 'all' || found.role === 'junk';
  return { delete: [...inbox, ...own], archive: [...inbox, ...(stays ? [] : own)] };
}
