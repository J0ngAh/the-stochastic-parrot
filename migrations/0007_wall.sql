-- The Wall (BTC tips): the pool of public tip-jar addresses, entries with separate payment and moderation states,
-- every output seen paying a pool address, explorer back-off, and the recap's pin on Wall publications.

-- Public receive addresses exported from a dedicated watch-only wallet (index 0 is its test address, never loaded).
-- An address is free until one draft batch assigns it; it is never cleared, deleted or reassigned.
CREATE TABLE wall_addresses (
  address TEXT PRIMARY KEY,
  wallet_index INTEGER NOT NULL UNIQUE CHECK (wallet_index >= 1),
  loaded_at TEXT NOT NULL,
  entry_id INTEGER UNIQUE
);
CREATE INDEX wall_addresses_free ON wall_addresses (wallet_index) WHERE entry_id IS NULL;

CREATE TABLE wall_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pay_id TEXT NOT NULL UNIQUE,
  author_patron_id TEXT REFERENCES patrons (id),
  request_id TEXT,
  edit_digest TEXT UNIQUE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 32),
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 280),
  address TEXT NOT NULL UNIQUE REFERENCES wall_addresses (address),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  payment TEXT NOT NULL DEFAULT 'awaiting'
    CHECK (payment IN ('awaiting', 'seen', 'paid', 'final', 'expired', 'reversed')),
  pay_rev INTEGER NOT NULL DEFAULT 0,
  qualifying_sats INTEGER NOT NULL DEFAULT 0,
  confirmed_sats INTEGER NOT NULL DEFAULT 0,
  mempool_sats INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  publish_seq INTEGER UNIQUE,
  reversed_at TEXT,
  moderation TEXT NOT NULL DEFAULT 'visible' CHECK (moderation IN ('visible', 'hidden', 'review')),
  mod_version INTEGER NOT NULL DEFAULT 0,
  mod_reason TEXT CHECK (mod_reason IN ('screen_miss', 'private_info', 'abuse', 'spam', 'other')),
  mod_at TEXT,
  next_check_at TEXT,
  poll_gen INTEGER NOT NULL DEFAULT 0,
  poll_lease_until TEXT,
  checked_at TEXT,
  manual_check_at TEXT,
  CHECK ((author_patron_id IS NULL) = (request_id IS NULL)),
  UNIQUE (author_patron_id, request_id)
);
CREATE INDEX wall_entries_due ON wall_entries (next_check_at) WHERE next_check_at IS NOT NULL;
CREATE INDEX wall_entries_created ON wall_entries (created_at);
CREATE INDEX wall_entries_author ON wall_entries (author_patron_id, created_at);

-- Every output seen paying a pool address, keyed once whichever explorer (or the landlord) reported it.
CREATE TABLE wall_outputs (
  txid TEXT NOT NULL CHECK (length(txid) = 64 AND txid NOT GLOB '*[^0-9a-f]*'),
  vout INTEGER NOT NULL CHECK (vout >= 0),
  address TEXT NOT NULL REFERENCES wall_addresses (address),
  value_sats INTEGER NOT NULL CHECK (value_sats > 0),
  status TEXT NOT NULL CHECK (status IN ('mempool', 'confirmed', 'gone')),
  block_height INTEGER,
  block_hash TEXT CHECK (block_hash IS NULL OR (length(block_hash) = 64 AND block_hash NOT GLOB '*[^0-9a-f]*')),
  corroborated_gen INTEGER,
  source TEXT NOT NULL CHECK (source IN ('explorer', 'landlord')),
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (txid, vout),
  CHECK ((status = 'confirmed') = (block_height IS NOT NULL))
);
CREATE INDEX wall_outputs_address ON wall_outputs (address);

-- An explorer that answered 429 is treated as pending by every poll until `until`.
CREATE TABLE wall_explorer_backoff (
  explorer TEXT PRIMARY KEY,
  until TEXT NOT NULL
);

-- The recap's count of new Wall entries, pinned and acknowledged with the inbox page, in publication order.
ALTER TABLE patrons ADD COLUMN wall_ack_seq INTEGER;
ALTER TABLE patrons ADD COLUMN recap_wall_seq INTEGER;
