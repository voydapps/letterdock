-- 020: a message leaves exactly once, or the user is told that it may have left.
--   outbox.data_at     : written right before the end of the message goes to the server. A row that was
--     'sending' when the app stopped can be sent again safely only when this is NULL.
--   outbox.accepted_at : the server said yes. From here on the message is never sent again; the row gets
--     the state 'sent' and only waits for its follow-up work.
--   outbox.settled     : 1 once the follow-up work on this PC is done (contacts, replied mark, draft).
--     What is left then is the copy in the Sent folder.
--   outbox.maybe_sent  : 1 with state 'failed': the connection broke after data_at, so the message may
--     have been sent. The user decides.
--   draft_state.source_key : fingerprint of the message this draft answers or forwards. Ids of deleted
--     messages are used again by SQLite; the fingerprint tells whether the id is still the same mail.
-- A row that an older version left in 'sending' may have been sent: it counts as handed over. Older versions
-- also queued a message again when the connection broke after the server had all of it. So a message that
-- was tried before, or that failed for lack of an answer, waits for the user now. (The texts are the ones
-- of 0.6 for "no answer", "no connection" and "unknown problem".)
ALTER TABLE outbox ADD COLUMN data_at INTEGER;
ALTER TABLE outbox ADD COLUMN accepted_at INTEGER;
ALTER TABLE outbox ADD COLUMN settled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN maybe_sent INTEGER NOT NULL DEFAULT 0;
UPDATE outbox SET data_at = created_at WHERE state = 'sending';
UPDATE outbox SET state = 'failed', maybe_sent = 1
 WHERE (state = 'queued' AND attempts > 0)
    OR (state = 'failed' AND (last_error LIKE 'The server took too long%' OR last_error LIKE 'Could not reach the mail server%'
        OR last_error LIKE 'Something went wrong while talking%'));
ALTER TABLE draft_state ADD COLUMN source_key TEXT;
