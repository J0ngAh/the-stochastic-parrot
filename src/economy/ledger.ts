import type { At } from './receipts';

// The tokens ledger. Every balance change is a token_txs row and an UPDATE of patrons.token_balance in the same
// batch, both from one bound amount, so for every patron token_balance = SUM(token_txs.amount). token_txs is
// append-only and keyed UNIQUE (source, leg): `source` names the cause, so a retried mint or move cannot land
// twice. An overdraft trips CHECK (token_balance >= 0) and aborts the whole batch.

type Kind = 'tip' | 'drink' | 'bounty' | 'quiz' | 'bribe' | 'welcome' | 'look';
export type Leg = {
  patron: string;
  /** A positive whole number of tokens. */
  amount: number;
  kind: Kind;
  /** 'r:<payer_id>:<request_id>' for tips, drinks, bribes and changes of look, 'n:<notice_id>' for bounties, 'q:<quiz_id>:<patron_id>' for quiz prizes, 'j:<patron_id>' for the welcome grant. */
  source: string;
  counterparty?: string | null;
  /** The move's one timestamp; its pub day is the row's pub_day. */
  at: At;
};

function post(db: D1Database, leg: 'out' | 'in' | 'mint', l: Leg): D1PreparedStatement[] {
  if (!Number.isSafeInteger(l.amount) || l.amount <= 0) throw new Error('ledger amount must be a positive integer');
  const amount = leg === 'out' ? -l.amount : l.amount;
  return [
    // patron_id is NOT NULL, so a patron row that does not exist aborts the batch here rather than leaving a
    // ledger row with no balance behind it.
    db
      .prepare(
        `INSERT INTO token_txs (patron_id, amount, kind, source, leg, counterparty_id, pub_day, created_at)
         SELECT (SELECT id FROM patrons WHERE id = ?), ?, ?, ?, ?, ?, substr(t, 1, 10), t FROM (SELECT ${l.at.sql} AS t)`,
      )
      .bind(l.patron, amount, l.kind, l.source, leg, l.counterparty ?? null, ...l.at.binds),
    db.prepare('UPDATE patrons SET token_balance = token_balance + ? WHERE id = ?').bind(amount, l.patron),
  ];
}

/** Takes tokens from a patron (an `out` leg). An overdraft aborts the batch: refuse it as insufficient_tokens. */
export const debit = (db: D1Database, l: Leg) => post(db, 'out', l);
/** Gives a patron the tokens another patron's `out` leg took, under the same source (an `in` leg). */
export const credit = (db: D1Database, l: Leg) => post(db, 'in', l);
/** Creates tokens: a shipped notice's bounty, a quiz prize or the welcome grant at join. */
export const mint = (db: D1Database, l: Leg) => post(db, 'mint', l);

/** Every patron whose balance differs from the sum of its ledger rows, never-funded patrons included. */
export const RECONCILE = `SELECT p.id, p.token_balance, COALESCE(t.s, 0) AS ledger
  FROM patrons p LEFT JOIN (SELECT patron_id, SUM(amount) AS s FROM token_txs GROUP BY patron_id) t ON t.patron_id = p.id
  WHERE p.token_balance <> COALESCE(t.s, 0)`;

export async function reconcile(db: D1Database): Promise<{ id: string; token_balance: number; ledger: number }[]> {
  return (await db.prepare(RECONCILE).all<{ id: string; token_balance: number; ledger: number }>()).results;
}
