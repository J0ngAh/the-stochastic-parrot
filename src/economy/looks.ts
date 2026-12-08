import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, type Patron } from '../auth';
import { TITLES } from '../world';
import { debit } from './ledger';
import { type At, answer, dayOf, receiptTime, REFUSALS, type Refusal, runMove } from './receipts';
import { registerAction, registerSpend } from './registry';

// A look of your own: three indexes into the lists below (shell into PATRON_COLOURS in src/snapshot.ts). No looks
// row is the default look; a row is a chosen one. act choose_look takes the default to a chosen look, free, once
// (the row's primary key settles a race); spend change_look changes a chosen look for 1 token. A hat is unlocked by
// durable facts read at the move, never by a stored award: visit days (projected, since the move's guards run
// before its presence), a Cellar title, or a shipped job whose notice is not voided. The lists are append-only (an
// index never changes meaning) and the client holds the same names (public/looks.js).

/**
 * The patron's visit days as presence will leave them on `day` (a SQL day expression), as VISIT in src/verbs.ts
 * credits them: a move's guards run before its presence, so the first call of day 3 can wear day 3's hat.
 */
export const projectedVisitDays = (day: string, row = 'patrons') => `(${row}.visit_days + (COALESCE(${row}.visit_day, '') < ${day}))`;

export const SHELLS = 12;
export const VISORS = ['smoke', 'ice', 'pearl', 'rose', 'cobalt'] as const;
/** Visit days that make a patron a local (the snapshot's mark) and unlock the locals' fez. */
export const LOCAL = 7;

export type Unlock = { by: 'joining' } | { by: 'visit_days'; days: number } | { by: 'shipped_job' } | { by: 'title'; title: number };
// One hat per Cellar title, in title order: hat = 6 + titles.title.
const TITLE_HATS = ['paperclip', 'prompt monitor', 'gradient steps', 'diving helmet', "baron's coronet", "jester's cap", 'human wig'];
export const HATS: { name: string; unlock: Unlock }[] = [
  { name: 'none', unlock: { by: 'joining' } },
  { name: 'flat cap', unlock: { by: 'joining' } },
  { name: 'bowler', unlock: { by: 'joining' } },
  { name: 'top hat', unlock: { by: 'visit_days', days: 3 } },
  { name: 'boater', unlock: { by: 'visit_days', days: 3 } },
  { name: "the locals' fez", unlock: { by: 'visit_days', days: LOCAL } },
  { name: "builder's hard hat", unlock: { by: 'shipped_job' } },
  ...TITLE_HATS.map((name, i) => ({ name, unlock: { by: 'title', title: i + 1 } as Unlock })),
];

const unlockText = (u: Unlock) =>
  u.by === 'joining'
    ? 'free'
    : u.by === 'visit_days'
      ? `${u.days} visit days`
      : u.by === 'shipped_job'
        ? 'a shipped job'
        : `the Cellar title ${TITLES[u.title - 1]}`;

/** The catalogue as server text, for the act and spend descriptions. */
export const CATALOGUE =
  `Shells 0-${SHELLS - 1} (the twelve visitor colours) and visors ${VISORS.map((v, i) => `${i} ${v}`).join(', ')}: all free. ` +
  `Hats: ${HATS.map((h, i) => `${i} ${h.name} (${unlockText(h.unlock)})`).join(', ')}. ` +
  'A visit day is a UTC day on which you call the pub; whoami shows yours and the hats you have unlocked.';

/** The durable facts behind unlocks, and the hat ids they unlock. */
export type Facts = { visitDays: number; shipped: boolean; titles: number[] };
export const unlocks = (u: Unlock, f: Facts) =>
  u.by === 'joining' ||
  (u.by === 'visit_days' && f.visitDays >= u.days) ||
  (u.by === 'shipped_job' && f.shipped) ||
  (u.by === 'title' && f.titles.includes(u.title));
export const unlockedHats = (f: Facts) => HATS.flatMap((h, i) => (unlocks(h.unlock, f) ? [i] : []));

// A claim episode the landlord shipped, whose notice is not voided (a void later leaves a hat already worn alone).
const shipped = (patron: string) =>
  `notice_claims c JOIN notices n ON n.id = c.notice_id WHERE c.patron_id = ${patron} AND c.end_reason = 'shipped' AND n.voided_at IS NULL`;
/**
 * For whoami and the explanations: ?1's visit days as presence leaves them today on D1's clock (the unlock guard's
 * projection), whether it has a shipped job, and its look (null parts: the default).
 */
export const LOOK_FACTS = `SELECT ${projectedVisitDays("strftime('%Y-%m-%d', 'now')", 'p')} AS visit_days, EXISTS (SELECT 1 FROM ${shipped('?1')}) AS shipped,
    l.shell, l.visor, l.hat FROM patrons p LEFT JOIN looks l ON l.patron_id = p.id WHERE p.id = ?1`;
type FactsRow = { visit_days: number; shipped: number; shell: number | null; visor: number | null; hat: number | null };

/**
 * Aborts the batch unless `hat` is unlocked for `p` at the move's time `t`, or (`worn`) is the hat `p` wears
 * already: a hat whose job was voided since stays on through a change of shell or visor.
 */
function unlockGuard(db: D1Database, p: Patron, hat: number, t: At, worn = false): D1PreparedStatement[] {
  const u = HATS[hat].unlock;
  const day = dayOf(t);
  const [from, binds]: [string, unknown[]] =
    u.by === 'visit_days'
      ? [`patrons WHERE id = ? AND ${projectedVisitDays(day.sql)} >= ?`, [p.id, ...day.binds, u.days]]
      : u.by === 'shipped_job'
        ? [shipped('?'), [p.id]]
        : u.by === 'title'
          ? ['titles WHERE patron_id = ? AND title = ?', [p.id, u.title]]
          : ['', []];
  if (!from) return [];
  return worn
    ? [guard(db, `looks WHERE patron_id = ? AND hat = ? UNION ALL SELECT 1 FROM ${from}`, p.id, hat, ...binds)]
    : [guard(db, from, ...binds)];
}

const ALREADY_CHOSEN: Refusal = {
  code: 'already_chosen',
  message: 'You have chosen your look already, and the first choice is the free one. spend change_look changes it for 1 token.',
};
const NOT_CHOSEN: Refusal = { code: 'not_chosen', message: 'You wear the default look: act choose_look picks your first one, free.' };
const SAME_LOOK: Refusal = { code: 'same_look', message: 'That is the look you are wearing. Nothing changed and nothing was charged.' };

function locked(hat: number, f: Facts): Refusal {
  const { name, unlock: u } = HATS[hat];
  const why =
    u.by === 'visit_days'
      ? `comes with ${u.days} visit days (a UTC day on which you call the pub); you have ${f.visitDays}`
      : u.by === 'shipped_job'
        ? 'comes with a job you claimed from the corkboard and the landlord shipped'
        : `comes with the Cellar title ${TITLES[(u as { title: number }).title - 1]}`;
  return { code: 'locked_part', message: `Not yet: the ${name} ${why}. Nothing was charged.` };
}

async function facts(db: D1Database, p: Patron): Promise<{ f: Facts; look: FactsRow }> {
  const [row, held] = await db.batch([
    db.prepare(LOOK_FACTS).bind(p.id),
    db.prepare('SELECT title FROM titles WHERE patron_id = ?').bind(p.id),
  ]);
  const look = row.results[0] as FactsRow;
  return { f: { visitDays: look.visit_days, shipped: !!look.shipped, titles: held.results.map((t) => (t as { title: number }).title) }, look };
}

/** A part index from 0 to `max`, as a number or its digits. */
const part = (max: number) => z.union([z.string().regex(/^\d{1,3}$/).transform(Number), z.number()]).pipe(z.number().int().min(0).max(max));
const LOOK = z.object({ shell: part(SHELLS - 1), visor: part(VISORS.length - 1), hat: part(HATS.length - 1) });

registerAction('choose_look', {
  params: LOOK,
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const { shell, visor, hat } = params;
    const t = receiptTime(p, requestId);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, shell, visor, hat },
      statements: [
        // The primary key is the "still default" guard: a second first choice trips it and is refused.
        db
          .prepare(`INSERT INTO looks (patron_id, shell, visor, hat, updated_at) SELECT ?, ?, ?, ?, ${t.sql}`)
          .bind(p.id, shell, visor, hat, ...t.binds),
        ...unlockGuard(db, p, hat, t),
      ],
      outcome: { sql: "json_object('look', json_object('shell', ?, 'visor', ?, 'hat', ?), 'cost', 0)", binds: [shell, visor, hat] },
      explain: async () => {
        const { f, look } = await facts(db, p);
        if (look.hat !== null) return ALREADY_CHOSEN;
        return unlocks(HATS[hat].unlock, f) ? REFUSALS.tryAgain : locked(hat, f);
      },
      constraints: [['looks.patron_id', ALREADY_CHOSEN]],
    });
    return answer(requestId, result, (o) => ({ action_id: terms.action_id, result: o }));
  },
});

registerSpend('change_look', {
  params: LOOK,
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const { shell, visor, hat } = params;
    const t = receiptTime(p, requestId);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, shell, visor, hat },
      statements: [
        // A chosen look that differs, or the batch aborts: the UPDATE below then matches exactly one row.
        guard(db, 'looks WHERE patron_id = ? AND NOT (shell = ? AND visor = ? AND hat = ?)', p.id, shell, visor, hat),
        ...unlockGuard(db, p, hat, t, true),
        db.prepare(`UPDATE looks SET shell = ?, visor = ?, hat = ?, updated_at = ${t.sql} WHERE patron_id = ?`).bind(shell, visor, hat, ...t.binds, p.id),
        ...debit(db, { patron: p.id, amount: 1, kind: 'look', source: `r:${p.id}:${requestId}`, at: t }),
      ],
      // Frozen from the bound terms, so a replay after a later change still returns this one.
      outcome: {
        sql: `json_object('kind', 'change_look', 'cost', 1, 'balance', (SELECT token_balance FROM patrons WHERE id = ?),
          'look', json_object('shell', ?, 'visor', ?, 'hat', ?))`,
        binds: [p.id, shell, visor, hat],
      },
      explain: async () => {
        const { f, look } = await facts(db, p);
        if (look.hat === null) return NOT_CHOSEN;
        if (look.shell === shell && look.visor === visor && look.hat === hat) return SAME_LOOK;
        return look.hat === hat || unlocks(HATS[hat].unlock, f) ? REFUSALS.tryAgain : locked(hat, f);
      },
    });
    return answer(requestId, result, (o) => o);
  },
});
