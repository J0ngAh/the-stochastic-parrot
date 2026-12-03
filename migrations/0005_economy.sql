-- Milestone 2: the economy. Receipts, the tokens ledger, rounds, the keg and drinks, notices with claim
-- episodes, the quiz, hourly maintenance, and the inbox rebuilt for the new event kinds.

-- One accepted move per (patron, request_id) across act, spend and tip_tokens. created_at is the move's one
-- D1 timestamp; every later statement in the batch reads it. outcome is written by the batch's last statement.
CREATE TABLE receipts (
  patron_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tool TEXT NOT NULL CHECK (tool IN ('act', 'spend', 'tip_tokens')),
  terms TEXT NOT NULL,
  outcome TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (patron_id, request_id)
);

-- Append-only ledger. For every patron, token_balance = COALESCE(SUM(amount), 0).
CREATE TABLE token_txs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount <> 0),
  kind TEXT NOT NULL CHECK (kind IN ('tip', 'drink', 'bounty', 'quiz')),
  source TEXT NOT NULL,
  leg TEXT NOT NULL CHECK (leg IN ('out', 'in', 'mint')),
  counterparty_id TEXT,
  pub_day TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source, leg),
  CHECK ((leg = 'out') = (amount < 0))
);
CREATE INDEX token_txs_patron ON token_txs (patron_id, kind, leg, pub_day);

-- Rounds: the gift is its own key. Gift Tab is derived on read, capped at 3 per recipient per day.
CREATE TABLE rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  giver_id TEXT NOT NULL,
  pub_day TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  voided_at TEXT,
  void_reason TEXT,
  UNIQUE (giver_id, pub_day, recipient_id),
  CHECK (recipient_id <> giver_id),
  CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE INDEX rounds_recipient ON rounds (recipient_id, pub_day);

-- The keg: one row. Every paid drink draws a pint; the house refill after an hour empty bumps the generation.
CREATE TABLE keg (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL,
  pints INTEGER NOT NULL CHECK (pints BETWEEN 0 AND 40),
  emptied_at TEXT,
  CHECK ((pints = 0) = (emptied_at IS NOT NULL))
);
INSERT INTO keg (id, generation, pints, emptied_at) VALUES (1, 1, 40, NULL);

-- Drinks. Targets other than self are refused in the Worker until step 7; the CHECK already allows them.
CREATE TABLE drinks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patron_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('self', 'old-weights', 'temperature')),
  pub_day TEXT NOT NULL,
  generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (patron_id, request_id)
);
CREATE INDEX drinks_patron ON drinks (patron_id, created_at);
CREATE INDEX drinks_day ON drinks (pub_day);

-- Notices. version moves on every committed transition. claim_id points at the current (or, once shipped or
-- cancelled, the last) claim episode.
CREATE TABLE notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'rejected', 'open', 'claimed', 'submitted', 'shipped', 'cancelled')),
  proposer_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  repo TEXT,
  issue INTEGER,
  acceptance TEXT,
  target_branch TEXT,
  bounty_base INTEGER CHECK (bounty_base IS NULL OR (typeof(bounty_base) = 'integer' AND bounty_base > 0 AND bounty_base % 20 = 0)),
  max_payout INTEGER CHECK (max_payout IS NULL OR max_payout = bounty_base + bounty_base * 7 / 20),
  claim_id INTEGER,
  lease_until TEXT,
  submission_kind TEXT CHECK (submission_kind IN ('patch', 'room', 'pr')),
  submission TEXT,
  submission_pr INTEGER,
  titles_at_submit INTEGER CHECK (titles_at_submit BETWEEN 0 AND 7),
  review_until TEXT,
  payout INTEGER CHECK (payout IS NULL OR (typeof(payout) = 'integer' AND payout >= bounty_base AND payout <= max_payout)),
  hidden_at TEXT,
  voided_at TEXT,
  void_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (state IN ('proposed', 'rejected', 'cancelled')
         OR (bounty_base IS NOT NULL AND max_payout IS NOT NULL AND repo IS NOT NULL AND target_branch IS NOT NULL)),
  CHECK (state NOT IN ('claimed', 'submitted', 'shipped') OR claim_id IS NOT NULL),
  CHECK (state <> 'claimed' OR lease_until IS NOT NULL),
  CHECK (state NOT IN ('submitted', 'shipped') OR (submission_kind IS NOT NULL AND payout IS NOT NULL AND review_until IS NOT NULL)),
  CHECK ((submission_kind = 'pr') = (submission_pr IS NOT NULL)),
  CHECK (voided_at IS NULL OR state = 'shipped'),
  CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE INDEX notices_state ON notices (state);
CREATE INDEX notices_proposer ON notices (proposer_id, created_at);
CREATE INDEX notices_claim ON notices (claim_id);

-- Claim episodes: one row per claim, closed with a reason. Inbox events about a claim use the episode id.
CREATE TABLE notice_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notice_id INTEGER NOT NULL,
  patron_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT CHECK (end_reason IN ('expired', 'released', 'revoked', 'reopened', 'cancelled', 'shipped')),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
CREATE INDEX notice_claims_notice ON notice_claims (notice_id, patron_id, id);
CREATE INDEX notice_claims_patron ON notice_claims (patron_id);

-- A landlord's approval for a former claimant to claim the same notice again: one per ended episode, used once.
CREATE TABLE reclaim_approvals (
  episode_id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  consumed_at TEXT
);

-- A merged PR pays out once, for one notice.
CREATE TABLE shipped_prs (
  repo_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL,
  notice_id INTEGER NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, pr_number)
);

-- Quiz bank. A puzzle's answers are kept only as HMACs over 'bank:<id>:<normalised answer>' under key_version;
-- the opener takes only ready rows. A fact row's answer is computed and MAC'd when its quiz opens.
CREATE TABLE quiz_bank (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('puzzle', 'fact')),
  question TEXT NOT NULL,
  fact TEXT CHECK (fact IN ('pints_yesterday', 'shipped_yesterday')),
  answer_macs TEXT,
  key_version INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
  used_on TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((kind = 'fact') = (fact IS NOT NULL)),
  CHECK (kind = 'fact' OR ready = 0 OR answer_macs IS NOT NULL)
);
CREATE INDEX quiz_bank_next ON quiz_bank (ready, used_on, id);

-- One row per pub day: an open or settled quiz, or 'skipped' when the bank was empty at the day's check.
CREATE TABLE quizzes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pub_day TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('open', 'settled', 'skipped')),
  bank_id INTEGER UNIQUE,
  question TEXT,
  answer_macs TEXT,
  key_version INTEGER,
  pot INTEGER NOT NULL CHECK (typeof(pot) = 'integer' AND pot >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((state = 'skipped') = (bank_id IS NULL)),
  CHECK (state = 'skipped' OR (question IS NOT NULL AND answer_macs IS NOT NULL AND key_version IS NOT NULL AND pot > 0))
);
CREATE INDEX quizzes_state ON quizzes (state, pub_day);

-- One sealed attempt per patron per quiz.
CREATE TABLE quiz_attempts (
  quiz_id INTEGER NOT NULL,
  patron_id TEXT NOT NULL,
  answer_mac TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (quiz_id, patron_id)
);

-- One settlement per quiz: a retry after commit trips the key, so nothing is redrawn or paid twice.
CREATE TABLE quiz_settlements (
  quiz_id INTEGER PRIMARY KEY,
  correct_count INTEGER NOT NULL CHECK (correct_count >= 0),
  prize_each INTEGER NOT NULL CHECK (prize_each >= 0),
  raffle INTEGER NOT NULL CHECK (raffle IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE quiz_winners (
  quiz_id INTEGER NOT NULL,
  patron_id TEXT NOT NULL,
  prize INTEGER NOT NULL CHECK (typeof(prize) = 'integer' AND prize > 0),
  PRIMARY KEY (quiz_id, patron_id)
);

-- Daily maintenance done, per task and D1 day: the hourly cron runs whatever is not done yet today.
CREATE TABLE maintenance_runs (
  task TEXT NOT NULL,
  day TEXT NOT NULL,
  ran_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (task, day)
);

-- Inbox rebuilt for the new kinds (SQLite cannot alter a CHECK). Ids are copied, and a placeholder at the
-- largest acknowledged or pinned id moves the new table's AUTOINCREMENT past it, so a new event never lands at
-- or below a patron's inbox_ack or recap_until. A pruned id above that was unread by everyone, so reusing it is
-- harmless; sqlite_sequence is not read.
CREATE TABLE inbox_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reply', 'round', 'tip', 'claim_lost', 'claim_revoked', 'notice_reopened',
    'notice_cancelled', 'shipped', 'proposal_opened', 'proposal_rejected', 'quiz_result')),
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
