import { guard } from '../auth';
import { answerMac, FACTS, KEY_VERSION, normaliseAnswer } from '../economy/quiz';

// The landlord's quiz desk, behind the Access check in src/admin.ts. JSON in and out:
//   GET  /admin/quiz                 bank rows (loading, ready, used) and quizzes with their settlements
//   POST /admin/quiz/bank            {kind: 'puzzle', question, answers: [..]} or {kind: 'fact', fact, question}
//   POST /admin/quiz/bank/delete     {id}: an unused row (a crashed load, or a duplicate)
// A puzzle's answers are MAC'd here and dropped: they are never stored, logged or echoed back.

const noStore = { 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: noStore });
const bad = (error: string) => json({ error }, 400);

export async function quizAdmin(request: Request, db: D1Database): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/admin/quiz' && request.method === 'GET') return list(db);
  if (request.method !== 'POST') return json({ error: 'Not found.' }, 404);
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (pathname === '/admin/quiz/bank') return load(db, body);
  if (pathname === '/admin/quiz/bank/delete') return remove(db, body.id);
  return json({ error: 'Not found.' }, 404);
}

// shortcut: a load is not idempotent; a retry after a lost response makes a second row, which the landlord sees in
// the list and deletes. Add a form key if that ever happens.
async function load(db: D1Database, body: Record<string, unknown>): Promise<Response> {
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > 500) return bad('question is 1 to 500 characters.');

  if (body.kind === 'fact') {
    if (!FACTS.includes(body.fact as (typeof FACTS)[number])) return bad(`fact is one of ${FACTS.join(', ')}.`);
    const row = (await db
      .prepare("INSERT INTO quiz_bank (kind, fact, question, key_version, ready) VALUES ('fact', ?, ?, ?, 1) RETURNING id")
      .bind(body.fact, question, KEY_VERSION)
      .first<{ id: number }>())!;
    return json({ id: row.id, kind: 'fact', fact: body.fact, state: 'ready' });
  }

  if (body.kind !== 'puzzle') return bad("kind is 'puzzle' or 'fact'.");
  const raw = Array.isArray(body.answers) ? body.answers : [];
  if (!raw.length || raw.length > 20 || raw.some((a) => typeof a !== 'string' || a.length > 200)) {
    return bad('answers is a list of 1 to 20 strings of up to 200 characters: every accepted form, e.g. "12" and "twelve".');
  }
  const answers = [...new Set((raw as string[]).map(normaliseAnswer))];
  if (answers.includes('')) return bad('Every answer needs a letter or a digit once normalised.');

  // The id first (a loading row the opener never takes), then the MACs bound to it, then one guarded publish.
  const { id } = (await db
    .prepare("INSERT INTO quiz_bank (kind, question, key_version, ready) VALUES ('puzzle', ?, ?, 0) RETURNING id")
    .bind(question, KEY_VERSION)
    .first<{ id: number }>())!;
  const macs = await Promise.all(answers.map((a) => answerMac(id, a, KEY_VERSION)));
  const updated = await db.batch([
    guard(db, 'quiz_bank WHERE id = ? AND ready = 0', id),
    db.prepare('UPDATE quiz_bank SET answer_macs = ?, ready = 1 WHERE id = ?').bind(JSON.stringify(macs), id),
  ]).catch(() => null);
  // The loading row was deleted from the list while its MACs were computed.
  if (!updated) return json({ error: 'That row was deleted while it loaded. Load it again.' }, 409);
  return json({ id, kind: 'puzzle', answers: macs.length, state: 'ready' });
}

async function remove(db: D1Database, id: unknown): Promise<Response> {
  if (!Number.isSafeInteger(id)) return bad('id is a bank row id.');
  const gone = await db.prepare('DELETE FROM quiz_bank WHERE id = ? AND used_on IS NULL RETURNING id').bind(id).first();
  return gone ? json({ deleted: id }) : json({ error: 'No unused bank row has that id.' }, 409);
}

async function list(db: D1Database): Promise<Response> {
  const [bank, quizzes] = await db.batch([
    db.prepare(
      `SELECT id, kind, fact, question, key_version, used_on, created_at,
         CASE WHEN used_on IS NOT NULL THEN 'used' WHEN ready = 1 THEN 'ready' ELSE 'loading' END AS state
       FROM quiz_bank ORDER BY id DESC LIMIT 100`,
    ),
    db.prepare(
      `SELECT q.id, q.pub_day, q.state, q.bank_id, q.question, q.pot, q.created_at,
         (SELECT COUNT(*) FROM quiz_attempts a WHERE a.quiz_id = q.id) AS attempts,
         s.correct_count, s.prize_each, s.raffle, s.created_at AS settled_at,
         (SELECT COUNT(*) FROM quiz_winners w WHERE w.quiz_id = q.id) AS winners,
         (SELECT COALESCE(SUM(prize), 0) FROM quiz_winners w WHERE w.quiz_id = q.id) AS minted
       FROM quizzes q LEFT JOIN quiz_settlements s ON s.quiz_id = q.id ORDER BY q.pub_day DESC LIMIT 60`,
    ),
  ]);
  return json({ bank: bank.results, quizzes: quizzes.results });
}
