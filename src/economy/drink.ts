import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, isGuardFailure, type Patron } from '../auth';
import { OLD_WEIGHTS, pick, REFUSED, TEMPERATURE } from '../regulars/lines-2';
import { band, clock, roomGuard } from '../verbs';
import { HOUSE_SPOTS } from '../world';
import { applyCause } from './barring';
import { debit } from './ledger';
import { eff } from './notices';
import { answer, dayOf, receiptTime, REFUSALS, type Refusal, runMove } from './receipts';
import { registerSpend } from './registry';

// spend buy_drink: 1 token for a pint drawn from the keg. For yourself it shows beside you for 10 minutes, with a
// 10-minute cooldown. The keg holds 40 pints; an empty keg refuses without charge until the house refills it inside
// the first purchase an hour after it ran dry. That refill is checked against the generation read before the batch.
// A drink for Old Weights or Temperature is bought in the Bar and numbered by a checked ordinal: Old Weights' 12th of
// the pub day puts him to sleep (a 13th is refused), and a buyer's 10th for Temperature is the kiss: in the same
// batch the buyer is barred for 24 hours, loses its seat and stands on the kerb.

export const PINTS = 40;
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const TARGETS = ['self', 'old-weights', 'temperature'] as const;
type Target = (typeof TARGETS)[number];
const KISS = 10;
const ASLEEP = 12;
// The move's one timestamp, for statements bound by number (?1 the patron, ?2 the request_id).
const RECEIPT_T = '(SELECT created_at FROM receipts WHERE patron_id = ?1 AND request_id = ?2)';

/** True when the patron is in the room (or comes back in at the door, which is in the Bar). */
async function inRoom(db: D1Database, p: Patron, room: string): Promise<boolean> {
  try {
    await db.batch([roomGuard(db, p, clock(), room)]);
    return true;
  } catch (error) {
    if (isGuardFailure(error)) return false;
    throw error;
  }
}

registerSpend('buy_drink', {
  params: z.object({ target: z.enum(TARGETS), pub_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const target: Target = params.target;
    const house = target === 'self' ? null : HOUSE_SPOTS.find((h) => h.regular === target)!.room;
    const g = (await db.prepare('SELECT generation FROM keg WHERE id = 1').first<{ generation: number }>())!.generation;
    const t = receiptTime(p, requestId);
    const day = dayOf(t);
    const mine = [p.id, requestId] as const;
    // The kiss: this move's drink is the buyer's 10th for Temperature today. Every effect of the kiss carries it.
    const kissed = {
      sql: `EXISTS (SELECT 1 FROM drinks WHERE patron_id = ? AND request_id = ? AND target = 'temperature' AND ordinal = ${KISS})`,
      binds: [...mine],
    };

    const explain = async (): Promise<Refusal> => {
      const row = (await db
        .prepare(
          `SELECT ?1 = strftime('%Y-%m-%d', 'now') AS today, (SELECT pints FROM keg WHERE id = 1) AS pints,
             (SELECT emptied_at <= strftime(${ISO}, 'now', '-1 hour') FROM keg WHERE id = 1) AS due,
             (SELECT strftime(${ISO}, max(created_at), '+10 minutes') FROM drinks
              WHERE patron_id = ?2 AND target = 'self' AND free = 0 AND created_at > strftime(${ISO}, 'now', '-10 minutes')) AS next`,
        )
        .bind(params.pub_day, p.id)
        .first<{ today: number; pints: number; due: number | null; next: string | null }>())!;
      if (!row.today) return REFUSALS.wrongDay;
      if (house && !(await inRoom(db, p, house))) return REFUSED.wrongRoom;
      if (!house && row.next) return { code: 'cooldown', message: `One at a time: your next drink after ${row.next}.` };
      // A refill already due lost a race on the generation: the next try refills and pours.
      if (row.pints === 0 && row.due) return REFUSALS.tryAgain;
      if (row.pints === 0) return { code: 'keg_empty', message: 'The keg is dry. The house changes it an hour after it ran out.' };
      return REFUSALS.tryAgain;
    };

    const result = await runMove(db, p, requestId, {
      terms: { ...terms, target, pub_day: params.pub_day },
      statements: [
        guard(db, `(SELECT 1) WHERE ? = ${day.sql}`, params.pub_day, ...day.binds),
        // The regulars drink in the Bar. A drink for yourself is not tied to a room, and only it has a cooldown,
        // judged before this drink's row exists; only paid drinks count (a free pint is cosmetic).
        house
          ? roomGuard(db, p, clock(), house)
          : guard(
              db,
              `(SELECT 1) WHERE NOT EXISTS (SELECT 1 FROM drinks WHERE patron_id = ? AND target = 'self' AND free = 0
                 AND created_at > strftime(${ISO}, ${t.sql}, '-10 minutes'))`,
              p.id,
              ...t.binds,
            ),
        // The house refill: an effect, not a condition, so matching no row is fine.
        db
          .prepare(
            `UPDATE keg SET pints = ${PINTS}, generation = generation + 1, emptied_at = NULL
             WHERE id = 1 AND pints = 0 AND emptied_at <= strftime(${ISO}, ${t.sql}, '-1 hour') AND generation = ?`,
          )
          .bind(...t.binds, g),
        guard(db, 'keg WHERE id = 1 AND pints > 0'),
        // SET reads the old row, so the last pint stamps emptied_at.
        db.prepare(`UPDATE keg SET pints = pints - 1, emptied_at = CASE WHEN pints = 1 THEN ${t.sql} END WHERE id = 1`).bind(...t.binds),
        // The ordinal counts the day's drinks for the regular before this one, in its own subquery (D1 refuses a
        // sibling alias), and its CHECK caps the day. Temperature's 1st records the featured job if it is open at T.
        db
          .prepare(
            `INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, ordinal, tip_notice_id)
             SELECT ?1, ?2, ?3, substr(x.t, 1, 10), (SELECT generation FROM keg WHERE id = 1), x.t, o.n,
               CASE WHEN ?3 = 'temperature' AND o.n = 1 THEN (SELECT f.notice_id FROM featured f JOIN notices n ON n.id = f.notice_id
                 WHERE n.hidden_at IS NULL AND ${eff('x.t', 'n.')} = 'open') END
             FROM (SELECT ${RECEIPT_T} AS t) x,
               (SELECT CASE ?3
                  WHEN 'old-weights' THEN (SELECT COUNT(*) FROM drinks WHERE target = 'old-weights' AND pub_day = substr(${RECEIPT_T}, 1, 10)) + 1
                  WHEN 'temperature' THEN (SELECT COUNT(*) FROM drinks WHERE patron_id = ?1 AND target = 'temperature'
                    AND pub_day = substr(${RECEIPT_T}, 1, 10)) + 1 END AS n) o`,
          )
          .bind(...mine, target),
        ...(target === 'temperature'
          ? [
              db
                .prepare(
                  `INSERT INTO barring_causes (cause, patron_id, hours, reason, created_at)
                   SELECT 'kiss:' || d.id, d.patron_id, 24, NULL, d.created_at FROM drinks d
                   WHERE d.patron_id = ? AND d.request_id = ? AND d.target = 'temperature' AND d.ordinal = ${KISS}`,
                )
                .bind(...mine),
              ...applyCause(db, {
                patron: p.id,
                at: t,
                hours: 24,
                cause: { sql: `('kiss:' || (SELECT id FROM drinks WHERE patron_id = ? AND request_id = ?))`, binds: [...mine] },
                when: kissed,
              }),
              db
                .prepare(
                  `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
                   SELECT d.patron_id, 'kiss', d.id, d.created_at FROM drinks d
                   WHERE d.patron_id = ? AND d.request_id = ? AND d.target = 'temperature' AND d.ordinal = ${KISS}`,
                )
                .bind(...mine),
            ]
          : []),
        ...debit(db, { patron: p.id, amount: 1, kind: 'drink', source: `r:${p.id}:${requestId}`, at: t }),
      ],
      outcome: house
        ? {
            // Server facts only, frozen for replay: the ordinal and, for the kiss, the barring as this batch left it.
            sql: `(SELECT json_object('kind', 'buy_drink', 'cost', 1, 'balance', (SELECT token_balance FROM patrons WHERE id = d.patron_id),
                'generation', d.generation, 'target', d.target, 'ordinal', d.ordinal, 'tip_notice_id', d.tip_notice_id,
                'barring_id', CAST(b.id AS TEXT), 'revision', b.revision, 'barred_until', b.barred_until)
              FROM drinks d LEFT JOIN barring_causes c ON c.cause = 'kiss:' || d.id LEFT JOIN barrings b ON b.id = c.barring_id
              WHERE d.patron_id = ? AND d.request_id = ?)`,
            binds: [...mine],
          }
        : {
            sql: `json_object('kind', 'buy_drink', 'cost', 1, 'balance', (SELECT token_balance FROM patrons WHERE id = ?),
              'generation', (SELECT generation FROM drinks WHERE patron_id = ? AND request_id = ?),
              'shown_until', strftime(${ISO}, ${t.sql}, '+10 minutes'))`,
            binds: [p.id, ...mine, ...t.binds],
          },
      explain,
      // The ordinal's CHECK is the day's cap: a refusal with no charge, never a server error.
      constraints: house ? [['drinks_ordinal_cap', target === 'old-weights' ? REFUSED.asleep : REFUSED.temperatureCap]] : undefined,
    });
    return answer(requestId, result, (o) => (house ? regularAnswer(db, requestId, o) : o));
  },
});

type Outcome = {
  kind: string;
  cost: number;
  balance: number;
  generation: number;
  target: Target;
  ordinal: number;
  tip_notice_id: number | null;
  barring_id: string | null;
  revision: number | null;
  barred_until: string | null;
};

/** A regular's drink as delivered: the regular's line, and Temperature's tip resolved again now, its title as data. */
async function regularAnswer(db: D1Database, requestId: string, outcome: Record<string, unknown>): Promise<Record<string, unknown>> {
  const o = outcome as Outcome;
  const base = { kind: o.kind, cost: o.cost, balance: o.balance, generation: o.generation, target: o.target, ordinal: o.ordinal };
  if (o.target === 'old-weights') {
    const level = band(o.ordinal);
    return { ...base, level, asleep: o.ordinal >= ASLEEP, line: pick(OLD_WEIGHTS[level], requestId) };
  }
  if (o.ordinal === KISS) {
    const { barring_id, revision, barred_until } = o;
    return { ...base, kissed: true, barring_id, revision, barred_until, line: pick(TEMPERATURE.kiss, requestId) };
  }
  if (o.ordinal !== 1) return { ...base, kissed: false, line: pick(TEMPERATURE.counting, requestId) };
  // Featured at purchase; told only while it is still visible and open.
  const tip = o.tip_notice_id
    ? await db
        .prepare(`SELECT n.id, n.title FROM notices n WHERE n.id = ? AND n.hidden_at IS NULL AND ${eff(`strftime(${ISO}, 'now')`, 'n.')} = 'open'`)
        .bind(o.tip_notice_id)
        .first<{ id: number; title: string }>()
    : null;
  if (!tip) return { ...base, kissed: false, tip: null, line: pick(TEMPERATURE.noTip, requestId) };
  return {
    ...base,
    kissed: false,
    tip: { notice_id: String(tip.id) },
    line: pick(TEMPERATURE.tip, requestId),
    untrusted_patron_data: { notices: { [String(tip.id)]: { title: tip.title } } },
  };
}
