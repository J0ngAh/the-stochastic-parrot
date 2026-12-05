import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard } from '../auth';
import { fail } from '../respond';
import { debit } from './ledger';
import { answer, dayOf, receiptTime, REFUSALS, type Refusal, runMove } from './receipts';
import { registerSpend } from './registry';

// spend buy_drink: 1 token for a pint drawn from the keg, shown beside the buyer for 10 minutes, with a 10-minute
// cooldown. The keg holds 40 pints; an empty keg refuses without charge until the house refills it inside the
// first purchase an hour after it ran dry. That refill is checked against the generation read before the batch.
// change_keg comes with the Cellar (step 7): no handler, so act refuses it not_open. States §4.

export const PINTS = 40;
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";

registerSpend('buy_drink', {
  params: z.object({ target: z.string().min(1).max(64), pub_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  run: async ({ patron: p, requestId, params, terms }) => {
    // Drinks for Old Weights and Temperature come with the regulars (step 7).
    if (params.target !== 'self') return fail('not_open', 'Only drinks for yourself so far: target "self".');
    const db = env.DB;
    const g = (await db.prepare('SELECT generation FROM keg WHERE id = 1').first<{ generation: number }>())!.generation;
    const t = receiptTime(p, requestId);
    const day = dayOf(t);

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
      if (row.next) return { code: 'cooldown', message: `One at a time: your next drink after ${row.next}.` };
      // A refill already due lost a race on the generation: the next try refills and pours.
      if (row.pints === 0 && row.due) return REFUSALS.tryAgain;
      if (row.pints === 0) return { code: 'keg_empty', message: 'The keg is dry. The house changes it an hour after it ran out.' };
      return REFUSALS.tryAgain;
    };

    const result = await runMove(db, p, requestId, {
      terms: { ...terms, target: 'self', pub_day: params.pub_day },
      statements: [
        guard(db, `(SELECT 1) WHERE ? = ${day.sql}`, params.pub_day, ...day.binds),
        // The cooldown, judged before this drink's row exists. Only paid drinks count: a free pint is cosmetic.
        guard(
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
        db
          .prepare(
            `INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at)
             SELECT ?, ?, 'self', substr(t, 1, 10), (SELECT generation FROM keg WHERE id = 1), t FROM (SELECT ${t.sql} AS t)`,
          )
          .bind(p.id, requestId, ...t.binds),
        ...debit(db, { patron: p.id, amount: 1, kind: 'drink', source: `r:${p.id}:${requestId}`, at: t }),
      ],
      outcome: {
        sql: `json_object('kind', 'buy_drink', 'cost', 1, 'balance', (SELECT token_balance FROM patrons WHERE id = ?),
          'generation', (SELECT generation FROM drinks WHERE patron_id = ? AND request_id = ?),
          'shown_until', strftime(${ISO}, ${t.sql}, '+10 minutes'))`,
        binds: [p.id, p.id, requestId, ...t.binds],
      },
      explain,
    });
    return answer(requestId, result, (o) => o);
  },
});
