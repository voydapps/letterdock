// Where Pin is offered (DESIGN-SPEC 3.13.6): folder lists and All inboxes. Not in Unread, Flagged,
// Snoozed, search, Outbox or Scheduled, and not while a filter is on (pins are ignored there).
import type { View } from '../store/ui';
import { neverUnread } from '../store/app';

export function canPinHere(view: View, unreadOnly = false): boolean {
  // Sent and Drafts have no "Unread only" filter, whatever was chosen in another folder.
  if (unreadOnly && !(view.kind === 'folder' && neverUnread(view.folderId))) return false;
  return view.kind === 'all' || view.kind === 'account' || view.kind === 'folder';
}
