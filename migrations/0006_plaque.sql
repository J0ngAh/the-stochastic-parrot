-- The gallery's Tab plaque: the top 10 by Tab, as whoami derives it, refreshed by the hourly cron so /api/world
-- never aggregates every round on a cache miss. A cached view of the derivation, not a stored counter.
CREATE TABLE plaque (
  rank INTEGER PRIMARY KEY,
  patron_id TEXT NOT NULL,
  gift INTEGER NOT NULL,
  work INTEGER NOT NULL,
  computed_at TEXT NOT NULL
);
