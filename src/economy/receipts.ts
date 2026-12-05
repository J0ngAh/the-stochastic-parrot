import type { CallToolResult } from '@modelcontextprotocol/server';
import { isGuardFailure, type Patron, TINY, writeGuard } from '../auth';
import { fail, ok } from '../respond';
import { clock, credentialStale, presence } from '../verbs';
import { activeBarring, barred, notBarred, onPavementList } from './barring';

// Receipt-backed patron moves (tip, drink, every act that writes). One accepted move per (patron, request_id)
// across act, spend and tip_tokens. The receipt is read first: found with the same terms, the move replays its
// stored outcome; with other terms, it is a conflict. Otherwise one batch runs:
//   [writeGuard, INSERT receipt (the move's one D1 timestamp), not barred at that time (unless the move is on the
//    pavement list), the move's statements, presence + ack, UPDATE receipt SET outcome, SELECT outcome]
// The keyed insert comes before every business guard, so a concurrent twin trips the key and replays. A refused
// move rolls back whole and stores nothing, so the same request_id may be tried again later.

/** A SQL expression with its own positional binds, spliced into a larger statement. */
export type At = { sql: string; binds: unknown[] };

/** The move's one timestamp, read back from its receipt; every statement after the receipt insert uses it. */
export const receiptTime = (p: Patron, requestId: string): At => ({
  sql: '(SELECT created_at FROM receipts WHERE patron_id = ? AND request_id = ?)',
  binds: [p.id, requestId],
});
/** The pub day of a time expression. */
export const dayOf = (at: At): At => ({ sql: `substr(${at.sql}, 1, 10)`, binds: at.binds });

export type Terms = { tool: 'act' | 'spend' | 'tip_tokens' } & Record<string, unknown>;
export type Refusal = { code: string; message: string; untrusted?: Record<string, unknown> };
export type Accepted = { outcome: Record<string, unknown>; replayed: boolean };
export type Result = Accepted | Refusal;
export const refused = (r: Result): r is Refusal => 'code' in r;

export type Move = {
  /** Validated, normalised inputs: the tool, the action_id or spend kind, and every term that shapes the move. */
  terms: Terms;
  /** After the receipt insert: any second keyed insert, the room guard, eligibility guards, then effects. */
  statements: D1PreparedStatement[];
  /** The outcome JSON (server-owned facts only), e.g. `json_object('balance', ...)`. */
  outcome: At;
  /** After a guard failure with no receipt: one advisory read that names the failed condition. */
  explain: () => Promise<Refusal>;
  /** Constraint failures this move refuses with, by a piece of D1's message (e.g. 'quiz_attempts'). */
  constraints?: [needle: string, refusal: Refusal][];
};

export const REFUSALS = {
  conflict: { code: 'conflict', message: 'That request_id was already used for a different move. Use a new one.' },
  stale: { code: 'stale_credential', message: TINY.stale },
  tryAgain: {
    code: 'try_again',
    message: 'That move may or may not have gone through. Send it again with the same request_id to find out.',
  },
  insufficient: { code: 'insufficient_tokens', message: 'Not enough pub tokens for that.' },
  unknownPatron: { code: 'unknown_patron', message: 'No such patron.' },
  wrongDay: { code: 'wrong_day', message: "pub_day must be today's UTC date (YYYY-MM-DD) for a new move." },
} satisfies Record<string, Refusal>;

/** Canonical JSON: object keys sorted at every depth, undefined dropped, so equal terms compare as equal text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * An accepted replay renews presence and acknowledges the recap at the current time, in a small batch led by
 * writeGuard; no business guard runs. Shared with rounds, whose gift row is their key.
 */
export async function replay(db: D1Database, p: Patron, outcome: Record<string, unknown>): Promise<Result> {
  try {
    await db.batch([writeGuard(db, p), ...presence(db, p, clock(), 'ack')]);
  } catch (error) {
    if (isGuardFailure(error)) return REFUSALS.stale;
    throw error;
  }
  return { outcome, replayed: true };
}

type Stored = { terms: string; outcome: string };
const readReceipt = (db: D1Database, p: Patron, requestId: string) =>
  db.prepare('SELECT terms, outcome FROM receipts WHERE patron_id = ? AND request_id = ?').bind(p.id, requestId).first<Stored>();

/** A found receipt: the same terms replay, other terms conflict. */
const settle = (db: D1Database, p: Patron, found: Stored, terms: string): Promise<Result> =>
  found.terms === terms ? replay(db, p, JSON.parse(found.outcome)) : Promise.resolve(REFUSALS.conflict);

// A constraint no move expects, or broken SQL: a bug to surface, never a retryable refusal.
export const bug = (error: unknown) => /SQLITE_CONSTRAINT|SQLITE_ERROR/.test(String(error));

/**
 * What a failed keyed batch means. `reread` reads the move's own key again: it returns the replay or conflict
 * when the key exists, null when it does not. Order: credential, the move's own key, then the condition.
 */
export async function afterFailure(
  db: D1Database,
  p: Patron,
  error: unknown,
  how: {
    key: string;
    reread: () => Promise<Result | null>;
    explain: () => Promise<Refusal>;
    constraints?: [string, Refusal][];
    /** A move a barred patron may not make: a barring now answers before the move's own explanation. */
    gated?: boolean;
  },
): Promise<Result> {
  const text = String(error);
  if (isGuardFailure(error)) {
    if (await credentialStale(p, db)) return REFUSALS.stale;
    const settled = await how.reread();
    if (settled) return settled;
    // No move's own explain knows barrings, and a barred patron fails their room guards too. A pavement move keeps
    // its real refusal, which a barred patron needs to recover.
    const barring = how.gated ? await activeBarring(db, p.id) : null;
    return barring ? barred(barring) : how.explain();
  }
  // A concurrent twin committed first: its row answers.
  if (text.includes(how.key)) return (await how.reread()) ?? REFUSALS.tryAgain;
  if (text.includes('token_balance')) return REFUSALS.insufficient;
  // A ledger leg whose patron does not exist (ledger.ts resolves the id by subquery into a NOT NULL column).
  if (text.includes('token_txs.patron_id')) return REFUSALS.unknownPatron;
  const mapped = how.constraints?.find(([needle]) => text.includes(needle));
  if (mapped) return mapped[1];
  if (bug(error)) throw error;
  // A lost response or a timeout: the batch may or may not have committed. Only the key can tell.
  try {
    return (await how.reread()) ?? REFUSALS.tryAgain;
  } catch {
    return REFUSALS.tryAgain;
  }
}

/** Runs one receipt-backed move for patron `p` under the caller's `requestId`. */
export async function runMove(db: D1Database, p: Patron, requestId: string, move: Move): Promise<Result> {
  const terms = canonical(move.terms);
  const gated = !onPavementList(move.terms);
  const reread = async () => {
    const found = await readReceipt(db, p, requestId);
    return found ? settle(db, p, found, terms) : null;
  };
  const found = await readReceipt(db, p, requestId);
  if (found) return settle(db, p, found, terms);

  const receipt = [p.id, requestId] as const;
  let results: D1Result[];
  try {
    results = await db.batch([
      writeGuard(db, p),
      db.prepare('INSERT INTO receipts (patron_id, request_id, tool, terms) VALUES (?, ?, ?, ?)').bind(...receipt, move.terms.tool, terms),
      ...(gated ? [notBarred(db, p.id, receiptTime(p, requestId))] : []),
      ...move.statements,
      ...presence(db, p, clock(), 'ack'),
      db
        .prepare(`UPDATE receipts SET outcome = ${move.outcome.sql} WHERE patron_id = ? AND request_id = ?`)
        .bind(...move.outcome.binds, ...receipt),
      db.prepare('SELECT outcome FROM receipts WHERE patron_id = ? AND request_id = ?').bind(...receipt),
    ]);
  } catch (error) {
    return afterFailure(db, p, error, {
      key: 'receipts.patron_id, receipts.request_id',
      reread,
      explain: move.explain,
      constraints: move.constraints,
      gated,
    });
  }
  const row = results.at(-1)!.results[0] as { outcome: string };
  return { outcome: JSON.parse(row.outcome), replayed: false };
}

/**
 * The tool answer for a receipt-backed move: the refusal, or the outcome with `receipt_id` (the caller's
 * request_id) and `replayed`. `render` adds patron text, resolved now with current visibility, and only inside
 * untrusted_patron_data.
 */
export async function answer(
  requestId: string,
  result: Result,
  render: (outcome: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
): Promise<CallToolResult> {
  if (refused(result)) return fail(result.code, result.message, result.untrusted);
  const body = await render(result.outcome);
  return ok({ receipt_id: requestId, replayed: result.replayed, untrusted_patron_data: {}, ...body });
}
