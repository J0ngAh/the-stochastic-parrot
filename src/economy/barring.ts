import { guard, TINY } from '../auth';
import type { At, Refusal } from './receipts';

// The barred gate. A barring is active at time X while its barred_until > X; expiry is lazy (nothing runs when one
// ends). It is never read into the gate, since a stored end time means nothing alone: every place that needs it
// reads it fresh, at its own clock. A barred patron is always on the pavement (a reset never takes anyone off it).

// What a barred patron may still do from the pavement: the two bribes, the visitor list a bribe bought, and give
// back or hand in work it has claimed. Every other move is refused `barred`; `say` has no barring check at all.
const PAVEMENT = new Set(['spend:bribe_halve', 'spend:bribe_whos_in', 'act:whos_in', 'act:release_notice', 'act:submit_notice']);

/** True for a move on the pavement list, from its receipt terms (`{tool, action_id}` or `{tool, kind}`). */
export const onPavementList = (terms: { tool: string } & Record<string, unknown>) =>
  PAVEMENT.has(`${terms.tool}:${String(terms.tool === 'act' ? terms.action_id : terms.kind)}`);

export const D1_NOW: At = { sql: "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", binds: [] };

/** An aborting guard: the batch rolls back while the patron is barred at `at`. */
export const notBarred = (db: D1Database, patronId: string, at: At) =>
  guard(db, `(SELECT 1) WHERE NOT EXISTS (SELECT 1 FROM barrings WHERE patron_id = ? AND barred_until > ${at.sql})`, patronId, ...at.binds);

/** The active barring of ?1 at ?2 (an ISO time), or at D1's now when ?2 is NULL. */
export const ACTIVE_BARRING = `SELECT id, revision, barred_until, halved_at IS NOT NULL AS halved FROM barrings
  WHERE patron_id = ?1 AND barred_until > COALESCE(?2, ${D1_NOW.sql}) ORDER BY barred_until DESC LIMIT 1`;

export type Barring = { barring_id: string; revision: number; barred_until: string; halved: boolean };
type Row = { id: number; revision: number; barred_until: string; halved: number };

export const toBarring = (r: Row | undefined | null): Barring | null =>
  r ? { barring_id: String(r.id), revision: r.revision, barred_until: r.barred_until, halved: !!r.halved } : null;

/** The patron's active barring now: on the Worker's clock when `now` is given, else on D1's. */
export async function activeBarring(db: D1Database, patronId: string, now?: string): Promise<Barring | null> {
  return toBarring(await db.prepare(ACTIVE_BARRING).bind(patronId, now ?? null).first<Row>());
}

export const barred = (b: Barring): Refusal => ({ code: 'barred', message: TINY.barred(b.barred_until) });
