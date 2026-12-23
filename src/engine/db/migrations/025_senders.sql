-- 025: fast clean-up (DESIGN-SPEC 0.8): who sends mail, choices for their next mail, and a History with undo.
--   Senders are exact addresses in lower case (a to z only, like COLLATE NOCASE).
--   "mail key" (mid): the Message-ID (for mail without one 'k:' + its fingerprint, shared/messageKey.ts), the date
--   and the size: two different mails can have the same Message-ID (a list copy and a direct copy).
--   Row ids are not used for that: SQLite gives them to other mail later.
ALTER TABLE message ADD COLUMN has_list INTEGER;  -- 1 = came with a List-Unsubscribe header

-- 0.7 wrote the UIDVALIDITY of folders that are never synced (All Mail of Gmail) only in kv; moves out of them need it.
UPDATE folder SET uidvalidity = (SELECT CAST(v AS INTEGER) FROM kv WHERE k = 'rows_checked:' || folder.id)
 WHERE uidvalidity IS NULL AND EXISTS (SELECT 1 FROM kv WHERE k = 'rows_checked:' || folder.id);

-- Everything needed to count and pick the mail of a sender, so 50,000 messages need no look into the table.
CREATE INDEX idx_msg_from ON message(from_addr COLLATE NOCASE, account_id, folder_id, flag_deleted, flag_draft,
  flag_flagged, pinned_at, snoozed_until, message_id, date_ms, internal_ms, size);

-- One row per received mail (Gmail shows one mail in several folders). It stays when Trash is emptied; 400 days.
-- Mail with an older date line stays a week: long enough to see that it came after a preview or a choice.
--   opened     : the user opened or read it. Not: "mark all as read", rules, clean-up.
--   quiet_read : one of those marked it as read, so a \Seen that the server reports later says nothing.
--   added_ms   : when it was first stored on this PC (0 = before this table existed). It only ever goes up from one
--                mail to the next, also when the clock of the PC is set back.
CREATE TABLE sender_mail (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  mid        TEXT NOT NULL,
  address    TEXT NOT NULL,
  name       TEXT,
  date_ms    INTEGER NOT NULL,
  opened     INTEGER NOT NULL DEFAULT 0,
  quiet_read INTEGER NOT NULL DEFAULT 0,
  has_list   INTEGER NOT NULL DEFAULT 0,
  added_ms   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, mid)
) WITHOUT ROWID;
CREATE INDEX idx_sender_mail ON sender_mail(address, date_ms, opened, has_list, name);

-- People the user wrote to or answered. Once known, always known: forgetting a suggestion, removing an
-- account or emptying a folder must not turn a person into a sender whose mail may be thrown away.
CREATE TABLE sender_person (address TEXT PRIMARY KEY) WITHOUT ROWID;
INSERT INTO sender_person (address) SELECT DISTINCT address FROM contact WHERE sent_count > 0;
INSERT INTO sender_person (address)
  SELECT DISTINCT lower(trim(from_addr)) FROM message
   WHERE flag_answered = 1 AND from_addr IS NOT NULL AND lower(trim(from_addr)) NOT IN (SELECT address FROM sender_person);
CREATE TRIGGER trg_person_contact_new AFTER INSERT ON contact WHEN NEW.sent_count > 0 BEGIN
  INSERT INTO sender_person (address) SELECT NEW.address WHERE NOT EXISTS (SELECT 1 FROM sender_person WHERE address = NEW.address);
END;
CREATE TRIGGER trg_person_contact AFTER UPDATE OF sent_count ON contact WHEN NEW.sent_count > 0 AND OLD.sent_count = 0 BEGIN
  INSERT INTO sender_person (address) SELECT NEW.address WHERE NOT EXISTS (SELECT 1 FROM sender_person WHERE address = NEW.address);
END;
CREATE TRIGGER trg_person_answered_new AFTER INSERT ON message WHEN NEW.flag_answered = 1 AND NEW.from_addr IS NOT NULL BEGIN
  INSERT INTO sender_person (address) SELECT lower(trim(NEW.from_addr))
   WHERE NOT EXISTS (SELECT 1 FROM sender_person WHERE address = lower(trim(NEW.from_addr)));
END;
CREATE TRIGGER trg_person_answered AFTER UPDATE OF flag_answered ON message
  WHEN NEW.flag_answered = 1 AND OLD.flag_answered = 0 AND NEW.from_addr IS NOT NULL BEGIN
  INSERT INTO sender_person (address) SELECT lower(trim(NEW.from_addr))
   WHERE NOT EXISTS (SELECT 1 FROM sender_person WHERE address = lower(trim(NEW.from_addr)));
END;

-- What happens to the next mail of a sender (all accounts). person_ok: the user said yes for a person.
--   created_at : 'trash' takes mail that was stored after it (compared with sender_mail.added_ms).
--   from_ms    : and that reached the server after this. The same moment, unless the clock of the PC was wrong.
CREATE TABLE sender_choice (
  address    TEXT PRIMARY KEY,
  mode       TEXT NOT NULL CHECK (mode IN ('trash','newest','age')),
  days       INTEGER CHECK ((mode = 'age') = (days IS NOT NULL)),
  created_at INTEGER NOT NULL,
  from_ms    INTEGER NOT NULL,
  person_ok  INTEGER NOT NULL DEFAULT 0,
  moved      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Mail the choices leave alone: they moved it once already (400 days), or the user put it into the Inbox or took it
-- out of Trash (by_user = 1, for good). It must still count when the account is removed and added again, so the row
-- does not belong to the account; the key is a hash of the account's address and the Message-ID, not readable.
CREATE TABLE cleanup_exempt (
  key      TEXT PRIMARY KEY,
  added_ms INTEGER NOT NULL,
  by_user  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- The quiet offer: mail of a sender that was deleted without being opened ([{"m":mail key,"t":ms}]).
CREATE TABLE sender_offer (
  address      TEXT PRIMARY KEY,
  deletes_json TEXT NOT NULL DEFAULT '[]',
  offered_at   INTEGER
) WITHOUT ROWID;

-- History: one entry per clean-up, one per sender and day for the choices. 30 days. The number is part of the
-- undo token, so it is never used twice.
--   count         : messages moved.   restored / gone : of those, back again / not in Trash any more.
--   choices_json  : what the choices of these senders were before this clean-up set new ones.
CREATE TABLE cleanup_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('clean','auto')),
  address      TEXT NOT NULL,
  name         TEXT,
  senders      INTEGER NOT NULL DEFAULT 1,
  mode         TEXT,
  days         INTEGER,
  day          TEXT,
  count        INTEGER NOT NULL DEFAULT 0,
  restored     INTEGER NOT NULL DEFAULT 0,
  gone         INTEGER NOT NULL DEFAULT 0,
  choices_json TEXT
);
CREATE INDEX idx_cleanup_log_day ON cleanup_log(address, day) WHERE kind = 'auto';

-- One row per moved message. state: 0 = in Trash, 1 = back, 2 = was not in Trash any more.
-- tried: an undo wanted this one back, but it is not sure where it is.
CREATE TABLE cleanup_item (
  id          INTEGER PRIMARY KEY,
  log_id      INTEGER NOT NULL REFERENCES cleanup_log(id) ON DELETE CASCADE,
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,                                        -- fingerprint, checked before anything is moved back
  message_id  TEXT,
  date_ms     INTEGER NOT NULL,
  size        INTEGER,                                              -- with the date: tells two mails with one Message-ID apart
  message_pk  INTEGER NOT NULL,
  folder_id   INTEGER REFERENCES folder(id) ON DELETE SET NULL,     -- where it was; empty when that folder was deleted
  folder_path TEXT NOT NULL,
  subject     TEXT NOT NULL DEFAULT '',
  state       INTEGER NOT NULL DEFAULT 0,
  tried       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_cleanup_item_log ON cleanup_item(log_id, state, tried);
CREATE INDEX idx_cleanup_item_key ON cleanup_item(key);
CREATE INDEX idx_cleanup_item_account ON cleanup_item(account_id);
CREATE INDEX idx_cleanup_item_folder ON cleanup_item(folder_id);
