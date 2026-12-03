-- Exact global daily caps (the rate-limit binding is per location and approximate). One row per UTC day and kind.
CREATE TABLE daily_caps (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, kind)
);
