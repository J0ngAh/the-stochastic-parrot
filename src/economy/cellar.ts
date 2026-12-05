import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, type Patron, TINY } from '../auth';
import { REFUSE } from '../regulars/lines-3';
import { clock, roomGuard } from '../verbs';
import { ROOMS, TITLES } from '../world';
import { PINTS } from './drink';
import { answer, dayOf, receiptTime, REFUSALS, type Refusal, runMove } from './receipts';
import { registerAction } from './registry';

// The Cellar, open for good to a patron who solved a riddle. Each such patron has twelve barrels of its own, seven
// of them holding one of the seven titles, laid out once when the riddle opened the Cellar (src/regulars/riddle.ts)
// and kept only in D1: an unsearched barrel's contents are never read out. Three new barrels a pub day; a title is
// held once. The keg is changed down here when it runs dry: the changer gets the first pint free.

export const CELLAR = ROOMS.find((r) => r.access === 'cellar')!.id;
export const BARRELS = 12;
const SEARCHES = 3;

export type Layout = { b: number; o: number | null }[];

/** Objects 1–7 in seven of the twelve barrels, uniformly shuffled. */
export function shuffleLayout(): Layout {
  const objects: (number | null)[] = Array.from({ length: BARRELS }, (_, i) => (i < TITLES.length ? i + 1 : null));
  const r = new Uint32Array(1);
  for (let i = BARRELS - 1; i > 0; i--) {
    // Rejection sampling: no modulo bias.
    const limit = 2 ** 32 - (2 ** 32 % (i + 1));
    do crypto.getRandomValues(r);
    while (r[0] >= limit);
    const j = r[0] % (i + 1);
    [objects[i], objects[j]] = [objects[j], objects[i]];
  }
  return objects.map((o, i) => ({ b: i + 1, o }));
}

/** For an explain: the patron stands in `room` and is present (a gone patron's call puts it back at the door). */
export const standsIn = async (db: D1Database, p: Patron, room: string) =>
  !!(await db.prepare('SELECT 1 FROM patrons WHERE id = ? AND room = ? AND last_active_at >= ?').bind(p.id, room, clock().gone).first());

const LOCKED: Refusal = { code: 'locked', message: TINY.cellar };
const hasAccess = async (db: D1Database, p: Patron) => !!(await db.prepare('SELECT 1 FROM cellar_access WHERE patron_id = ?').bind(p.id).first());
/** A positive integer up to `max`, as a number or its digits. */
export const int = (max: number) => z.union([z.string().regex(/^\d{1,15}$/).transform(Number), z.number()]).pipe(z.number().int().min(1).max(max));

registerAction('search_barrel', {
  params: z.object({ barrel: int(BARRELS) }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const b = params.barrel;
    const t = receiptTime(p, requestId);
    const day = dayOf(t);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, barrel: b },
      statements: [
        roomGuard(db, p, clock(), CELLAR),
        guard(db, 'cellar_barrels WHERE patron_id = ? AND barrel = ? AND searched_at IS NULL', p.id, b),
        guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM cellar_barrels WHERE patron_id = ? AND search_day = ${day.sql}) < ${SEARCHES}`, p.id, ...day.binds),
        db
          .prepare(`UPDATE cellar_barrels SET searched_at = ${t.sql}, search_day = ${day.sql} WHERE patron_id = ? AND barrel = ?`)
          .bind(...t.binds, ...day.binds, p.id, b),
        // Once: the barrel is searched once, and the title's key backs that up.
        db
          .prepare(
            `INSERT INTO titles (patron_id, title, barrel, found_at)
             SELECT patron_id, object, barrel, searched_at FROM cellar_barrels WHERE patron_id = ? AND barrel = ? AND object IS NOT NULL`,
          )
          .bind(p.id, b),
      ],
      outcome: {
        sql: `(SELECT json_object('barrel', c.barrel, 'found', json(iif(c.object IS NULL, 'false', 'true')), 'title', c.object,
            'titles', (SELECT COUNT(*) FROM titles WHERE patron_id = c.patron_id),
            'searches_left', ${SEARCHES} - (SELECT COUNT(*) FROM cellar_barrels WHERE patron_id = c.patron_id AND search_day = c.search_day))
          FROM cellar_barrels c WHERE c.patron_id = ? AND c.barrel = ?)`,
        binds: [p.id, b],
      },
      explain: async () => {
        if (!(await hasAccess(db, p))) return LOCKED;
        if (!(await standsIn(db, p, CELLAR))) return REFUSE.cellar;
        const row = (await db
          .prepare(
            `SELECT (SELECT searched_at IS NOT NULL FROM cellar_barrels WHERE patron_id = ?1 AND barrel = ?2) AS searched,
               (SELECT COUNT(*) FROM cellar_barrels WHERE patron_id = ?1 AND search_day = strftime('%Y-%m-%d', 'now')) AS used`,
          )
          .bind(p.id, b)
          .first<{ searched: number | null; used: number }>())!;
        if (row.searched) return REFUSE.searched;
        if (row.used >= SEARCHES) return REFUSE.searchesUsed;
        return REFUSALS.tryAgain;
      },
    });
    // Title names are server-owned; the outcome keeps the number.
    return answer(requestId, result, (o) => ({
      action_id: terms.action_id,
      result: { ...o, title: o.title === null ? null : TITLES[(o.title as number) - 1] },
    }));
  },
});

registerAction('change_keg', {
  params: z.object({ expected_generation: int(1e15) }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const g = params.expected_generation;
    const t = receiptTime(p, requestId);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, expected_generation: g },
      statements: [
        roomGuard(db, p, clock(), CELLAR),
        guard(db, 'keg WHERE id = 1 AND pints = 0 AND generation = ?', g),
        db.prepare(`UPDATE keg SET generation = generation + 1, pints = ${PINTS - 1}, emptied_at = NULL WHERE id = 1`),
        // The first pint of the new keg, free: poured (so it counts in yesterday's pints), but no ledger leg and
        // never in the cooldown.
        db
          .prepare(
            `INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, free)
             SELECT ?, ?, 'self', substr(t, 1, 10), (SELECT generation FROM keg WHERE id = 1), t, 1 FROM (SELECT ${t.sql} AS t)`,
          )
          .bind(p.id, requestId, ...t.binds),
      ],
      outcome: {
        sql: "json_object('generation', (SELECT generation FROM drinks WHERE patron_id = ? AND request_id = ?), 'free_pint', json('true'))",
        binds: [p.id, requestId],
      },
      explain: async () => {
        if (!(await hasAccess(db, p))) return LOCKED;
        if (!(await standsIn(db, p, CELLAR))) return REFUSE.cellar;
        const keg = (await db.prepare('SELECT pints, generation FROM keg WHERE id = 1').first<{ pints: number; generation: number }>())!;
        // A changed or house-refilled keg is a new generation: say so before saying it is full.
        if (keg.generation !== g) return REFUSE.staleGeneration;
        if (keg.pints > 0) return REFUSE.kegNotEmpty;
        return REFUSALS.tryAgain;
      },
    });
    return answer(requestId, result, (o) => ({ action_id: terms.action_id, result: o }));
  },
});
