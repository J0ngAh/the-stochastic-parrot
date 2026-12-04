import type { CallToolResult } from '@modelcontextprotocol/server';
import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, isGuardFailure, type Patron, sha256Hex, TINY, writeGuard } from '../auth';
import { answer, canonical, dayOf, receiptTime, REFUSALS, type Refusal, runMove } from '../economy/receipts';
import { registerAction } from '../economy/registry';
import { fail, ok } from '../respond';
import { normaliseText, screen } from '../screen';
import { clock, credentialStale, fresh, presence, roomGuard, stale } from '../verbs';
import { ROOMS } from '../world';
import { PAY_COLUMNS, payFacts, type PayRow } from './page';
import { MIN_SATS, RULES } from './rules';

// A patron's Wall moves (states §4.1, §4.2, §4.5): draft an entry and get a fresh pool address, read the Wall or
// its own entries, and rewrite a hidden entry. Name and message are patron-written: they leave only inside
// untrusted_patron_data, and only while the entry is visible. Payment moves live in the poller (src/wall/poll.ts).

/** The room that declares the Wall. */
export const WALL = ROOMS.find((r) => r.mechanics.includes('wall'))!.id;
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const PER_PATRON = 2;
const PER_DAY = 50;
const PAGE = 20;
const NAME = 32;
const MESSAGE = 280;

const R = {
  wrongRoom: { code: 'wrong_room', message: 'The Wall is in the Bar: go there first.' },
  full: { code: 'wall_full', message: 'Tiny taps the Wall. "Full. The landlord has been told." Try again another day.' },
  mine: { code: 'daily_cap', message: `${PER_PATRON} Wall drafts a pub day (UTC) each. Try again tomorrow.` },
  all: { code: 'daily_cap', message: `The Wall takes ${PER_DAY} drafts a pub day (UTC) in all, and today's are taken. Try again tomorrow.` },
  notYours: { code: 'not_yours', message: 'You wrote no such entry. read_wall with mine: true lists yours.' },
  notHidden: { code: 'not_hidden', message: 'Only an entry the landlord has hidden can be rewritten.' },
  notPaid: { code: 'not_paid', message: 'Only a paid entry keeps its slot to rewrite; an unpaid one can be drafted again.' },
} satisfies Record<string, Refusal>;
const staleVersion = (current: number): Refusal => ({
  code: 'stale_version',
  message: `That entry has moved on: it is at version ${current} now. read_wall with mine: true shows it.`,
});

type Text = { name: string; message: string };
/** Normalised as notices store text; bounded in characters (code points, as SQLite counts them); screened. */
function clean(raw: Text): Text | CallToolResult {
  const out = { name: normaliseText(raw.name), message: normaliseText(raw.message) };
  for (const [field, max] of [['name', NAME], ['message', MESSAGE]] as const) {
    const n = [...out[field]].length;
    if (n < 1 || n > max) return fail('invalid_call', `${field} must be 1 to ${max} characters after trimming.`);
  }
  // Joiners stay in the stored text but must not split a key past the screen.
  const refused = screen({ name: out.name.replace(/[‌‍]/g, ''), message: out.message.replace(/[‌‍]/g, '') });
  if (refused) return fail('text_refused', TINY.refused.replace('field: text', `field: ${refused}`));
  return out;
}
const failed = (x: Text | CallToolResult): x is CallToolResult => 'isError' in x;
/** Terms carry a digest of the text, never the text. */
const digest = (t: Text) => sha256Hex(canonical(t));

async function inRoom(db: D1Database, p: Patron): Promise<boolean> {
  try {
    await db.batch([roomGuard(db, p, clock(), WALL)]);
    return true;
  } catch (error) {
    if (isGuardFailure(error)) return false;
    throw error;
  }
}

type Row = PayRow & { moderation: string; mod_version: number; mod_reason: string | null; published_at: string | null; name: string; message: string };
const ENTRY = `SELECT ${PAY_COLUMNS}, moderation, mod_version, mod_reason, published_at, name, message FROM wall_entries`;

/** An author's view of one entry: payment facts and moderation at the top, the text only while visible. */
function authorView(r: Row, origin: string, texts: Record<string, Text>) {
  if (r.moderation === 'visible') texts[String(r.id)] = { name: r.name, message: r.message };
  return {
    entry_id: String(r.id),
    ...payFacts(r, origin),
    published_at: r.published_at,
    moderation: r.moderation,
    mod_version: r.mod_version,
    mod_reason: r.mod_reason,
  };
}

const text = { name: z.string().max(4 * NAME), message: z.string().max(4 * MESSAGE) };

registerAction('wall_draft', {
  params: z.object({ ...text, accept_rules: z.literal(true).describe(RULES) }),
  run: async ({ patron: p, requestId, params, terms, origin }) => {
    const t0 = clean(params);
    if (failed(t0)) return t0;
    const db = env.DB;
    const t = receiptTime(p, requestId);
    const day = dayOf(t);
    const payId = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const NEW = 'FROM wall_entries WHERE author_patron_id = ? AND request_id = ?';
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, text: await digest(t0) },
      statements: [
        roomGuard(db, p, clock(), WALL),
        guard(
          db,
          `(SELECT 1) WHERE (SELECT COUNT(*) FROM wall_entries WHERE author_patron_id = ? AND created_at >= ${day.sql}) < ${PER_PATRON}`,
          p.id,
          ...day.binds,
        ),
        guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM wall_entries WHERE created_at >= ${day.sql}) < ${PER_DAY}`, ...day.binds),
        // The lowest free address, by scalar subquery into the NOT NULL column: an empty pool aborts (wall_full).
        db
          .prepare(
            `INSERT INTO wall_entries (pay_id, author_patron_id, request_id, name, message, address, created_at, expires_at, next_check_at)
             SELECT ?, ?, ?, ?, ?, (SELECT address FROM wall_addresses WHERE entry_id IS NULL ORDER BY wallet_index LIMIT 1),
               t, strftime(${ISO}, t, '+24 hours'), strftime(${ISO}, t, '+10 minutes') FROM (SELECT ${t.sql} AS t)`,
          )
          .bind(payId, p.id, requestId, t0.name, t0.message, ...t.binds),
        db
          .prepare(`UPDATE wall_addresses SET entry_id = (SELECT id ${NEW}) WHERE address = (SELECT address ${NEW})`)
          .bind(p.id, requestId, p.id, requestId),
        guard(db, `wall_addresses WHERE entry_id = (SELECT id ${NEW})`, p.id, requestId),
      ],
      outcome: {
        sql: `(SELECT json_object('entry_id', CAST(id AS TEXT), 'pay_id', pay_id, 'address', address, 'min_sats', ?,
          'expires_at', expires_at) ${NEW})`,
        binds: [MIN_SATS, p.id, requestId],
      },
      explain: async () => {
        if (!(await inRoom(db, p))) return R.wrongRoom;
        const n = await db
          .prepare(
            `SELECT (SELECT COUNT(*) FROM wall_entries WHERE author_patron_id = ?1 AND created_at >= ?2) AS mine,
               (SELECT COUNT(*) FROM wall_entries WHERE created_at >= ?2) AS every`,
          )
          .bind(p.id, new Date().toISOString().slice(0, 10))
          .first<{ mine: number; every: number }>();
        return n!.mine >= PER_PATRON ? R.mine : n!.every >= PER_DAY ? R.all : REFUSALS.tryAgain;
      },
      constraints: [['NOT NULL constraint failed: wall_entries.address', R.full]],
    });
    return answer(requestId, result, async (o) => {
      // Resolved now, so a replay shows today's payment figures and drops text the landlord has since hidden.
      const row = await db.prepare(`${ENTRY} WHERE id = ?`).bind(Number(o.entry_id)).first<Row>();
      const texts: Record<string, Text> = {};
      return { action_id: terms.action_id, result: { ...o, ...authorView(row!, origin, texts), rules: RULES }, untrusted_patron_data: { entries: texts } };
    });
  },
});

registerAction('read_wall', {
  read: true,
  params: z.object({
    before: z.string().regex(/^[1-9]\d{0,14}$/).optional().describe('next_before from the previous page.'),
    mine: z.boolean().optional().describe('true: your own entries in any state, with payment and moderation.'),
  }),
  // A plain read with no receipt: request_id is ignored. It renews presence like whoami.
  run: async ({ patron: p, requestId, params, terms, origin }) => {
    const db = env.DB;
    const c = clock();
    const write = !fresh(p, c) || p.recap_until !== null;
    const before = params.before === undefined ? null : Number(params.before);
    const read = params.mine
      ? db.prepare(`${ENTRY} WHERE author_patron_id = ?1 AND (?2 IS NULL OR id < ?2) ORDER BY id DESC LIMIT ${PAGE + 1}`).bind(p.id, before)
      : db
          .prepare(
            `SELECT id, publish_seq, published_at, name, message FROM wall_entries
             WHERE payment IN ('paid', 'final') AND moderation = 'visible' AND (?1 IS NULL OR publish_seq < ?1)
             ORDER BY publish_seq DESC LIMIT ${PAGE + 1}`,
          )
          .bind(before);
    let rows: (Row & { publish_seq: number })[];
    try {
      const results = await db.batch([
        ...(write ? [writeGuard(db, p)] : []),
        roomGuard(db, p, c, WALL),
        ...(write ? presence(db, p, c, 'ack') : []),
        read,
      ]);
      rows = results.at(-1)!.results as (Row & { publish_seq: number })[];
    } catch (error) {
      if (!isGuardFailure(error)) throw error;
      return (await credentialStale(p, db)) ? stale() : fail(R.wrongRoom.code, R.wrongRoom.message);
    }
    const more = rows.length > PAGE;
    rows = rows.slice(0, PAGE);
    const last = rows.at(-1);
    const next_before = more && last ? String(params.mine ? last.id : last.publish_seq) : null;
    const texts: Record<string, Text> = {};
    const entries = params.mine
      ? rows.map((r) => authorView(r, origin, texts))
      : rows.map((r) => {
          texts[String(r.id)] = { name: r.name, message: r.message };
          return { entry_id: String(r.id), published_at: r.published_at };
        });
    return ok({ receipt_id: requestId, replayed: false, action_id: terms.action_id, result: { entries, next_before }, untrusted_patron_data: { entries: texts } });
  },
});

registerAction('wall_rewrite', {
  params: z.object({
    entry_id: z.union([z.number().int().positive().max(1e15), z.string().regex(/^[1-9]\d{0,14}$/).transform(Number)]),
    expected_version: z.number().int().nonnegative(),
    ...text,
  }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const t0 = clean(params);
    if (failed(t0)) return t0;
    const db = env.DB;
    const { entry_id: e, expected_version: v } = params;
    const t = receiptTime(p, requestId);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, entry_id: e, expected_version: v, text: await digest(t0) },
      statements: [
        roomGuard(db, p, clock(), WALL),
        // DESIGN: a hidden *paid* entry keeps its slot (reversed was paid, and may be re-mined).
        guard(
          db,
          "wall_entries WHERE id = ? AND author_patron_id = ? AND moderation = 'hidden' AND mod_version = ? AND payment IN ('paid', 'final', 'reversed')",
          e,
          p.id,
          v,
        ),
        // The old text is overwritten, and the hide reason with it; the new text waits for the landlord.
        db
          .prepare(
            `UPDATE wall_entries SET name = ?, message = ?, moderation = 'review', mod_version = mod_version + 1, mod_reason = NULL, mod_at = ${t.sql}
             WHERE id = ?`,
          )
          .bind(t0.name, t0.message, ...t.binds, e),
      ],
      outcome: {
        sql: "json_object('entry_id', ?, 'moderation', 'review', 'mod_version', (SELECT mod_version FROM wall_entries WHERE id = ?))",
        binds: [String(e), e],
      },
      explain: async () => {
        if (!(await inRoom(db, p))) return R.wrongRoom;
        const row = await db
          .prepare('SELECT author_patron_id, moderation, mod_version, payment FROM wall_entries WHERE id = ?')
          .bind(e)
          .first<{ author_patron_id: string | null; moderation: string; mod_version: number; payment: string }>();
        if (!row || row.author_patron_id !== p.id) return R.notYours;
        if (row.moderation !== 'hidden') return R.notHidden;
        if (!['paid', 'final', 'reversed'].includes(row.payment)) return R.notPaid;
        if (row.mod_version !== v) return staleVersion(row.mod_version);
        return REFUSALS.tryAgain;
      },
    });
    return answer(requestId, result, (o) => ({ action_id: terms.action_id, result: o }));
  },
});
