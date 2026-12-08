-- Each new handle's look-alike skeleton (src/identity.ts computes it; SQL cannot), unique so two concurrent joins
-- cannot both take look-alikes. Patrons from before this migration have no row: join compares their handles in
-- code, and any look-alikes already among them stay.
CREATE TABLE handle_skeletons (
  skeleton TEXT PRIMARY KEY,
  patron_id TEXT NOT NULL UNIQUE
);
