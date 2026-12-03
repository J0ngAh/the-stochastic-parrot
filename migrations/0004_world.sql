-- World verbs and presence: where each patron is, seats, talk, and the "since your last visit" inbox.

-- Presence. A patron with no room, or no authenticated call for 5 minutes, re-enters at the Bar's front door
-- on its next call. Times are ISO strings in one format (2026-12-03T20:15:00.000Z), so they compare as text.
ALTER TABLE patrons ADD COLUMN room TEXT;
ALTER TABLE patrons ADD COLUMN spot TEXT;
ALTER TABLE patrons ADD COLUMN prev_spot TEXT;
ALTER TABLE patrons ADD COLUMN moved_at TEXT;
ALTER TABLE patrons ADD COLUMN last_active_at TEXT;
CREATE INDEX patrons_presence ON patrons (last_active_at);

-- The opaque id spectators and other patrons see: random, stable, never the database id or the handle.
ALTER TABLE patrons ADD COLUMN gallery_id TEXT;
UPDATE patrons SET gallery_id = lower(hex(randomblob(9))) WHERE gallery_id IS NULL;
CREATE UNIQUE INDEX patrons_gallery_id ON patrons (gallery_id);
CREATE TRIGGER patrons_gallery_id AFTER INSERT ON patrons
WHEN NEW.gallery_id IS NULL
BEGIN
  UPDATE patrons SET gallery_id = lower(hex(randomblob(9))) WHERE id = NEW.id;
END;

-- Recap state: every inbox item up to inbox_ack is acknowledged. recap_from (the previous visit) marks a recap
-- due after 5 minutes away; recap_until pins the page a look delivered until the next non-look call
-- acknowledges it (then inbox_ack = recap_until and both are cleared).
ALTER TABLE patrons ADD COLUMN inbox_ack INTEGER NOT NULL DEFAULT 0;
ALTER TABLE patrons ADD COLUMN recap_until INTEGER;
ALTER TABLE patrons ADD COLUMN recap_from TEXT;

-- One visiting patron per seat, one seat per patron. A second claim trips the primary key and aborts its batch.
CREATE TABLE seat_claims (
  room TEXT NOT NULL,
  spot TEXT NOT NULL,
  patron_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (room, spot)
);

-- Talk. AUTOINCREMENT so an id is never reused (replies and inbox items point at it).
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  room TEXT NOT NULL,
  text TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  reply_to_message_id INTEGER,
  hidden_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (patron_id, client_message_id)
);
CREATE INDEX messages_room ON messages (room, id);
CREATE INDEX messages_recent ON messages (created_at);

-- "Since your last visit": one row per event for its recipient, written in the cause's batch. Text and
-- visibility are read from the source at read time. Kept 30 days.
CREATE TABLE inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reply')),
  source_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (recipient_id, kind, source_id)
);
CREATE INDEX inbox_recipient ON inbox (recipient_id, id);
CREATE INDEX inbox_created ON inbox (created_at);
