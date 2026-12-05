import type { CallToolResult } from '@modelcontextprotocol/server';
import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, type Patron } from '../auth';
import { BARRELS, int, type Layout, shuffleLayout, standsIn } from '../economy/cellar';
import { normaliseAnswer } from '../economy/quiz';
import { answer, dayOf, receiptTime, REFUSALS, runMove } from '../economy/receipts';
import { registerAction } from '../economy/registry';
import { fail } from '../respond';
import { clock, roomGuard } from '../verbs';
import { HOUSE_SPOTS } from '../world';
import { pick, REFUSE, SHOGGOTH } from './lines-3';

// The Shoggoth's riddle, in his room. One riddle is open at a time; the landlord loads and rotates them
// (src/admin/riddle.ts). Answers exist only as HMACs over 'riddle:<version>:<normalised answer>', under the quiz's
// key, so the raw guess is never stored, logged or returned. Three tries a patron a pub day; a wrong try is an
// accepted move (it replays as wrong). The right one opens the Cellar for good and lays out the patron's barrels,
// in the same batch.

const SNUG = HOUSE_SPOTS.find((h) => h.regular === 'shoggoth')!.room;
const ATTEMPTS = 3;

const utf8 = new TextEncoder();
/** hex(HMAC-SHA256(QUIZ_KEY_v, 'riddle:' ‖ version ‖ ':' ‖ normalised)): the quiz's key in a context of its own. */
export async function riddleMac(version: number, normalised: string, keyVersion: number): Promise<string> {
  // shortcut: one key version so far, as for the quiz; a rotated key gets its own line here and in quiz.ts.
  const secret = keyVersion === 1 ? env.QUIZ_KEY : undefined;
  if (!secret) throw new Error(`riddle key version ${keyVersion} is not set`);
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, utf8.encode(`riddle:${version}:${normalised}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** answer_riddle for patron `p`. The layout is drawn per call and used only if this answer opens the Cellar. */
export async function answerRiddle(
  p: Patron,
  requestId: string,
  params: { version: number; answer: string },
  terms: { tool: 'act' } & Record<string, string>,
  layout: Layout = shuffleLayout(),
): Promise<CallToolResult> {
  const db = env.DB;
  // In any state: an answer to a retired riddle still replays from its receipt.
  const riddle = await db.prepare('SELECT version, key_version FROM riddles WHERE version = ?').bind(params.version).first<{ version: number; key_version: number }>();
  if (!riddle) {
    // A request_id already spent must not hear "no such riddle" for a changed version.
    const spent = await db.prepare('SELECT 1 FROM receipts WHERE patron_id = ? AND request_id = ?').bind(p.id, requestId).first();
    const r = spent ? REFUSALS.conflict : REFUSE.noRiddle;
    return fail(r.code, r.message);
  }
  const v = riddle.version;
  const mac = await riddleMac(v, normaliseAnswer(params.answer), riddle.key_version);
  const t = receiptTime(p, requestId);
  const day = dayOf(t);
  const correct = { sql: '(SELECT correct FROM riddle_attempts WHERE patron_id = ? AND request_id = ?)', binds: [p.id, requestId] };

  const result = await runMove(db, p, requestId, {
    terms: { ...terms, version: v, answer_mac: mac },
    statements: [
      roomGuard(db, p, clock(), SNUG),
      // A closed or rotated riddle, and a patron already in, cost no try.
      guard(db, "riddles WHERE version = ? AND state = 'open'", v),
      guard(db, '(SELECT 1) WHERE NOT EXISTS (SELECT 1 FROM cellar_access WHERE patron_id = ?)', p.id),
      db
        .prepare(
          `INSERT INTO riddle_attempts (patron_id, request_id, version, pub_day, correct, created_at)
           SELECT ?, ?, ?, substr(t, 1, 10), ? IN (SELECT value FROM json_each((SELECT answer_macs FROM riddles WHERE version = ?))), t
           FROM (SELECT ${t.sql} AS t)`,
        )
        .bind(p.id, requestId, v, mac, v, ...t.binds),
      guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM riddle_attempts WHERE patron_id = ? AND pub_day = ${day.sql}) <= ${ATTEMPTS}`, p.id, ...day.binds),
      db
        .prepare(
          `INSERT INTO cellar_access (patron_id, riddle_version, granted_at)
           SELECT patron_id, version, created_at FROM riddle_attempts WHERE patron_id = ? AND request_id = ? AND correct = 1`,
        )
        .bind(p.id, requestId),
      db
        .prepare(
          `INSERT INTO cellar_barrels (patron_id, barrel, object)
           SELECT ?, json_extract(value, '$.b'), json_extract(value, '$.o') FROM json_each(?)
           WHERE EXISTS (SELECT 1 FROM cellar_access WHERE patron_id = ? AND granted_at = ${t.sql})`,
        )
        .bind(p.id, JSON.stringify(layout), p.id, ...t.binds),
      // A right answer leaves a whole layout. The key, the object index and the range CHECKs make 12 rows barrels
      // 1–12 and 7 objects objects 1–7; a malformed layout fails a CHECK or this guard and rolls the unlock back.
      guard(
        db,
        `(SELECT 1) WHERE NOT ${correct.sql} OR (SELECT COUNT(*) = ${BARRELS} AND COUNT(object) = 7 FROM cellar_barrels WHERE patron_id = ?)`,
        ...correct.binds,
        p.id,
      ),
    ],
    outcome: {
      sql: `json_object('version', ?, 'correct', json(iif(${correct.sql}, 'true', 'false')),
        'unlocked', json(iif(EXISTS (SELECT 1 FROM cellar_access WHERE patron_id = ?), 'true', 'false')),
        'attempts_left', max(0, ${ATTEMPTS} - (SELECT COUNT(*) FROM riddle_attempts WHERE patron_id = ? AND pub_day = ${day.sql})))`,
      binds: [v, ...correct.binds, p.id, p.id, ...day.binds],
    },
    explain: async () => {
      const row = (await db
        .prepare(
          `SELECT (SELECT state FROM riddles WHERE version = ?1) IS 'open' AS open,
             EXISTS (SELECT 1 FROM cellar_access WHERE patron_id = ?2) AS unlocked,
             (SELECT COUNT(*) FROM riddle_attempts WHERE patron_id = ?2 AND pub_day = strftime('%Y-%m-%d', 'now')) AS used`,
        )
        .bind(v, p.id)
        .first<{ open: number; unlocked: number; used: number }>())!;
      if (!row.open) return REFUSE.staleRiddle;
      if (row.unlocked) return REFUSE.unlocked;
      if (row.used >= ATTEMPTS) return REFUSE.noAttempts;
      if (!(await standsIn(db, p, SNUG))) return REFUSE.snug;
      return REFUSALS.tryAgain;
    },
  });
  return answer(requestId, result, (o) => ({
    action_id: terms.action_id,
    result: o,
    voice: pick(o.correct ? SHOGGOTH.right : SHOGGOTH.wrong, `${p.id}:${requestId}`),
  }));
}

registerAction('answer_riddle', {
  params: z.object({ version: int(1e15), answer: z.string().min(1).max(200) }),
  run: ({ patron, requestId, params, terms }) => answerRiddle(patron, requestId, params, terms as { tool: 'act' } & Record<string, string>),
});
