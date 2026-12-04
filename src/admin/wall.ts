import { poolAddress } from '../wall/bech32';

// The landlord's Wall desk, behind the Access check in src/admin.ts. JSON in and out:
//   GET  /admin/wall[?state=review]   pool counts and entries (patron text inside untrusted_patron_data)
//   POST /admin/wall/addresses        {first_index, addresses: [..]}: public receive addresses exported from the
//                                     watch-only tip-jar wallet, index first_index onward. No key or xpub ever
//                                     comes here; index 0 is the wallet's test address and stays out.

const noStore = { 'Cache-Control': 'no-store' };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: noStore });
const MAX_LOAD = 500;
// D1 binds at most 100 parameters per statement: two per address.
const ROWS_PER_INSERT = 50;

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
  const addresses: string[] = [];
  for (const [i, a] of raw.entries()) {
    const address = typeof a === 'string' ? poolAddress(a.trim()) : null;
    if (!address) return json({ error: 'bad_address', position: i, message: 'Not a mainnet bc1 address this pool accepts.' }, 400);
    if (addresses.includes(address)) return json({ error: 'bad_address', position: i, message: 'Listed twice.' }, 400);
    addresses.push(address);
  }
  const start = first as number;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < addresses.length; i += ROWS_PER_INSERT) {
    const chunk = addresses.slice(i, i + ROWS_PER_INSERT);
    const values = chunk.map(() => "(?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").join(', ');
    statements.push(
      db
        .prepare(`INSERT INTO wall_addresses (address, wallet_index, loaded_at) VALUES ${values}`)
        .bind(...chunk.flatMap((a, j) => [a, start + i + j])),
    );
  }
  const last = start + addresses.length - 1;
  try {
    await db.batch(statements);
  } catch (error) {
    if (!String(error).includes('UNIQUE')) throw error;
    // A retry after a lost response finds every pair already there; anything else is a different load.
    const stored = new Map(
      (
        await db
          .prepare('SELECT wallet_index, address FROM wall_addresses WHERE wallet_index BETWEEN ? AND ?')
          .bind(start, last)
          .all<{ wallet_index: number; address: string }>()
      ).results.map((r) => [r.wallet_index, r.address]),
    );
    const differs = addresses.findIndex((a, j) => stored.get(start + j) !== a);
    if (differs === -1) return json({ error: 'already_loaded', first_index: start, last_index: last }, 409);
    return json({ error: 'conflict', index: start + differs, message: 'That index or address is already loaded differently.' }, 409);
  }
  return json({ loaded: addresses.length, first_index: start, last_index: last, first_address: addresses[0], last_address: addresses.at(-1) });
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
