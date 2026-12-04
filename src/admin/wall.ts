import { guard, isGuardFailure } from '../auth';
import { poolAddress } from '../wall/bech32';

// The landlord's Wall desk, behind the Access check in src/admin.ts. JSON in and out:
//   GET  /admin/wall[?state=review]   pool counts and entries (patron text inside untrusted_patron_data)
//   POST /admin/wall/addresses        {first_index, addresses: [..]}: public receive addresses exported from the
//                                     watch-only tip-jar wallet, index first_index onward. No key or xpub ever
//                                     comes here; index 0 is the wallet's test address and stays out.

const noStore = { 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: noStore });
const MAX_LOAD = 500;
// The last non-hardened BIP32 child index: a wallet can derive nothing past it.
const MAX_INDEX = 2 ** 31 - 1;
// D1 binds at most 100 parameters per statement: two per address, plus the guard's count.
const ROWS_PER_INSERT = 49;

export async function wallAdmin(request: Request, db: D1Database): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/admin/wall' && request.method === 'GET') return list(db, url.searchParams.get('state'));
  if (url.pathname === '/admin/wall/addresses' && request.method === 'POST') {
    return load(db, ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>);
  }
  return json({ error: 'Not found.' }, 404);
}

async function load(db: D1Database, body: Record<string, unknown>): Promise<Response> {
  const first = body.first_index;
  const raw = body.addresses;
  if (!Number.isSafeInteger(first) || (first as number) < 1) {
    return json({ error: 'first_index is the wallet index of the first address, 1 or more (0 is the test address).' }, 400);
  }
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_LOAD) {
    return json({ error: `addresses is a list of 1 to ${MAX_LOAD} receive addresses.` }, 400);
  }
  if ((first as number) + raw.length - 1 > MAX_INDEX) return json({ error: `Wallet indexes stop at ${MAX_INDEX}.` }, 400);
  const addresses: string[] = [];
  for (const [i, a] of raw.entries()) {
    const address = typeof a === 'string' ? poolAddress(a.trim()) : null;
    if (!address) return json({ error: 'bad_address', position: i, message: 'Not a mainnet bc1 address this pool accepts.' }, 400);
    if (addresses.includes(address)) return json({ error: 'bad_address', position: i, message: 'Listed twice.' }, 400);
    addresses.push(address);
  }
  const start = first as number;
  // Idempotent and atomic: a pair already stored exactly is skipped, so a retry (whole or overlapping) completes the
  // range; then every requested pair must be stored exactly, or the whole load rolls back as a conflict.
  const inserts: D1PreparedStatement[] = [];
  const checks: D1PreparedStatement[] = [];
  for (let i = 0; i < addresses.length; i += ROWS_PER_INSERT) {
    const chunk = addresses.slice(i, i + ROWS_PER_INSERT);
    const binds = chunk.flatMap((a, j) => [a, start + i + j]);
    const values = chunk.map(() => "(?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").join(', ');
    inserts.push(db.prepare(`INSERT INTO wall_addresses (address, wallet_index, loaded_at) VALUES ${values} ON CONFLICT DO NOTHING`).bind(...binds));
    const pairs = chunk.map(() => '(?, ?)').join(', ');
    checks.push(guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM wall_addresses WHERE (address, wallet_index) IN (VALUES ${pairs})) = ?`, ...binds, chunk.length));
  }
  let results: D1Result[];
  try {
    results = await db.batch([...inserts, ...checks]);
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    return json(await clash(db, addresses, start), 409);
  }
  const added = results.slice(0, inserts.length).reduce((n, r) => n + r.meta.changes, 0);
  const last = start + addresses.length - 1;
  return json({ loaded: addresses.length, new: added, first_index: start, last_index: last, first_address: addresses[0], last_address: addresses.at(-1) });
}

async function list(db: D1Database, state: string | null): Promise<Response> {
  if (state !== null && !['visible', 'hidden', 'review'].includes(state)) {
    return json({ error: "state is 'visible', 'hidden' or 'review'." }, 400);
  }
  const [pool, entries] = await db.batch([
    db.prepare(
      `SELECT COUNT(*) FILTER (WHERE entry_id IS NULL) AS free, COUNT(entry_id) AS assigned, MAX(wallet_index) AS highest_index,
         MIN(wallet_index) FILTER (WHERE entry_id IS NULL) AS next_index
       FROM wall_addresses`,
    ),
    db
      .prepare(
        `SELECT id, pay_id, author_patron_id, address, created_at, expires_at, payment, qualifying_sats, confirmed_sats,
           mempool_sats, published_at, moderation, mod_version, mod_reason, mod_at, name, message
         FROM wall_entries WHERE ?1 IS NULL OR moderation = ?1 ORDER BY id DESC LIMIT 100`,
      )
      .bind(state),
  ]);
  const rows = entries.results as (Record<string, unknown> & { id: number; name: string; message: string })[];
  const text: Record<string, { name: string; message: string }> = {};
  const out = rows.map(({ name, message, ...facts }) => {
    text[facts.id] = { name, message };
    return facts;
  });
  return json({ pool: pool.results[0], entries: out, untrusted_patron_data: { entries: text } });
}


/** The first requested pair that clashes with a stored one: its index holds another address, or its address another index. */
async function clash(db: D1Database, addresses: string[], start: number) {
  const byIndex = new Map<number, string>();
  const byAddress = new Map<string, number>();
  const range = await db
    .prepare('SELECT wallet_index, address FROM wall_addresses WHERE wallet_index BETWEEN ? AND ?')
    .bind(start, start + addresses.length - 1)
    .all<{ wallet_index: number; address: string }>();
  for (const r of range.results) byIndex.set(r.wallet_index, r.address);
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const found = await db
      .prepare(`SELECT wallet_index, address FROM wall_addresses WHERE address IN (${chunk.map(() => '?').join(', ')})`)
      .bind(...chunk)
      .all<{ wallet_index: number; address: string }>();
    for (const r of found.results) byAddress.set(r.address, r.wallet_index);
  }
  for (const [j, address] of addresses.entries()) {
    const index = start + j;
    const atIndex = byIndex.get(index);
    const indexOf = byAddress.get(address);
    if (atIndex !== undefined && atIndex !== address) return conflict(index, address, { index, address: atIndex });
    if (indexOf !== undefined && indexOf !== index) return conflict(index, address, { index: indexOf, address });
  }
  // A concurrent load changed the rows between the batch and this read: nothing was written; send it again.
  return { error: 'conflict', message: 'The pool changed during this load. Nothing was written; send it again.' };
}

const conflict = (index: number, address: string, stored: { index: number; address: string }) => ({
  error: 'conflict',
  index,
  address,
  stored,
  message: 'That index or address is already loaded differently. Nothing was written.',
});
