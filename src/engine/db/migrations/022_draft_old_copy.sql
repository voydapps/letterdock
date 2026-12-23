-- 022: a draft on the server without a Message-ID (written by another program) that was opened here.
--   A saved draft replaces its older copies by Message-ID; this one cannot be found that way, so its exact
--   place is kept: folder + UID + UIDVALIDITY (with another UIDVALIDITY the UID means another mail, and
--   nothing is deleted). message_id is the Message-ID that the draft got when it was opened here.
--   ready = 0: opened only. The copy on the server is still the only one: never delete it.
--   ready = 1: the new copy is on the server, or the draft was sent, scheduled or thrown away: delete it.
CREATE TABLE draft_old_copy (
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  message_id  TEXT NOT NULL,
  folder_id   INTEGER NOT NULL REFERENCES folder(id) ON DELETE CASCADE,
  uid         INTEGER NOT NULL,
  uidvalidity INTEGER NOT NULL,
  ready       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, message_id)
);
