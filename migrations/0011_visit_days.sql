-- Backfills visit days (0010) from the UTC days a patron left a trace of its own calls on: lines it said (never a
-- house regular's), receipts of its accepted moves, rounds it gave, and its last active day. A lower bound: a
-- visit that only read left nothing. Tips, gifts, bounties and the welcome grant come without a call, so they are
-- not counted. Only where visit_day is still NULL, so a count the new code has already moved is never overwritten.
UPDATE patrons SET visit_days = v.n, visit_day = v.last
FROM (
  SELECT patron_id, COUNT(*) AS n, max(d) AS last FROM (
    SELECT patron_id, substr(created_at, 1, 10) AS d FROM messages WHERE patron_id NOT LIKE 'house:%'
    UNION SELECT patron_id, substr(created_at, 1, 10) FROM receipts
    UNION SELECT giver_id, substr(created_at, 1, 10) FROM rounds
    UNION SELECT id, substr(last_active_at, 1, 10) FROM patrons WHERE last_active_at IS NOT NULL
  ) GROUP BY patron_id
) v
WHERE v.patron_id = patrons.id AND patrons.visit_day IS NULL;
