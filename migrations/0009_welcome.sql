-- token_txs rebuilt for kind 'welcome' (the grant minted at join), exactly as 0008 rebuilt it for 'bribe'. Schema
-- only: no row is added or changed. Rows are copied with their ids, so AUTOINCREMENT stays at the high-water mark
-- that inbox 'tip' items point below.
CREATE TABLE token_txs_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount <> 0),
  kind TEXT NOT NULL CHECK (kind IN ('tip', 'drink', 'bounty', 'quiz', 'bribe', 'welcome')),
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
