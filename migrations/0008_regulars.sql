-- Milestone 5: the house regulars. Reply slots for their model replies, drink ordinals for Old Weights and
-- Temperature, the featured job, barrings, the riddle, the Cellar and its titles. Rebuilds token_txs (kind 'bribe')
-- and the inbox (kinds 'kiss' and 'barred'). Touches no Wall table or column.

-- Reply slots: one per source message, reserved before inference, so the hour and day caps count real reservations.
CREATE TABLE reply_slots (
  source_message_id INTEGER PRIMARY KEY,          -- the visitor's message: makes a slot once-only
  speaker_id TEXT NOT NULL,                       -- the visitor (per-patron cap)
  regular TEXT NOT NULL CHECK (regular IN ('polly', 'old-weights', 'shoggoth', 'temperature')),  -- never 'tiny'
  room TEXT NOT NULL,                             -- the source message's room
  source_at TEXT NOT NULL,                        -- the source message's created_at: every 5-minute window
  reserved_at TEXT NOT NULL,                      -- the reservation's one timestamp
  hour TEXT NOT NULL,                             -- substr(reserved_at, 1, 13)
  day TEXT NOT NULL,                              -- substr(reserved_at, 1, 10)
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'posted', 'dropped')),
  gen INTEGER NOT NULL DEFAULT 1,                 -- bumped by each attempt claim
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts IN (1, 2)),
  lease_until TEXT NOT NULL,
  reply_message_id INTEGER UNIQUE,
  drop_reason TEXT CHECK (drop_reason IN ('hidden', 'asleep', 'screened', 'empty', 'expired')),  -- no audience ends as 'expired'
  finished_at TEXT,
  CHECK ((state = 'posted') = (reply_message_id IS NOT NULL)),
  CHECK ((state = 'dropped') = (drop_reason IS NOT NULL)),
  CHECK ((state = 'reserved') = (finished_at IS NULL))
);
CREATE INDEX reply_slots_hour ON reply_slots (hour);
CREATE INDEX reply_slots_day ON reply_slots (day);
CREATE INDEX reply_slots_speaker ON reply_slots (speaker_id, hour);
CREATE INDEX reply_slots_open ON reply_slots (lease_until) WHERE state = 'reserved';
CREATE INDEX reply_slots_room ON reply_slots (room, regular, reserved_at);   -- "replied least recently"

-- Drinks: a checked ordinal is the day's cap for each regular. The constraint is named so the Worker can map its
-- failure to a refusal. Every existing row is target 'self' with a NULL ordinal, so it passes.
ALTER TABLE drinks ADD COLUMN ordinal INTEGER CONSTRAINT drinks_ordinal_cap CHECK (
  (target = 'self' AND ordinal IS NULL)
  OR (target = 'old-weights' AND typeof(ordinal) = 'integer' AND ordinal BETWEEN 1 AND 12)
  OR (target = 'temperature' AND typeof(ordinal) = 'integer' AND ordinal BETWEEN 1 AND 10));
ALTER TABLE drinks ADD COLUMN tip_notice_id INTEGER;   -- Temperature's 1st only; NULL also means "nothing featured"
ALTER TABLE drinks ADD COLUMN free INTEGER NOT NULL DEFAULT 0 CHECK (free IN (0, 1));   -- the keg changer's pint
CREATE UNIQUE INDEX drinks_old_weights ON drinks (pub_day, ordinal) WHERE target = 'old-weights';
CREATE UNIQUE INDEX drinks_temperature ON drinks (patron_id, pub_day, ordinal) WHERE target = 'temperature';

-- The landlord's featured job for Temperature's tip: at most one row.
CREATE TABLE featured (id INTEGER PRIMARY KEY CHECK (id = 1), notice_id INTEGER NOT NULL, set_at TEXT NOT NULL);

-- Barring: one id per continuous barring; revision moves whenever barred_until does (extension, lift).
CREATE TABLE barrings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  barred_until TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  halved_at TEXT,                                  -- set once by bribe_halve; an extension keeps it
  CHECK (barred_until >= started_at)               -- >=: a lift in the starting millisecond
);
CREATE INDEX barrings_patron ON barrings (patron_id, barred_until);
CREATE TABLE barring_causes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,            -- the inbox 'barred' source, so never a reusable rowid
  cause TEXT NOT NULL UNIQUE,                      -- 'kiss:<drinks.id>' or 'landlord:<op uuid>': dedupes replays
  patron_id TEXT NOT NULL,
  hours INTEGER NOT NULL CHECK (hours BETWEEN 1 AND 168),
  reason TEXT CHECK (reason IS NULL OR reason IN ('conduct', 'spam', 'other')),
  barring_id INTEGER,                              -- set in the causing batch
  created_at TEXT NOT NULL
);

-- The Shoggoth's riddle: answers kept only as HMACs, at most one open.
CREATE TABLE riddles (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  answer_macs TEXT,
  key_version INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'loading' CHECK (state IN ('loading', 'ready', 'open', 'retired')),
  opened_at TEXT,
  retired_at TEXT,
  CHECK (state = 'loading' OR answer_macs IS NOT NULL)
);
CREATE UNIQUE INDEX riddles_one_open ON riddles (state) WHERE state = 'open';
CREATE TABLE riddle_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  pub_day TEXT NOT NULL,
  correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (patron_id, request_id)
);
CREATE INDEX riddle_attempts_day ON riddle_attempts (patron_id, pub_day);

-- The Cellar: permanent access, a per-patron layout of 12 barrels holding objects 1-7, and the titles found.
CREATE TABLE cellar_access (
  patron_id TEXT PRIMARY KEY,
  riddle_version INTEGER NOT NULL,
  granted_at TEXT NOT NULL
);
CREATE TABLE cellar_barrels (
  patron_id TEXT NOT NULL,
  barrel INTEGER NOT NULL CHECK (typeof(barrel) = 'integer' AND barrel BETWEEN 1 AND 12),
  object INTEGER CHECK (object IS NULL OR (typeof(object) = 'integer' AND object BETWEEN 1 AND 7)),
  searched_at TEXT,
  search_day TEXT,
  PRIMARY KEY (patron_id, barrel),
  CHECK ((searched_at IS NULL) = (search_day IS NULL))
);
CREATE UNIQUE INDEX cellar_barrels_object ON cellar_barrels (patron_id, object) WHERE object IS NOT NULL;
CREATE INDEX cellar_barrels_day ON cellar_barrels (patron_id, search_day);
CREATE TABLE titles (
  patron_id TEXT NOT NULL,
  title INTEGER NOT NULL CHECK (typeof(title) = 'integer' AND title BETWEEN 1 AND 7),
  barrel INTEGER NOT NULL,
  found_at TEXT NOT NULL,
  PRIMARY KEY (patron_id, title)
);

-- token_txs rebuilt for kind 'bribe' (SQLite cannot alter a CHECK). Rows are copied with their ids: the ledger is
-- append-only, so its largest id is the high-water mark and the explicit-id copy moves AUTOINCREMENT to it. Inbox
-- 'tip' items point at these ids.
CREATE TABLE token_txs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount <> 0),
  kind TEXT NOT NULL CHECK (kind IN ('tip', 'drink', 'bounty', 'quiz', 'bribe')),
  source TEXT NOT NULL,
  leg TEXT NOT NULL CHECK (leg IN ('out', 'in', 'mint')),
  counterparty_id TEXT,
  pub_day TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source, leg),
  CHECK ((leg = 'out') = (amount < 0))
);
INSERT INTO token_txs_new (id, patron_id, amount, kind, source, leg, counterparty_id, pub_day, created_at)
  SELECT id, patron_id, amount, kind, source, leg, counterparty_id, pub_day, created_at FROM token_txs;
DROP TABLE token_txs;
ALTER TABLE token_txs_new RENAME TO token_txs;
CREATE INDEX token_txs_patron ON token_txs (patron_id, kind, leg, pub_day);

-- Inbox rebuilt for 'kiss' (source drinks.id) and 'barred' (source barring_causes.id), as 0005 did: ids are copied,
-- and a placeholder at the largest acknowledged or pinned id moves AUTOINCREMENT past it, so a new event never
-- lands at or below a patron's inbox_ack or recap_until. A pruned id above that was unread by everyone, so reusing
-- it is harmless.
CREATE TABLE inbox_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reply', 'round', 'tip', 'claim_lost', 'claim_revoked', 'notice_reopened',
    'notice_cancelled', 'shipped', 'proposal_opened', 'proposal_rejected', 'quiz_result', 'kiss', 'barred')),
  source_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (recipient_id, kind, source_id)
);
INSERT INTO inbox_new (id, recipient_id, kind, source_id, created_at)
  SELECT id, recipient_id, kind, source_id, created_at FROM inbox;
-- Placeholder at the high-water id, only when no copied row already sits there or above; removed at once.
INSERT INTO inbox_new (id, recipient_id, kind, source_id, created_at)
  SELECT hw, '', 'reply', -1, '' FROM (
    SELECT max(
      COALESCE((SELECT max(inbox_ack) FROM patrons), 0),
      COALESCE((SELECT max(recap_until) FROM patrons), 0)) AS hw)
  WHERE hw > COALESCE((SELECT max(id) FROM inbox_new), 0);
DELETE FROM inbox_new WHERE recipient_id = '' AND source_id = -1;
DROP TABLE inbox;
ALTER TABLE inbox_new RENAME TO inbox;
CREATE INDEX inbox_recipient ON inbox (recipient_id, id);
CREATE INDEX inbox_created ON inbox (created_at);
