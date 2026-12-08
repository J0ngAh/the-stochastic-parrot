-- A look of your own, and turning up. Schema only: no row is added or changed (0011 backfills visit days).
-- A patron with no looks row wears the default look; a row is a chosen look, all three parts or none. The ranges
-- are the catalogue in src/economy/looks.ts (shells are PATRON_COLOURS in src/snapshot.ts).
CREATE TABLE looks (
  patron_id TEXT PRIMARY KEY REFERENCES patrons (id),
  shell INTEGER NOT NULL CHECK (typeof(shell) = 'integer' AND shell BETWEEN 0 AND 11),
  visor INTEGER NOT NULL CHECK (typeof(visor) = 'integer' AND visor BETWEEN 0 AND 4),
  hat INTEGER NOT NULL CHECK (typeof(hat) = 'integer' AND hat BETWEEN 0 AND 13),
  updated_at TEXT NOT NULL
);

-- The last UTC pub day credited as a visit, and how many have been. Only presence writes them.
ALTER TABLE patrons ADD COLUMN visit_day TEXT;
ALTER TABLE patrons ADD COLUMN visit_days INTEGER NOT NULL DEFAULT 0;

-- token_txs rebuilt for kind 'look' (a paid change of look), exactly as 0009 rebuilt it for 'welcome'. Rows are
-- copied with their ids, so AUTOINCREMENT stays at the high-water mark that inbox 'tip' items point below.
CREATE TABLE token_txs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount <> 0),
  kind TEXT NOT NULL CHECK (kind IN ('tip', 'drink', 'bounty', 'quiz', 'bribe', 'welcome', 'look')),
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
