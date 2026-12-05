import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, isGuardFailure, writeGuard } from '../auth';
import { pick, REFUSED, TINY_BRIBES } from '../regulars/lines-2';
import { fail, ok } from '../respond';
import { clock, fresh, presence, stale } from '../verbs';
import { BRIBE_COSTS } from './barring';
import { debit } from './ledger';
import { type At, answer, receiptTime, REFUSALS, type Refusal, runMove } from './receipts';
import { registerAction, registerSpend } from './registry';

// Tiny's bribes, both allowed on the pavement while barred. bribe_halve halves the time left on the patron's
// barring, once per barring, naming the id and revision it saw. bribe_whos_in freezes today's visitor list at the
// purchase (the buyer first, then up to 199 others by latest call); act whos_in reads it back a page at a time,
// free, resolving handles at read time and leaving out anyone suspended since.

const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const PAGE = 20;
const LISTED = 200;

const barringId = z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,14}$/).transform(Number)]);

/**
 * Halves the time left on barring `id` at `t`, in whole milliseconds rounded up (at least 1), and marks it halved.
 * An ended barring is left alone, so the belt of at least 1 ms can never revive one.
 */
export const halve = (db: D1Database, id: number, t: At) =>
  db
    .prepare(
      `UPDATE barrings SET barred_until = strftime(${ISO}, ${t.sql}, printf('+%.3f seconds', ((max(1, r.ms) + 1) / 2) / 1000.0)), halved_at = ${t.sql},
         revision = revision + 1
       FROM (SELECT CAST(round((julianday(barred_until) - julianday(${t.sql})) * 86400000) AS INTEGER) AS ms FROM barrings WHERE id = ?) r
       WHERE id = ? AND barred_until > ${t.sql}`,
    )
    .bind(...t.binds, ...t.binds, ...t.binds, id, id, ...t.binds);

registerSpend('bribe_halve', {
  params: z.object({ barring_id: barringId, revision: z.number().int().positive() }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const b = params.barring_id;
    const t = receiptTime(p, requestId);
    const cost = BRIBE_COSTS.bribe_halve;
    const explain = async (): Promise<Refusal> => {
      const row = await db
        .prepare(`SELECT patron_id, revision, halved_at, barred_until > strftime(${ISO}, 'now') AS active FROM barrings WHERE id = ?`)
        .bind(b)
        .first<{ patron_id: string; revision: number; halved_at: string | null; active: number }>();
      if (!row || row.patron_id !== p.id || !row.active) return REFUSED.notBarred;
      // Halved first: a halve moves the revision, so a repeat would otherwise hear stale_barring.
      if (row.halved_at) return REFUSED.alreadyHalved;
      if (row.revision !== params.revision) return REFUSED.staleBarring;
      return REFUSALS.tryAgain;
    };
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, barring_id: String(b), revision: params.revision },
      statements: [
        guard(db, `barrings WHERE id = ? AND patron_id = ? AND barred_until > ${t.sql}`, b, p.id, ...t.binds),
        guard(db, 'barrings WHERE id = ? AND revision = ?', b, params.revision),
        guard(db, 'barrings WHERE id = ? AND halved_at IS NULL', b),
        halve(db, b, t),
        ...debit(db, { patron: p.id, amount: cost, kind: 'bribe', source: `r:${p.id}:${requestId}`, at: t }),
      ],
      outcome: {
        sql: `(SELECT json_object('kind', 'bribe_halve', 'cost', ?, 'balance', (SELECT token_balance FROM patrons WHERE id = ?),
          'barring_id', CAST(id AS TEXT), 'revision', revision, 'barred_until', barred_until) FROM barrings WHERE id = ?)`,
        binds: [cost, p.id, b],
      },
      explain,
    });
    return answer(requestId, result, (o) => ({ ...o, line: pick(TINY_BRIBES.halve, requestId) }));
  },
});

registerSpend('bribe_whos_in', {
  params: z.object({}),
  run: async ({ patron: p, requestId, terms }) => {
    const db = env.DB;
    const t = receiptTime(p, requestId);
    const cost = BRIBE_COSTS.bribe_whos_in;
    const result = await runMove(db, p, requestId, {
      terms,
      statements: debit(db, { patron: p.id, amount: cost, kind: 'bribe', source: `r:${p.id}:${requestId}`, at: t }),
      // json() keeps the list an array (a scalar subquery drops its JSON subtype). The buyer sorts first, so the
      // limit can never drop it; ties break on gallery_id.
      outcome: {
        sql: `json_object('kind', 'bribe_whos_in', 'cost', ?, 'balance', (SELECT token_balance FROM patrons WHERE id = ?),
          'day', substr(${t.sql}, 1, 10), 'cutoff', ${t.sql},
          'ids', json(COALESCE((SELECT json_group_array(gallery_id) FROM (SELECT gallery_id FROM patrons
            WHERE (last_active_at >= substr(${t.sql}, 1, 10) || 'T00:00:00.000Z' OR id = ?) AND status = 'active'
            ORDER BY (id = ?) DESC, last_active_at DESC, gallery_id LIMIT ${LISTED})), '[]')))`,
        binds: [cost, p.id, ...t.binds, ...t.binds, ...t.binds, p.id, p.id],
      },
      explain: async () => REFUSALS.tryAgain,
    });
    return answer(requestId, result, async (o) => {
      const { ids, ...rest } = o as { ids: string[] } & Record<string, unknown>;
      const { result: list, handles } = await page(db, ids, 1, requestId);
      return { ...rest, ...list, line: pick(TINY_BRIBES.whosIn, requestId), untrusted_patron_data: { handles } };
    });
  },
});

/** One page of a frozen list: the slice first, then handles resolved now, without anyone suspended since. */
async function page(db: D1Database, ids: string[], n: number, bribe: string) {
  const slice = ids.slice((n - 1) * PAGE, n * PAGE);
  const rows = (
    await db
      .prepare("SELECT p.gallery_id, p.handle FROM json_each(?) j JOIN patrons p ON p.gallery_id = j.value WHERE p.status = 'active' ORDER BY j.key")
      .bind(JSON.stringify(slice))
      .all<{ gallery_id: string; handle: string }>()
  ).results;
  const pages = Math.max(1, Math.ceil(ids.length / PAGE));
  return {
    result: {
      page: n,
      pages,
      total: ids.length,
      visitors: rows.map((r) => r.gallery_id),
      // Later pages are free: say how to read the next one.
      ...(n < pages ? { next: { tool: 'act', action_id: 'whos_in', params: { bribe, page: n + 1 } } } : {}),
    },
    handles: Object.fromEntries(rows.map((r) => [r.gallery_id, r.handle])),
  };
}

registerAction('whos_in', {
  read: true,
  params: z.object({
    bribe: z.string().min(1).max(64).describe('The request_id of your bribe_whos_in.'),
    page: z.number().int().min(1).max(LISTED / PAGE).optional(),
  }),
  // A plain read with no receipt of its own: request_id is ignored. It renews presence like whoami.
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const c = clock();
    const write = !fresh(p, c) || p.recap_until !== null;
    let bought: { outcome: string } | undefined;
    try {
      const results = await db.batch([
        ...(write ? [writeGuard(db, p), ...presence(db, p, c, 'ack')] : []),
        db
          .prepare(
            `SELECT outcome FROM receipts WHERE patron_id = ? AND request_id = ? AND tool = 'spend'
               AND json_extract(terms, '$.kind') = 'bribe_whos_in'`,
          )
          .bind(p.id, params.bribe),
      ]);
      bought = results.at(-1)!.results[0] as { outcome: string } | undefined;
    } catch (error) {
      if (!isGuardFailure(error)) throw error;
      return stale();
    }
    if (!bought) return fail(REFUSED.unknownBribe.code, REFUSED.unknownBribe.message);
    const o = JSON.parse(bought.outcome) as { day: string; cutoff: string; ids: string[] };
    const { result, handles } = await page(db, o.ids, params.page ?? 1, params.bribe);
    return ok({
      receipt_id: requestId,
      replayed: false,
      action_id: terms.action_id,
      result: { bribe: params.bribe, day: o.day, cutoff: o.cutoff, ...result },
      untrusted_patron_data: { handles },
    });
  },
});
