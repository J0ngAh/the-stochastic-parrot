import { guard, isGuardFailure } from '../auth';
import { KEY_VERSION, normaliseAnswer } from '../economy/quiz';
import { riddleMac } from '../regulars/riddle';

// The landlord's riddles for the Shoggoth, behind the Access check in src/admin.ts. JSON in and out:
//   GET  /admin/riddles           every riddle with its state (loading, ready, open, retired) and its tries
//   POST /admin/riddles           {question, answers: [..]}: loads a ready riddle
//   POST /admin/riddles/open      {version}: opens a ready riddle, retiring the open one
//   POST /admin/riddles/delete    {version}: a loading or ready one (a crashed load, or a duplicate)
// Answers are MAC'd here and dropped: they are never stored, logged or echoed back.

const noStore = { 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: noStore });
const bad = (error: string) => json({ error }, 400);
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export async function riddleAdmin(request: Request, db: D1Database): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/admin/riddles' && request.method === 'GET') return list(db);
  if (request.method !== 'POST') return json({ error: 'Not found.' }, 404);
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (pathname === '/admin/riddles') return load(db, body);
  if (pathname === '/admin/riddles/open') return open(db, body.version);
  if (pathname === '/admin/riddles/delete') return remove(db, body.version);
  return json({ error: 'Not found.' }, 404);
}

// shortcut: a load is not idempotent; a retry after a lost response makes a second row, which the landlord sees in
// the list and deletes, as for the quiz bank.
async function load(db: D1Database, body: Record<string, unknown>): Promise<Response> {
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > 500) return bad('question is 1 to 500 characters.');
  const raw = Array.isArray(body.answers) ? body.answers : [];
  if (!raw.length || raw.length > 20 || raw.some((a) => typeof a !== 'string' || a.length > 200)) {
    return bad('answers is a list of 1 to 20 strings of up to 200 characters: every accepted form, e.g. "a map" and "map".');
  }
  const answers = [...new Set((raw as string[]).map(normaliseAnswer))];
  if (answers.includes('')) return bad('Every answer needs a letter or a digit once normalised.');

  // The version first (a loading row nobody can open), then the MACs bound to it, then one guarded publish.
  const { version } = (await db
    .prepare('INSERT INTO riddles (question, key_version) VALUES (?, ?) RETURNING version')
    .bind(question, KEY_VERSION)
    .first<{ version: number }>())!;
  const macs = await Promise.all(answers.map((a) => riddleMac(version, a, KEY_VERSION)));
  const updated = await db
    .batch([
      guard(db, "riddles WHERE version = ? AND state = 'loading'", version),
      db.prepare("UPDATE riddles SET answer_macs = ?, state = 'ready' WHERE version = ?").bind(JSON.stringify(macs), version),
    ])
    .catch((error) => {
      if (isGuardFailure(error)) return null;
      throw error;
    });
  // The loading row was deleted from the list while its MACs were computed.
  if (!updated) return json({ error: 'That riddle was deleted while it loaded. Load it again.' }, 409);
  return json({ version, answers: macs.length, state: 'ready' });
}

async function open(db: D1Database, version: unknown): Promise<Response> {
  if (!Number.isSafeInteger(version)) return bad('version is a riddle version.');
  try {
    await db.batch([
      guard(db, "riddles WHERE version = ? AND state = 'ready'", version),
      db.prepare(`UPDATE riddles SET state = 'retired', retired_at = ${NOW} WHERE state = 'open'`),
      db.prepare(`UPDATE riddles SET state = 'open', opened_at = ${NOW} WHERE version = ?`).bind(version),
      guard(db, "riddles WHERE state = 'open' AND version = ?", version),
    ]);
  } catch (error) {
    if (isGuardFailure(error)) return json({ error: 'No ready riddle has that version.' }, 409);
    throw error;
  }
  return json({ version, state: 'open' });
}

// Only a riddle nobody could answer: an open or retired one is what its attempts replay against.
async function remove(db: D1Database, version: unknown): Promise<Response> {
  if (!Number.isSafeInteger(version)) return bad('version is a riddle version.');
  const gone = await db.prepare("DELETE FROM riddles WHERE version = ? AND state IN ('loading', 'ready') RETURNING version").bind(version).first();
  return gone ? json({ deleted: version }) : json({ error: 'No loading or ready riddle has that version.' }, 409);
}

async function list(db: D1Database): Promise<Response> {
  const { results } = await db
    .prepare(
      `SELECT r.version, r.question, r.state, r.key_version, r.opened_at, r.retired_at,
         (SELECT COUNT(*) FROM riddle_attempts a WHERE a.version = r.version) AS attempts,
         (SELECT COUNT(*) FROM cellar_access c WHERE c.riddle_version = r.version) AS solved
       FROM riddles r ORDER BY r.version DESC LIMIT 100`,
    )
    .all();
  return json({ riddles: results });
}
