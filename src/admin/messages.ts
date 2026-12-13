import { guard, isGuardFailure } from '../auth';

// The landlord's chat moderation, behind /admin's Access check. JSON in and out:
//   GET  /admin/messages?room=bar   the room's latest 50 lines (any room when room is left out), hidden ones included
//   POST /admin/messages            {action: 'hide' | 'show', id}: hides a line from every reader (look, the gallery,
//                                   the regulars' prompts) or shows it again. A retry is a no-op.
// Patron text is returned only inside untrusted_patron_data, as JSON, never HTML.

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const refuse = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status, headers });
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const ID = /^[1-9]\d{0,14}$/;

type Line = { id: number; room: string; patron: string | null; handle: string | null; text: string; hidden_at: string | null; created_at: string };

export async function adminMessages(request: Request, db: D1Database): Promise<Response> {
  if (request.method === 'GET') {
    const room = new URL(request.url).searchParams.get('room');
    const { results } = await db
      .prepare(
        `SELECT m.id, m.room, p.gallery_id AS patron, p.handle, m.text, m.hidden_at, m.created_at
         FROM messages m LEFT JOIN patrons p ON p.id = m.patron_id
         WHERE ?1 IS NULL OR m.room = ?1 ORDER BY m.id DESC LIMIT 50`,
      )
      .bind(room)
      .all<Line>();
    return Response.json(
      {
        messages: results.map(({ id, room, patron, hidden_at, created_at }) => ({ id: String(id), room, patron, hidden_at, created_at })),
        untrusted_patron_data: { messages: Object.fromEntries(results.map((r) => [String(r.id), { handle: r.handle, text: r.text }])) },
      },
      { headers },
    );
  }
  if (request.method !== 'POST') return refuse(405, 'invalid', 'GET or POST.');
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; id?: unknown };
  const id = typeof body.id === 'number' ? String(body.id) : body.id;
  if ((body.action !== 'hide' && body.action !== 'show') || typeof id !== 'string' || !ID.test(id)) {
    return refuse(400, 'invalid', "action is 'hide' or 'show', and id a message id.");
  }
  const hide = body.action === 'hide';
  try {
    await db.batch([
      guard(db, 'messages WHERE id = ?', Number(id)),
      db.prepare(`UPDATE messages SET hidden_at = ${hide ? NOW : 'NULL'} WHERE id = ? AND hidden_at IS ${hide ? '' : 'NOT '}NULL`).bind(Number(id)),
    ]);
  } catch (error) {
    if (isGuardFailure(error)) return refuse(404, 'not_found', 'No such message.');
    throw error;
  }
  const row = await db.prepare('SELECT hidden_at FROM messages WHERE id = ?').bind(Number(id)).first<{ hidden_at: string | null }>();
  return Response.json({ ok: true, id, hidden_at: row!.hidden_at }, { headers });
}
