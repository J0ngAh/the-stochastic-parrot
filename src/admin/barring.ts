import { guard, isGuardFailure } from '../auth';
import { applyCause } from '../economy/barring';

// The landlord's barring, behind /admin's Access check, the reversible tool beside suspension. JSON in and out:
//   GET  /admin/barring   the active barrings: id, revision, ends, and the patron's gallery id
//   POST /admin/barring   {action: 'bar', op, patron, hours, reason}: op is a UUID the console makes, so a retry
//                         replays; patron a gallery id; 1 to 168 hours; reason conduct, spam or other. Extends an
//                         active barring that ends sooner. The patron loses its seat and waits on the kerb.
//   POST /admin/barring   {action: 'lift', barring_id, revision}: ends it now. The patron stays on the kerb until
//                         it walks in.

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const STATUS: Record<string, number> = { invalid: 400, not_found: 404 };
const refuse = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  Response.json({ error: { code, message }, ...extra }, { status: STATUS[code] ?? 409, headers });

const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const NOW = `strftime(${ISO}, 'now')`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASONS = ['conduct', 'spam', 'other'];
const posInt = (v: unknown) => (typeof v === 'string' && /^[1-9]\d{0,14}$/.test(v) ? Number(v) : Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null);

const BARRING = `b.id AS barring_id, b.revision, b.started_at, b.barred_until, b.halved_at IS NOT NULL AS halved, b.barred_until > ${NOW} AS active`;
type Barring = { barring_id: number; revision: number; started_at: string; barred_until: string; halved: number; active: number };
const shown = (b: Barring) => ({ ...b, barring_id: String(b.barring_id), halved: !!b.halved, active: !!b.active });

export async function adminBarring(request: Request, db: D1Database): Promise<Response> {
  if (request.method === 'GET') {
    const rows = await db
      .prepare(`SELECT p.gallery_id AS patron, ${BARRING} FROM barrings b LEFT JOIN patrons p ON p.id = b.patron_id WHERE b.barred_until > ${NOW} ORDER BY b.id DESC LIMIT 100`)
      .all<Barring & { patron: string }>();
    return Response.json({ barrings: rows.results.map(shown) }, { headers });
  }
  if (request.method !== 'POST') return refuse('invalid', 'GET to list, POST {action, ...} to move.');
  const b = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (b.action === 'bar') return bar(db, b);
  if (b.action === 'lift') return lift(db, b);
  return refuse('invalid', "action is 'bar' or 'lift'.");
}

type Cause = { id: number; patron_id: string; patron: string | null; hours: number; reason: string | null; created_at: string };
/** The cause, and its barring as it is now (since extended, halved or lifted, perhaps). */
async function caused(db: D1Database, key: string, replayed: boolean): Promise<Response> {
  const row = (await db
    .prepare(
      `SELECT c.id, p.gallery_id AS patron, c.hours, c.reason, c.created_at, ${BARRING}
       FROM barring_causes c LEFT JOIN patrons p ON p.id = c.patron_id LEFT JOIN barrings b ON b.id = c.barring_id WHERE c.cause = ?`,
    )
    .bind(key)
    .first<Omit<Cause, 'patron_id'> & Barring>())!;
  const { id, patron, hours, reason, created_at, ...barring } = row;
  return Response.json({ ok: true, replayed, cause: { id: String(id), patron, hours, reason, created_at }, barring: shown(barring) }, { headers });
}

async function bar(db: D1Database, b: Record<string, unknown>): Promise<Response> {
  if (typeof b.op !== 'string' || !UUID.test(b.op)) return refuse('invalid', 'op must be a UUID (crypto.randomUUID()); reuse it to retry.');
  if (typeof b.patron !== 'string') return refuse('invalid', 'patron is a gallery id.');
  const hours = b.hours;
  if (!Number.isInteger(hours) || (hours as number) < 1 || (hours as number) > 168) return refuse('invalid', 'hours is a whole number, 1 to 168.');
  if (!REASONS.includes(b.reason as string)) return refuse('invalid', `reason is one of ${REASONS.join(', ')}.`);
  const who = await db.prepare('SELECT id FROM patrons WHERE gallery_id = ?').bind(b.patron).first<{ id: string }>();
  if (!who) return refuse('not_found', 'No such patron.');

  const key = `landlord:${b.op.toLowerCase()}`;
  const cause = { sql: '?', binds: [key] };
  try {
    await db.batch([
      // The keyed insert pins the move's one timestamp; a retry with the same op trips its UNIQUE.
      db
        .prepare(`INSERT INTO barring_causes (cause, patron_id, hours, reason, created_at) VALUES (?, ?, ?, ?, ${NOW})`)
        .bind(key, who.id, hours, b.reason),
      ...applyCause(db, {
        patron: who.id,
        at: { sql: '(SELECT created_at FROM barring_causes WHERE cause = ?)', binds: [key] },
        hours: hours as number,
        cause,
        when: { sql: '1', binds: [] },
      }),
      db
        .prepare("INSERT INTO inbox (recipient_id, kind, source_id, created_at) SELECT patron_id, 'barred', id, created_at FROM barring_causes WHERE cause = ?")
        .bind(key),
    ]);
  } catch (error) {
    if (!String(error).includes('barring_causes.cause')) throw error;
    const stored = await db.prepare('SELECT patron_id, hours, reason FROM barring_causes WHERE cause = ?').bind(key).first<Cause>();
    if (!stored || stored.patron_id !== who.id || stored.hours !== hours || stored.reason !== b.reason) {
      return refuse('conflict', 'That op was already used for a different barring. Make a new op.');
    }
    return caused(db, key, true);
  }
  return caused(db, key, false);
}

async function lift(db: D1Database, b: Record<string, unknown>): Promise<Response> {
  const id = posInt(b.barring_id);
  const revision = b.revision;
  if (id === null || !Number.isSafeInteger(revision) || (revision as number) < 1) return refuse('invalid', 'barring_id and revision are needed.');
  const current = () => db.prepare(`SELECT ${BARRING} FROM barrings b WHERE b.id = ?`).bind(id).first<Barring>();
  try {
    await db.batch([
      guard(db, `barrings WHERE id = ? AND revision = ? AND barred_until > ${NOW}`, id, revision),
      // max(): a lift in the barring's starting millisecond still ends at or after its start.
      db.prepare(`UPDATE barrings SET barred_until = max(started_at, ${NOW}), revision = revision + 1 WHERE id = ? AND revision = ?`).bind(id, revision),
    ]);
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    const row = await current();
    if (!row) return refuse('not_found', 'No such barring.');
    if (row.active) return refuse('stale_barring', `The barring is at revision ${row.revision} now; this is its current row.`, { barring: shown(row) });
    // An earlier lift and plain expiry look the same from here, so this does not claim either.
    return refuse('already_ended', 'That barring has already ended.', { barring: shown(row) });
  }
  return Response.json({ ok: true, barring: shown((await current())!) }, { headers });
}
