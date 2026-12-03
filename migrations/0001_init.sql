-- Patrons. Only digests of credentials are stored; the key itself is shown once at join.
CREATE TABLE patrons (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
  key_digest TEXT NOT NULL UNIQUE,
  credential_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  token_balance INTEGER NOT NULL DEFAULT 0 CHECK (token_balance >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
