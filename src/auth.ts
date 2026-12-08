export type Patron = {
  id: string;
  handle: string;
  credential_version: number;
  status: 'active' | 'suspended';
  token_balance: number;
  room: string | null;
  spot: string | null;
  last_active_at: string | null;
  recap_until: number | null;
  recap_from: string | null;
  /** The last UTC pub day credited as a visit (D1's day), or null before the first. */
  visit_day: string | null;
  /** 1 when the patron solved a riddle: the Cellar is open to it, for good. */
  cellar: number;
};

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// `sp_` pub key and `spr_` recovery code: 32 random bytes; `inv_` invite: 16. Base64url, no padding.
export function newSecret(prefix: 'sp_' | 'spr_' | 'inv_'): string {
  const bytes = crypto.getRandomValues(new Uint8Array(prefix === 'inv_' ? 16 : 32));
  return prefix + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// A raw pub key from `Authorization: Bearer sp_...` (scheme in any case). Anything else is not a pub key.
export function bearerKey(request: Request): string | null {
  return /^Bearer\s+(sp_\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? null;
}

export const TINY = {
  suspended: 'Tiny folds his arms. "Landlord says no." You are suspended.',
  slowDown: 'Tiny holds up a hand the size of a keg. "Slow down." Try again in a minute.',
  cellar: 'Tiny steps in front of the cellar stairs. "Not you. Not yet." The Cellar is locked.',
  seatTaken: 'Tiny points at the seat. "Taken." Pick another one from look.',
  refused: 'Tiny shakes his head. "Not in here." That text looks like a credential, a key, an invite or a contact detail, so it was not posted (field: text).',
  stale: 'Tiny squints at you. "Your key changed." Reconnect with your current pub key.',
  barred: (until: string) =>
    `Tiny plants himself in the doorway. "You're barred till ${until}." You can talk out here; whoami shows the barring's id and revision, which a bribe needs.`,
};

// Cellar access is permanent, so this pre-read can never let a patron in that the database would refuse.
const PATRON_COLUMNS = `id, handle, credential_version, status, token_balance, room, spot, last_active_at, recap_until, recap_from,
  visit_day, EXISTS (SELECT 1 FROM cellar_access WHERE patron_id = patrons.id) AS cellar`;

/**
 * The one gate in front of every authenticated request (reads too): the patron exists, the credential is
 * current, and the patron is active. A raw key is current by construction (rotation changes its digest);
 * `version` is for credentials that carry one (the OAuth bridge's grants).
 */
export async function gate(
  db: D1Database,
  credential: { key: string } | { patronId: string; version: number },
): Promise<{ patron: Patron } | { status: 401 | 403; error: string }> {
  const patron =
    'key' in credential
      ? await db
          .prepare(`SELECT ${PATRON_COLUMNS} FROM patrons WHERE key_digest = ?`)
          .bind(await sha256Hex(credential.key))
          .first<Patron>()
      : await db
          .prepare(`SELECT ${PATRON_COLUMNS} FROM patrons WHERE id = ? AND credential_version = ?`)
          .bind(credential.patronId, credential.version)
          .first<Patron>();
  if (!patron) return { status: 401, error: 'That pub key is not valid here. Join at /join, or recover at /recover.' };
  if (patron.status !== 'active') return { status: 403, error: TINY.suspended };
  return { patron };
}

// RFC 6750: name the error only when a credential was presented. On /mcp, point at the resource metadata
// (RFC 9728) so an OAuth client knows where to re-authorize.
export function unauthorized(error: string, presented: boolean, resourceMetadata?: string): Response {
  const params = [presented && 'error="invalid_token"', resourceMetadata && `resource_metadata="${resourceMetadata}"`];
  const challenge = ['Bearer', params.filter(Boolean).join(', ')].filter(Boolean).join(' ');
  return Response.json({ error }, { status: 401, headers: { 'WWW-Authenticate': challenge, 'Cache-Control': 'no-store' } });
}

// Suspension is a plain 403 with no challenge, so clients don't loop into re-authentication.
export function forbidden(error: string): Response {
  return Response.json({ error }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
}

/** Counts one `kind` against today's global cap; false once the cap is reached (nothing is counted then). */
export async function underDailyCap(db: D1Database, kind: string, cap: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?1, 1)
       ON CONFLICT (day, kind) DO UPDATE SET n = n + 1 WHERE n < ?2 RETURNING n`,
    )
    .bind(kind, cap)
    .first();
  return row !== null;
}

/** Counts one against each of today's caps, all or none (one batch with guards): false, with nothing counted, if any is full. */
export async function underDailyCaps(db: D1Database, caps: [kind: string, cap: number][]): Promise<boolean> {
  try {
    await db.batch(
      caps.flatMap(([kind, cap]) => [
        db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, 1) ON CONFLICT (day, kind) DO UPDATE SET n = n + 1").bind(kind),
        guard(db, "daily_caps WHERE day = date('now') AND kind = ? AND n <= ?", kind, cap),
      ]),
    );
    return true;
  } catch (error) {
    if (isGuardFailure(error)) return false;
    throw error;
  }
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HEXTET = /^[0-9a-f]{1,4}$/i;

/**
 * The network a client address counts as: IPv4 whole (IPv4-mapped IPv6 folded back to it), IPv6 by its /56 (one
 * subscriber's usual allocation), anything unparseable exactly as given.
 */
export function ipPrefix(ip: string): string {
  if (IPV4.test(ip)) return ip;
  const halves = ip.split('::');
  if (!ip.includes(':') || halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  // An embedded IPv4 tail stands for the last two hextets.
  const last = tail.length ? tail : head;
  const end = last.at(-1);
  if (end?.includes('.')) {
    if (!IPV4.test(end)) return ip;
    const [a, b, c, d] = end.split('.').map(Number);
    last.splice(-1, 1, ((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
  }
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return ip;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  if (!groups.every((g) => HEXTET.test(g))) return ip;
  const n = groups.map((g) => parseInt(g, 16));
  if (n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff) return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join('.');
  return `${n.slice(0, 3).map((g) => g.toString(16)).join(':')}:${(n[3] & 0xff00).toString(16)}::/56`;
}

/**
 * 16 hex of HMAC-SHA256(secret, 'daily-cap-place:' ‖ ipPrefix(ip)): a daily_caps key for a client's network that
 * cannot be reversed to the address without the secret (pass env.QUIZ_KEY). Throws on an empty secret.
 */
export async function placeKey(secret: string, ip: string): Promise<string> {
  if (!secret) throw new Error('placeKey needs a secret');
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(`daily-cap-place:${ipPrefix(ip)}`)));
  return [...mac.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** An aborting guard (see migration 0002): the whole batch rolls back unless the condition holds. */
export function guard(db: D1Database, fromWhere: string, ...binds: unknown[]): D1PreparedStatement {
  return db.prepare(`INSERT INTO guard (ok) VALUES ((SELECT 1 FROM ${fromWhere}))`).bind(...binds);
}

/** Lead every patron write batch with this: it aborts if the patron was suspended or rotated since the gate. */
export function writeGuard(db: D1Database, patron: Patron): D1PreparedStatement {
  return guard(
    db,
    "patrons WHERE id = ? AND status = 'active' AND credential_version = ?",
    patron.id,
    patron.credential_version,
  );
}

export const isGuardFailure = (error: unknown) => String(error).includes('guard_failed');
