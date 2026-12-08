import { guard, isGuardFailure } from '../auth';
import { poolAddress } from '../wall/bech32';
import { applyPayment, type Claimed, LANDLORD, type Landlord, next, schedule } from '../wall/poll';

// The landlord's Wall desk, behind the Access check in src/admin.ts. JSON in and out:
//   GET  /admin/wall[?state=review]   pool counts and entries (patron text inside untrusted_patron_data)
//   POST /admin/wall/addresses        {first_index, addresses: [..]}: public receive addresses exported from the
//                                     watch-only tip-jar wallet, index first_index onward. No key or xpub ever
//                                     comes here; index 0 is the wallet's test address and stays out.
//   POST /admin/wall                  {action, ...}: hide, restore or mark_paid one entry (states §4.7). Answers
//                                     carry server facts only, never the entry's text.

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
  if (url.pathname === '/admin/wall' && request.method === 'POST') {
    return move(db, ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>);
  }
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

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const REASONS = ['screen_miss', 'private_info', 'abuse', 'spam', 'other'];
// No Wall payment can be mined before this (about early 2026): a height with digits dropped would read as six deep at once.
const MIN_HEIGHT = 925_000;
const FACTS = `id, payment, pay_rev, qualifying_sats, confirmed_sats, mempool_sats, published_at, publish_seq, reversed_at, expires_at,
  next_check_at, moderation, mod_version, mod_reason, mod_at`;
const facts = (db: D1Database, id: number) => db.prepare(`SELECT ${FACTS} FROM wall_entries WHERE id = ?`).bind(id).first();
const refuse = (status: number, error: string, message: string, entry?: unknown) => json({ error, message, ...(entry ? { entry } : {}) }, status);
const int = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;

/** The landlord's moves on one entry: a time-free guard first, then the stamping write (M2 §2.2). */
async function move(db: D1Database, body: Record<string, unknown>): Promise<Response> {
  const id = body.entry_id;
  if (!int(id, 1)) return refuse(400, 'invalid', 'entry_id is a Wall entry id.');
  if (body.action === 'mark_paid') return markPaid(db, id, body);
  if (body.action !== 'hide' && body.action !== 'restore') return refuse(400, 'invalid', "action is 'hide', 'restore' or 'mark_paid'.");
  const hide = body.action === 'hide';
  const v = body.expected_version;
  if (!int(v, 0)) return refuse(400, 'invalid', "expected_version is the entry's mod_version.");
  if (hide && !REASONS.includes(body.reason as string)) return refuse(400, 'invalid', `reason is one of ${REASONS.join(', ')}.`);
  try {
    await db.batch([
      guard(db, `wall_entries WHERE id = ? AND mod_version = ? AND moderation IN (${hide ? "'visible', 'review'" : "'hidden', 'review'"})`, id, v),
      db
        .prepare(`UPDATE wall_entries SET moderation = ?, mod_version = mod_version + 1, mod_reason = ?, mod_at = ${NOW} WHERE id = ?`)
        .bind(hide ? 'hidden' : 'visible', hide ? body.reason : null, id),
    ]);
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    const row = await facts(db, id);
    if (!row) return refuse(404, 'not_found', 'No such entry.');
    if (row.mod_version !== v) return refuse(409, 'stale_version', `The entry is at mod_version ${row.mod_version} now.`, row);
    return refuse(409, 'wrong_state', `That entry is ${row.moderation}: nothing to ${hide ? 'hide' : 'restore'}.`, row);
  }
  return json({ ok: true, entry: await facts(db, id) });
}

/**
 * mark_paid (S9): the landlord attests one confirmed outpoint paying the entry's address. That qualifies it for
 * publication, not finality: 'final' still needs depth 6 from the lower of the two explorers' tips. It bumps poll_gen and
 * pay_rev, so a poll in flight completes as nothing, and leaves the entry scheduled for the poller.
 */
async function markPaid(db: D1Database, id: number, body: Record<string, unknown>): Promise<Response> {
  const txid = typeof body.txid === 'string' ? body.txid.toLowerCase() : '';
  const { vout, value_sats: value, block_height: height } = body;
  if (!/^[0-9a-f]{64}$/.test(txid)) return refuse(400, 'invalid', 'txid is 64 hex characters.');
  if (!int(vout, 0) || !int(value, 1) || !int(height, MIN_HEIGHT)) {
    return refuse(400, 'invalid', `vout is a whole number from 0, value_sats from 1, block_height from ${MIN_HEIGHT}.`);
  }
  type Row = Omit<Claimed, 'poll_gen'> & { qualifying_sats: number; confirmed_sats: number; mempool_sats: number };
  const c = await db
    .prepare(
      `SELECT id, pay_rev, payment, expires_at, reversed_at, created_at, address, qualifying_sats, confirmed_sats, mempool_sats,
         ${NOW} AS now, ${LANDLORD} AS landlord
       FROM wall_entries WHERE id = ?1`,
    )
    .bind(id)
    .first<Row>();
  if (!c) return refuse(404, 'not_found', 'No such entry.');
  if (c.payment === 'final') return refuse(409, 'wrong_state', 'That entry is final already.', await facts(db, id));
  const T = c.now;
  const others = (JSON.parse(c.landlord) as Landlord[]).filter((l) => l.txid !== txid || l.vout !== vout);
  const attested = others.reduce((n, l) => n + l.value, value);
  // No fresh explorer view here, so only the paid row can be decided: from the landlord's outpoints alone.
  const d = next(c, { qualifying: attested, deep: null, withdrawn: false, confirmed: c.confirmed_sats, mempool: c.mempool_sats, complete: false }, T);
  // Not paid on the landlord's outpoints alone: poll now, so corroborated sats can make up the rest.
  const due = d.payment === 'paid' ? (schedule(d.payment, T, c.created_at, d.expires_at) ?? T) : T;
  try {
    await db.batch([
      guard(db, "wall_entries WHERE id = ? AND payment <> 'final' AND pay_rev = ?", id, c.pay_rev),
      db.prepare('UPDATE wall_entries SET poll_gen = poll_gen + 1, pay_rev = pay_rev + 1, poll_lease_until = NULL WHERE id = ?').bind(id),
      db
        .prepare(
          `INSERT INTO wall_outputs (txid, vout, address, value_sats, status, block_height, block_hash, source, first_seen_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'confirmed', ?5, NULL, 'landlord', ?6, ?6)
           ON CONFLICT (txid, vout) DO UPDATE SET source = 'landlord', status = 'confirmed', block_height = excluded.block_height, updated_at = ?6,
             -- A landlord's own earlier attestation may be corrected; an explorer's value stands (the guard below).
             value_sats = CASE WHEN source = 'landlord' THEN excluded.value_sats ELSE value_sats END`,
        )
        .bind(txid, vout, c.address, value, height, T),
      // Known for another address or value: the attestation is wrong, and nothing is written.
      guard(db, 'wall_outputs WHERE txid = ? AND vout = ? AND address = ? AND value_sats = ?', txid, vout, c.address, value),
      applyPayment(db, id, { ...d, next_check_at: due }, { qualifying: null, confirmed: null, mempool: null }, T),
      // In SQL, so a poll that raised the figure since the read above is not undone.
      db.prepare('UPDATE wall_entries SET qualifying_sats = MAX(qualifying_sats, ?) WHERE id = ?').bind(attested, id),
    ]);
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    const row = await facts(db, id);
    if (!row) return refuse(404, 'not_found', 'No such entry.');
    if (row.pay_rev !== c.pay_rev) return refuse(409, 'try_again', 'A poll changed the entry meanwhile. Nothing was written; send it again.', row);
    return refuse(409, 'mismatch', 'That outpoint is already known for another address or value. Nothing was written.', row);
  }
  return json({ ok: true, entry: await facts(db, id) });
}
