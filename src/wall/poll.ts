import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, isGuardFailure, type Patron } from '../auth';
import { answer, refused, runMove } from '../economy/receipts';
import { registerAction } from '../economy/registry';
import { fail } from '../respond';
import { type Clock, clock, roomGuard } from '../verbs';
import { type Explorer, newRun, observe, type Output, type Run, type View } from './explorers';
import { WALL } from './entries';
import { MIN_SATS } from './rules';

// The payment poller (states §5, §6): one poll of one entry is claim → observe → one completion batch, shared by
// the 5-minute cron and the author's late check (`act wall_check`). The claim bumps poll_gen and takes a 60 s lease
// before any fetch; the completion is led by a guard on that generation, pay_rev and the live lease, so a later
// claim, a mark_paid, a lapsed lease or a second completion aborts it before anything is written. Payment moves
// never touch moderation.

const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const NOW = `strftime(${ISO}, 'now')`;
const PRIMARY: Explorer = 'mempool';
const SECOND: Explorer = 'blockstream';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DEPTH = 6;
const PER_RUN = 15;
/** The second cron trigger in wrangler.jsonc: it runs only the poller. */
export const WALL_CRON = '*/5 * * * *';
export const CHECKS_A_DAY = 500;
/** Late checks a pub day per patron, and on the web per entry and per place, so one author cannot drain the 500. */
export const CHECKS_EACH = 24;

export type Payment = 'awaiting' | 'seen' | 'paid' | 'final' | 'expired' | 'reversed';
/**
 * One poll's view. `qualifying` and `deep` are null when the second explorer was not asked or did not answer, and
 * `withdrawn` needs both explorers' complete histories; `confirmed` and `mempool` are the primary's own sums.
 * Landlord-attested outpoints count as confirmed in every figure.
 */
export type Coverage = { qualifying: number | null; deep: number | null; withdrawn: boolean; confirmed: number; mempool: number; complete: boolean };
export type Prev = { payment: Payment; expires_at: string; reversed_at: string | null };

const plus = (t: string, ms: number) => new Date(Date.parse(t) + ms).toISOString();

/** The transition table (§5.2), rows checked top to bottom. Uncertainty keeps the stored state. */
export function next(prev: Prev, c: Coverage, T: string, expires_at = prev.expires_at): { payment: Payment; expires_at: string } {
  const p = prev.payment;
  const to = (payment: Payment, expires = expires_at) => ({ payment, expires_at: expires });
  if (p === 'final') return to(p);
  if (p === 'paid' && c.deep !== null && c.deep >= MIN_SATS) return to('final');
  if (c.qualifying !== null && c.qualifying >= MIN_SATS) return to('paid');
  if (p === 'paid' && c.withdrawn) return to('reversed');
  const covered = c.confirmed + c.mempool >= MIN_SATS;
  if ((p === 'awaiting' || p === 'expired' || p === 'reversed') && covered) {
    const later = plus(T, 14 * DAY);
    return to('seen', later > expires_at ? later : expires_at);
  }
  // A shortfall in a cut-off history is not a shortfall.
  if (p === 'seen' && !covered && c.complete && T < expires_at) return to('awaiting');
  if ((p === 'awaiting' || p === 'seen') && T >= expires_at) return to('expired');
  if (p === 'reversed' && !covered && c.complete && prev.reversed_at && T >= plus(prev.reversed_at, 7 * DAY)) return to('expired');
  return to(p);
}

/** When the cron looks next (§6.3 step 4); null: not polled by the cron. */
export function schedule(payment: Payment, T: string, created_at: string, expires_at: string): string | null {
  switch (payment) {
    case 'awaiting': {
      if (T < plus(created_at, HOUR)) return plus(T, 10 * MINUTE);
      const later = plus(T, 30 * MINUTE);
      return later < expires_at ? later : expires_at;
    }
    case 'seen': {
      // Every move into 'seen' sets expires_at to at least 14 days on, so the stay began 14 days before it.
      const later = plus(T, T < plus(expires_at, HOUR - 14 * DAY) ? 5 * MINUTE : 15 * MINUTE);
      return later < expires_at ? later : expires_at;
    }
    case 'reversed':
      return plus(T, 5 * MINUTE);
    case 'paid':
      return plus(T, 10 * MINUTE);
    default:
      return null;
  }
}

/**
 * The entry's payment columns after a decision at T (the poll's completion, or mark_paid). pay_rev moves with the
 * state; published_at and publish_seq are set at the first 'paid' and never cleared. A null figure keeps its value.
 */
export const applyPayment = (
  db: D1Database,
  id: number,
  d: { payment: Payment; expires_at: string; next_check_at: string | null },
  f: { qualifying: number | null; confirmed: number | null; mempool: number | null },
  T: string,
) =>
  db
    .prepare(
      `UPDATE wall_entries SET payment = ?1, pay_rev = pay_rev + (payment <> ?1),
         qualifying_sats = COALESCE(?2, qualifying_sats), confirmed_sats = COALESCE(?3, confirmed_sats), mempool_sats = COALESCE(?4, mempool_sats),
         published_at = COALESCE(published_at, CASE WHEN ?1 = 'paid' THEN ?5 END),
         publish_seq = COALESCE(publish_seq, CASE WHEN ?1 = 'paid' THEN (SELECT COALESCE(MAX(publish_seq), 0) + 1 FROM wall_entries) END),
         reversed_at = CASE WHEN ?1 = 'reversed' AND payment <> 'reversed' THEN ?5 ELSE reversed_at END,
         expires_at = ?6, next_check_at = ?7
       WHERE id = ?8`,
    )
    .bind(d.payment, f.qualifying, f.confirmed, f.mempool, T, d.expires_at, d.next_check_at, id);

export type Landlord = { txid: string; vout: number; value: number; block_height: number };
/** The landlord-attested outpoints of entry ?1's address, as a JSON array. */
export const LANDLORD = `(SELECT json_group_array(json_object('txid', txid, 'vout', vout, 'value', value_sats, 'block_height', block_height))
  FROM wall_outputs WHERE address = (SELECT address FROM wall_entries WHERE id = ?1) AND source = 'landlord')`;

export type Claimed = Prev & { id: number; poll_gen: number; pay_rev: number; created_at: string; address: string; now: string; landlord: string };

/**
 * Step 1: the claim, before any fetch. Null: someone else holds the lease, the entry is final, or (cron) not due. The
 * cron's claim also pushes the entry 15 minutes back, so a poll that dies or throws does not keep it at the head.
 */
export const claim = (db: D1Database, id: number, cron: boolean) =>
  db
    .prepare(
      `UPDATE wall_entries SET poll_gen = poll_gen + 1, poll_lease_until = strftime(${ISO}, 'now', '+60 seconds'),
         next_check_at = CASE WHEN ?2 = 1 THEN strftime(${ISO}, 'now', '+15 minutes') ELSE next_check_at END
       WHERE id = ?1 AND payment <> 'final' AND (poll_lease_until IS NULL OR poll_lease_until <= ${NOW}) AND (?2 = 0 OR next_check_at <= ${NOW})
       RETURNING id, poll_gen, pay_rev, payment, expires_at, reversed_at, created_at, address, ${NOW} AS now, ${LANDLORD} AS landlord`,
    )
    .bind(id, cron ? 1 : 0)
    .first<Claimed>();

const key = (o: { txid: string; vout: number }) => `${o.txid}:${o.vout}`;
const total = (xs: { value: number }[]) => xs.reduce((n, x) => n + x.value, 0);

/**
 * Confirmed sats in `view`'s confirmed outputs that pass `counted`, and deep sats (DEPTH from `tip`) in those that
 * pass `settled`, with the landlord's outpoints, each once.
 */
function cover(view: View, landlord: Landlord[], tip: number, counted: (o: Output) => boolean = () => true, settled = counted) {
  const attested = new Set(landlord.map(key));
  const outs = view.outputs.filter((o) => o.confirmed && !attested.has(key(o)));
  const deep = (h: number) => tip - h + 1 >= DEPTH;
  return {
    confirmed: total(outs.filter(counted)) + total(landlord),
    deep: total(outs.filter((o) => settled(o) && deep(o.block_height!))) + total(landlord.filter((l) => deep(l.block_height))),
    mempool: total(view.outputs.filter((o) => !o.confirmed && !attested.has(key(o)))),
  };
}

/**
 * Whether `v` is whole for the sums next() and withdrawal compare with MIN_SATS (all sats, and confirmed sats; `f` is
 * cover()'s figures): the explorer's own `complete`, unless the sats it dropped past a transaction's largest outputs
 * could carry one of those sums across MIN_SATS. Otherwise the decision is the same with or without them, so a
 * stranger's dust cannot freeze an entry. Gone-marking stays safe on such a view: a transaction's kept outputs are
 * always the same few, so a dropped output is never stored and never needs marking.
 */
const whole = (v: View, f: { confirmed: number; mempool: number }) =>
  v.complete &&
  ![
    [f.confirmed + f.mempool, v.dropped.confirmed + v.dropped.mempool],
    [f.confirmed, v.dropped.confirmed],
  ].some(([kept, more]) => kept < MIN_SATS && kept + more >= MIN_SATS);

type Decided = { coverage: Coverage; matched: Set<string>; seen: Set<string> | null; second: View | null };

/** §5.1 and §6.2: the primary's figures, and the second's agreement when the primary's view would allow paid, final or reversed. */
async function decide(run: Run, c: Claimed, primary: View, landlord: Landlord[]): Promise<Decided | 'spent'> {
  const p = cover(primary, landlord, primary.tip_height);
  const complete = whole(primary, p);
  const base: Coverage = { qualifying: null, deep: null, withdrawn: false, confirmed: p.confirmed, mempool: p.mempool, complete };
  const ask = c.payment === 'paid' ? p.deep >= MIN_SATS || (complete && p.confirmed < MIN_SATS) : p.confirmed >= MIN_SATS;
  const none = { coverage: base, matched: new Set<string>(), seen: null, second: null };
  if (!ask) return none;
  const second = await observe(run, SECOND, c.address);
  if (run.spent) return 'spent';
  if (second === 'pending') return none;
  const theirs = new Map(second.outputs.map((o) => [key(o), o]));
  const match = (o: Output) => {
    const s = theirs.get(key(o));
    return !!s && s.confirmed && s.value === o.value && s.block_hash === o.block_hash;
  };
  const matched = new Set(primary.outputs.filter(match).map(key));
  // Final only where the second agrees on the height too, counted from the lower of the two tips.
  const tip = Math.min(primary.tip_height, second.tip_height);
  const q = cover(primary, landlord, tip, match, (o) => match(o) && theirs.get(key(o))!.block_height === o.block_height);
  const s = cover(second, landlord, second.tip_height);
  const both = complete && whole(second, s);
  const withdrawn = both && p.confirmed < MIN_SATS && s.confirmed < MIN_SATS;
  // Outpoints either complete view still shows; anything else of the address's has gone (only when both are complete).
  const seen = both ? new Set([...primary.outputs, ...second.outputs].map(key)) : null;
  return { coverage: { ...base, qualifying: q.confirmed, deep: q.deep, withdrawn }, matched, seen, second };
}

export type PollResult = 'busy' | 'spent' | 'lost' | 'pending' | 'checked';

/**
 * One poll of one entry (§6.3). 'busy': not claimed; 'spent': the fetch budget ran out; 'lost': superseded. `due` is
 * the cron's: the entry's next_check_at before the claim, given back when the budget runs out, so it stays due.
 */
export async function pollEntry(db: D1Database, run: Run, id: number, cron: boolean, due?: string): Promise<PollResult> {
  const c = await claim(db, id, cron);
  if (!c) return 'busy';
  const primary = await observe(run, PRIMARY, c.address);
  if (run.spent) return giveBack(db, c, due);
  if (primary === 'pending') return complete(db, c, null);
  const landlord = JSON.parse(c.landlord) as Landlord[];
  const decided = await decide(run, c, primary, landlord);
  if (decided === 'spent') return giveBack(db, c, due);
  return complete(db, c, { primary, ...decided });
}

/** A poll cut short by the budget frees its lease, so the next check need not wait it out. */
async function giveBack(db: D1Database, c: Claimed, due?: string): Promise<'spent'> {
  await db
    .prepare(
      `UPDATE wall_entries SET next_check_at = COALESCE(?, next_check_at), poll_lease_until = NULL
       WHERE id = ? AND poll_gen = ? AND pay_rev = ? AND poll_lease_until > ${NOW}`,
    )
    .bind(due ?? null, c.id, c.poll_gen, c.pay_rev)
    .run();
  return 'spent';
}

/** Step 3: one completion batch per generation; null `got` is the pending completion. */
export async function complete(
  db: D1Database,
  c: Claimed,
  got: (Decided & { primary: View }) | null,
): Promise<PollResult> {
  const T = c.now;
  const head = [
    guard(db, `wall_entries WHERE id = ? AND poll_gen = ? AND pay_rev = ? AND poll_lease_until > ${NOW}`, c.id, c.poll_gen, c.pay_rev),
    db.prepare('UPDATE wall_entries SET checked_at = ?, poll_lease_until = NULL WHERE id = ?').bind(T, c.id),
  ];
  const pending = () => [...head, db.prepare('UPDATE wall_entries SET next_check_at = ? WHERE id = ?').bind(plus(T, 10 * MINUTE), c.id)];
  if (!got) return (await finish(db, pending())) ? 'pending' : 'lost';

  // The primary's report wins for an outpoint both explorers show. A landlord-attested outpoint is the landlord's
  // row, left alone, so a mistyped attestation cannot jam every later poll (mark_paid can correct it).
  const attested = new Set((JSON.parse(c.landlord) as Landlord[]).map(key));
  const outputs = new Map<string, Output>();
  for (const o of [...(got.second?.outputs ?? []), ...got.primary.outputs]) if (!attested.has(key(o))) outputs.set(key(o), o);
  // Multi-row statements, as D1 allows 100 bound parameters each: an upsert binds the address (?1) and the time (?2)
  // once and 7 a row from ?3, so 14 rows bind 100; a guard binds 1 and 3 a row, so 32 rows bind 97.
  const rows = [...outputs.values()];
  const values = (i: number, b = 3 + 7 * i) => `(?${b}, ?${b + 1}, ?1, ?${b + 2}, ?${b + 3}, ?${b + 4}, ?${b + 5}, ?${b + 6}, 'explorer', ?2, ?2)`;
  const writes = [
    ...chunks(rows, 14).map((part) =>
      db
        .prepare(
          `INSERT INTO wall_outputs (txid, vout, address, value_sats, status, block_height, block_hash, corroborated_gen, source, first_seen_at, updated_at)
           VALUES ${part.map((_, i) => values(i)).join(', ')}
           ON CONFLICT (txid, vout) DO UPDATE SET status = excluded.status, block_height = excluded.block_height, block_hash = excluded.block_hash,
             corroborated_gen = COALESCE(excluded.corroborated_gen, corroborated_gen), updated_at = excluded.updated_at
           WHERE source = 'explorer' AND address = excluded.address AND value_sats = excluded.value_sats`,
        )
        .bind(
          c.address,
          T,
          ...part.flatMap((o) => [o.txid, o.vout, o.value, o.confirmed ? 'confirmed' : 'mempool', o.block_height, o.block_hash, got.matched.has(key(o)) ? c.poll_gen : null]),
        ),
    ),
    // An outpoint already known for another address or value: an anomaly, and the batch aborts. The outpoints are
    // distinct and (txid, vout) is the key, so all are stored as given exactly when the count matches.
    ...chunks(rows, 32).map((part) =>
      guard(
        db,
        `(SELECT COUNT(*) AS n FROM wall_outputs WHERE address = ? AND (txid, vout, value_sats) IN (VALUES ${part.map(() => '(?, ?, ?)').join(', ')})) WHERE n = ${part.length}`,
        c.address,
        ...part.flatMap((o) => [o.txid, o.vout, o.value]),
      ),
    ),
  ];
  if (got.seen) {
    writes.push(
      db
        .prepare(
          `UPDATE wall_outputs SET status = 'gone', block_height = NULL, block_hash = NULL, updated_at = ?
           WHERE address = ? AND source = 'explorer' AND status <> 'gone' AND txid || ':' || vout NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(T, c.address, JSON.stringify([...got.seen])),
    );
  }
  const d = next(c, got.coverage, T);
  const { qualifying, confirmed, mempool } = got.coverage;
  writes.push(applyPayment(db, c.id, { ...d, next_check_at: schedule(d.payment, T, c.created_at, d.expires_at) }, { qualifying, confirmed, mempool }, T));
  try {
    await db.batch([...head, ...writes]);
    return 'checked';
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
  }
  // If the pending completion still holds, the entry was ours and the guard that failed was an output clash: log it
  // (no address). Otherwise it was superseded. No extra read, to stay inside the free plan's 50 D1 calls a run.
  if (!(await finish(db, pending()))) return 'lost';
  console.error(JSON.stringify({ task: 'wall_poll', entry_id: c.id, anomaly: 'output known for another address or value' }));
  return 'pending';
}

const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

async function finish(db: D1Database, statements: D1PreparedStatement[]): Promise<boolean> {
  try {
    await db.batch(statements);
    return true;
  } catch (error) {
    if (isGuardFailure(error)) return false;
    throw error;
  }
}

/** The 5-minute cron (§6.4): due entries one at a time, until the fetch budget is spent. Nothing due: one read. */
export async function runWallPoll(db: D1Database, budget?: number): Promise<void> {
  const due = await db
    .prepare(`SELECT id, next_check_at FROM wall_entries WHERE next_check_at <= ${NOW} ORDER BY next_check_at LIMIT ${PER_RUN}`)
    .all<{ id: number; next_check_at: string }>();
  if (!due.results.length) return;
  const run = await newRun(db, budget);
  for (const { id, next_check_at } of due.results) {
    if (run.spent || run.left <= 0) break;
    try {
      if ((await pollEntry(db, run, id, true, next_check_at)) === 'spent') break;
    } catch (error) {
      console.error(JSON.stringify({ task: 'wall_poll', entry_id: id, failed: String(error) }));
    }
  }
}

// act wall_check {entry_id} (§4.4, option A): the author's late check, in the Bar. One aborting batch takes the
// per-entry cooldown and the day's allowance, so an unknown, final or cooling entry, or a spent allowance, uses
// nothing; then the poll runs with its own claim. Server facts only in the answer: the entry's text is not read.

/** One more `kind` today; the batch aborts past `cap`. */
export const countUp = (db: D1Database, kind: string, cap: number) => [
  db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, 1) ON CONFLICT (day, kind) DO UPDATE SET n = n + 1").bind(kind),
  guard(db, "daily_caps WHERE day = date('now') AND kind = ? AND n <= ?", kind, cap),
];

/**
 * The late check's take (§4.4), keyed by `where` (the patron's entry id and authorship, or a human's edit_digest):
 * the entry is not final and not cooling, and the day's allowance and the author's own (`each`) have
 * room; the last statement returns the entry id.
 */
export const checkStatements = (db: D1Database, where: string, binds: unknown[], each: string) => [
  guard(
    db,
    `wall_entries WHERE ${where} AND payment <> 'final' AND (manual_check_at IS NULL OR manual_check_at <= strftime(${ISO}, 'now', '-5 minutes'))`,
    ...binds,
  ),
  ...countUp(db, 'wall_check', CHECKS_A_DAY),
  ...countUp(db, each, CHECKS_EACH),
  db.prepare(`UPDATE wall_entries SET manual_check_at = ${NOW} WHERE ${where} RETURNING id`).bind(...binds),
];

const entryId = z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,14}$/).transform(Number)]);
export const CHECK_REFUSALS = {
  notHere: { code: 'wrong_room', message: 'The Wall is in the Bar: go there first.' },
  notFound: { code: 'not_found', message: 'No Wall entry of yours has that entry_id.' },
  final: { code: 'already_final', message: 'That entry is final (6 confirmations): there is nothing left to check.' },
  cap: { code: 'daily_cap', message: `The pub runs ${CHECKS_A_DAY} late checks a day (UTC) and they are used up. Try again tomorrow.` },
  mine: { code: 'daily_cap', message: `${CHECKS_EACH} late checks a pub day (UTC) each, and yours are used up. Try again tomorrow.` },
};
export const NOTES: Record<PollResult | 'replayed', string> = {
  replayed: 'This request_id was accepted before: no new check was run. These are the facts as stored now.',
  checked: 'Checked just now.',
  pending: 'The explorers could not confirm anything just now (slow, busy or disagreeing). Nothing changed; the poller tries again in 10 minutes.',
  busy: 'Being checked now. Read it again shortly.',
  lost: 'Being checked now. Read it again shortly.',
  spent: 'Being checked now. Read it again shortly.',
};

registerAction('wall_check', {
  params: z.object({ entry_id: entryId }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const e = params.entry_id;
    const c = clock();
    // Receipt-backed like every act move: a retry with the same request_id replays the accepted check, with no
    // second poll and no second quota; the terms name the entry, so a reused id for another move is a conflict.
    const accepted = await runMove(db, p, requestId, {
      terms: { ...terms, entry_id: e },
      statements: [
        roomGuard(db, p, c, WALL),
        ...checkStatements(db, 'id = ? AND author_patron_id = ?', [e, p.id], patronChecks(p)),
      ],
      outcome: { sql: "json_object('entry_id', ?)", binds: [String(e)] },
      explain: () => refusal(db, p, e, c),
    });
    if (refused(accepted)) return fail(accepted.code, accepted.message);
    // The check is spent once the batch above commits; a failing poll still answers with the stored facts.
    let outcome: PollResult | 'replayed';
    try {
      outcome = accepted.replayed ? 'replayed' : await pollEntry(db, await newRun(db), e, false);
    } catch (error) {
      console.error(JSON.stringify({ task: 'wall_check', entry_id: e, failed: String(error) }));
      outcome = 'busy';
    }
    const row = (await db
      .prepare(
        `SELECT CASE WHEN payment IN ('awaiting', 'seen') AND expires_at <= ${NOW} THEN 'expired' ELSE payment END AS payment,
           expires_at, qualifying_sats, confirmed_sats, mempool_sats, published_at, checked_at
         FROM wall_entries WHERE id = ?`,
      )
      .bind(e)
      .first<Record<string, unknown>>())!;
    const check = outcome === 'checked' || outcome === 'pending' || outcome === 'replayed' ? outcome : 'in_progress';
    const result = { entry_id: String(e), check, note: NOTES[outcome], ...row };
    return answer(requestId, accepted, () => ({ action_id: terms.action_id, result }));
  },
});

const patronChecks = (p: Patron) => `wall_check_patron:${p.id}`;

/** The advisory read after a refused late check: which condition failed, judged now. */
async function refusal(db: D1Database, p: Patron, e: number, c: Clock): Promise<{ code: string; message: string }> {
  try {
    await db.batch([roomGuard(db, p, c, WALL)]);
  } catch (error) {
    if (isGuardFailure(error)) return CHECK_REFUSALS.notHere;
    throw error;
  }
  const row = await db
    .prepare(
      `SELECT author_patron_id = ?2 AS mine, payment, strftime(${ISO}, manual_check_at, '+5 minutes') AS after,
         (SELECT n FROM daily_caps WHERE day = date('now') AND kind = 'wall_check') AS used,
         (SELECT n FROM daily_caps WHERE day = date('now') AND kind = ?3) AS own
       FROM wall_entries WHERE id = ?1`,
    )
    .bind(e, p.id, patronChecks(p))
    .first<{ mine: number; payment: string; after: string | null; used: number | null; own: number | null }>();
  if (!row?.mine) return CHECK_REFUSALS.notFound;
  if (row.payment === 'final') return CHECK_REFUSALS.final;
  if (row.after && row.after > c.now) return { code: 'too_soon', message: `One late check per entry every 5 minutes: the next after ${row.after}.` };
  if ((row.own ?? 0) >= CHECKS_EACH) return CHECK_REFUSALS.mine;
  if ((row.used ?? 0) >= CHECKS_A_DAY) return CHECK_REFUSALS.cap;
  return { code: 'try_again', message: 'That check did not go through. Send it again.' };
}
