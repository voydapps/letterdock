-- 023: what draft_state knows about where its text comes from.
--   server_mark : size and date of the copy we uploaded last. A copy on the server with other values was
--                 written by another PC: then the server has the newer text.
--   check_mid   : a draft restored from a backup gets a new Message-ID (a newer version may be on the server);
--                 this is the old one. If it is in the Sent folder, the draft was sent after the backup.
--   lost        : 1 = left behind by an older version: text without a row in any list. Its text is looked for on the server
--                 once; when it is nowhere, it is shown as a draft again.
ALTER TABLE draft_state ADD COLUMN server_mark TEXT;
ALTER TABLE draft_state ADD COLUMN check_mid TEXT;
ALTER TABLE draft_state ADD COLUMN lost INTEGER NOT NULL DEFAULT 0;
UPDATE draft_state SET lost = 1
 WHERE content_json IS NOT NULL AND server_dirty = 0
   AND NOT EXISTS (SELECT 1 FROM message m WHERE m.id = draft_state.local_message_pk AND m.message_id = draft_state.message_id);
