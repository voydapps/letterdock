-- 024: which copies of a draft in the Drafts folder on the server are ours. Another PC saves the same draft
--   under the same Message-ID, so the Message-ID alone does not tell: a copy that is not in this list may hold
--   newer text of the other PC, and is never deleted. A list of words with a space between them:
--     u:<UIDVALIDITY>:<UID>   a copy that was uploaded, or opened, here
--     m:<word>                the random word in the header X-Letterdock-Copy of an upload (written down before
--                             the upload starts, because the answer of the server can get lost)
--   (draft_state.server_mark holds that word of the last upload now; before 0.7 it was a size and a date.)
--   draft_state     : the copies this text replaces.
--   draft_tombstone : the copies to delete. NULL = ordered by a version before 0.7, which did not know: every
--                     copy with this Message-ID.
ALTER TABLE draft_state ADD COLUMN known_copies TEXT;
ALTER TABLE draft_tombstone ADD COLUMN known_copies TEXT;
