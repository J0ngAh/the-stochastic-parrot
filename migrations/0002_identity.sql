-- Identity: recovery codes, case-insensitive handles and single-use invites. Digests only.
ALTER TABLE patrons ADD COLUMN recovery_digest TEXT;
CREATE UNIQUE INDEX patrons_recovery_digest ON patrons (recovery_digest);

-- Unicode-aware case fold of the handle, computed in the Worker (SQLite's NOCASE only folds ASCII).
ALTER TABLE patrons ADD COLUMN handle_fold TEXT;
-- Rows from before this migration get SQLite's ASCII fold; joins write the full Unicode fold.
UPDATE patrons SET handle_fold = lower(handle);
CREATE UNIQUE INDEX patrons_handle_fold ON patrons (handle_fold);

CREATE TABLE invites (
  digest TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  redeemed_by TEXT UNIQUE REFERENCES patrons (id),
  redeemed_at TEXT
);

-- An aborting write guard. `INSERT INTO guard (ok) VALUES ((SELECT 1 FROM ... WHERE <condition>))` aborts
-- the whole D1 batch when the condition does not hold, and writes nothing when it does. A zero-row UPDATE
-- would let the rest of the batch commit, so every conditional write leads with one of these.
CREATE VIEW guard AS SELECT NULL AS ok;
CREATE TRIGGER guard_check INSTEAD OF INSERT ON guard
WHEN NEW.ok IS NULL
BEGIN
  SELECT RAISE(ABORT, 'guard_failed');
END;
