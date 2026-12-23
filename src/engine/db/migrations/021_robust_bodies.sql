-- 021: mail that cannot be read, and a cheap cache size.
--   message.body_tries         : how often reading the body was started and not finished. Counted BEFORE
--                                the message is parsed, so a crash or a hang counts too; a success sets it
--                                back to 0. From 2 on, no background job touches the message again.
--   message.body_tries_version : the app version of the last try (a new version may try once more).
--   body.incomplete            : 1 = only a plain-text version is stored, because the message could not be
--                                read completely.
-- The index holds everything the cache size and the clean-up order need, so neither has to walk through
-- the stored bodies (up to 2 GB) any more.
ALTER TABLE message ADD COLUMN body_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE message ADD COLUMN body_tries_version TEXT;
ALTER TABLE body ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_body_cache ON body(opened_at, size_bytes, raw_bytes);
