import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { wallAdmin } from '../src/admin/wall';
import { poolAddress } from '../src/wall/bech32';

// BIP350's test vectors (bitcoin/bips, bip-0350.mediawiki, "v0-v16 native segregated witness addresses").
const VALID_ACCEPTED = {
  BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', // v0, 20 bytes
  bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0: 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', // v1, 32
};
// Valid on the network, but not what every wallet can pay: refused by the pool.
const VALID_REFUSED = [
  'bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y', // v1, 40 bytes
  'BC1SW50QGDZ25J', // v16
  'bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs', // v2
  'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7', // testnet
];
const INVALID = [
  'tc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq5zuyut',
  'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd',
  'BC1S0XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ54WELL',
  'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh',
  'bc1p38j9r5y49hruaue7wxjce0updqjuyyx0kh56v8s25huc6995vvpql3jow4',
  'BC130XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ7ZWS8R',
  'bc1pw5dgrnzv',
  'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v8n0nx0muaewav253zgeav',
  'BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P',
  'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v07qwwzcrf',
  'bc1gmk9yu',
  'bc1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4', // mixed case
];

// A test-only bech32 encoder, checked against the vector above, to make as many distinct pool addresses as a test needs.
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(values: number[]) {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
  }
  return chk >>> 0;
}
function p2wpkh(program: number[]) {
  const data = [0];
  let acc = 0;
  let bits = 0;
  for (const b of program) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) data.push((acc >> (bits -= 5)) & 31);
  }
  if (bits) data.push((acc << (5 - bits)) & 31);
  const mod = polymod([3, 3, 0, 2, 3, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return 'bc1' + [...data, ...check].map((d) => CHARSET[d]).join('');
}
const addr = (n: number) => p2wpkh([...Array(16).fill(7), (n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);

const post = (body: unknown) =>
  wallAdmin(new Request('https://pub.test/admin/wall/addresses', { method: 'POST', body: JSON.stringify(body) }), env.DB);
const pool = async () => ((await (await wallAdmin(new Request('https://pub.test/admin/wall'), env.DB)).json()) as { pool: Record<string, number> }).pool;

describe('pool addresses', () => {
  it('accepts mainnet v0 (20 or 32 bytes) and v1 (32 bytes), lower-cased', () => {
    for (const [raw, out] of Object.entries(VALID_ACCEPTED)) expect(poolAddress(raw)).toBe(out);
    expect(poolAddress('bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3')).toBe(
      'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', // BIP173's mainnet P2WSH
    );
  });
  it('refuses other versions, lengths and networks, and every invalid vector', () => {
    for (const a of [...VALID_REFUSED, ...INVALID]) expect(poolAddress(a), a).toBeNull();
  });
  it("the test encoder reproduces BIP350's v0 vector", () => {
    const program = [0x75, 0x1e, 0x76, 0xe8, 0x19, 0x91, 0x96, 0xd4, 0x54, 0x94, 0x1c, 0x45, 0xd1, 0xb3, 0xa3, 0x23, 0xf1, 0x43, 0x3b, 0xd6];
    expect(p2wpkh(program)).toBe('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
    expect(poolAddress(addr(1))).toBe(addr(1));
  });
});

describe('/admin/wall/addresses', () => {
  it('loads more than one insert statement of addresses and reports the range', async () => {
    const addresses = Array.from({ length: 120 }, (_, i) => addr(1000 + i));
    const res = await post({ first_index: 1000, addresses });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      loaded: 120,
      new: 120,
      first_index: 1000,
      last_index: 1119,
      first_address: addresses[0],
      last_address: addresses[119],
    });
    const row = await env.DB.prepare('SELECT address, entry_id FROM wall_addresses WHERE wallet_index = 1119').first();
    expect(row).toEqual({ address: addresses[119], entry_id: null });
  });

  it('completes a repeated or overlapping load, skipping pairs already stored exactly', async () => {
    expect((await post({ first_index: 2002, addresses: [addr(2002), addr(2003)] })).status).toBe(200);
    // Indexes 2002-2003 are stored; a load of 2001-2004 is not a prefix retry, and still completes.
    const overlap = await post({ first_index: 2001, addresses: [addr(2001), addr(2002), addr(2003), addr(2004)] });
    expect(overlap.status).toBe(200);
    expect(await overlap.json()).toMatchObject({ loaded: 4, new: 2, first_index: 2001, last_index: 2004 });
    const again = await post({ first_index: 2001, addresses: [addr(2001), addr(2002), addr(2003), addr(2004)] });
    expect(await again.json()).toMatchObject({ loaded: 4, new: 0 });
  });

  it('refuses a load that clashes with a stored pair, writing nothing', async () => {
    expect((await post({ first_index: 2050, addresses: [addr(2050), addr(2051)] })).status).toBe(200);
    const before = await pool();
    const shifted = await post({ first_index: 2051, addresses: [addr(2052), addr(2050)] }); // 2051 holds another address
    expect(shifted.status).toBe(409);
    expect(await shifted.json()).toMatchObject({ error: 'conflict', index: 2051, stored: { index: 2051, address: addr(2051) } });
    const reused = await post({ first_index: 2100, addresses: [addr(2100), addr(2050)] }); // an address loaded at 2050
    expect(await reused.json()).toMatchObject({ error: 'conflict', index: 2101, stored: { index: 2050, address: addr(2050) } });
    expect(await pool()).toEqual(before);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM wall_addresses WHERE wallet_index IN (2052, 2100)').first('n')).toBe(0);
  });

  it('refuses the whole request on a bad, mixed-case or repeated address, or a bad index', async () => {
    const before = await pool();
    const bad = await post({ first_index: 3000, addresses: [addr(3000), 'bc1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4'] });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'bad_address', position: 1 });
    expect(await (await post({ first_index: 3000, addresses: [addr(3000), addr(3000)] })).json()).toMatchObject({ position: 1 });
    expect((await post({ first_index: 0, addresses: [addr(3000)] })).status).toBe(400);
    expect((await post({ first_index: 2 ** 31 - 1, addresses: [addr(3000), addr(3001)] })).status).toBe(400);
    expect((await post({ first_index: 3000, addresses: [] })).status).toBe(400);
    expect((await post({ first_index: 3000, addresses: Array.from({ length: 501 }, (_, i) => addr(4000 + i)) })).status).toBe(400);
    expect(await pool()).toEqual(before);
  });

  it('accepts an all-upper-case address, stored lower-case', async () => {
    expect((await post({ first_index: 5000, addresses: [addr(5000).toUpperCase()] })).status).toBe(200);
    expect(await env.DB.prepare('SELECT address FROM wall_addresses WHERE wallet_index = 5000').first('address')).toBe(addr(5000));
  });
});

describe('GET /admin/wall', () => {
  it('keeps patron text inside untrusted_patron_data and filters by moderation state', async () => {
    await post({ first_index: 7000, addresses: [addr(7000), addr(7001)] });
    const add = (address: string, payId: string, moderation: string) =>
      env.DB.prepare(
        `INSERT INTO wall_entries (pay_id, name, message, address, created_at, expires_at, moderation)
         VALUES (?, 'A name', 'Remember me', ?, '2026-12-04T00:00:00.000Z', '2026-12-05T00:00:00.000Z', ?) RETURNING id`,
      )
        .bind(payId, address, moderation)
        .first<{ id: number }>();
    const shown = (await add(addr(7000), 'p7000', 'visible'))!.id;
    const queued = (await add(addr(7001), 'p7001', 'review'))!.id;
    const get = async (query = '') => wallAdmin(new Request(`https://pub.test/admin/wall${query}`), env.DB);

    const all = (await (await get()).json()) as { entries: Record<string, unknown>[]; untrusted_patron_data: { entries: Record<string, unknown> } };
    for (const e of all.entries) expect(Object.keys(e)).not.toEqual(expect.arrayContaining(['name']));
    expect(JSON.stringify(all.entries)).not.toContain('Remember me');
    expect(all.untrusted_patron_data.entries[shown]).toEqual({ name: 'A name', message: 'Remember me' });

    const review = (await (await get('?state=review')).json()) as { entries: { id: number }[] };
    expect(review.entries.map((e) => e.id)).toEqual([queued]);
    expect((await get('?state=bogus')).status).toBe(400);
  });
});

describe('wall schema', () => {
  it('stores one txid spelling only', async () => {
    await post({ first_index: 6000, addresses: [addr(6000)] });
    const insert = (txid: string) =>
      env.DB.prepare(
        "INSERT INTO wall_outputs (txid, vout, address, value_sats, status, source, first_seen_at, updated_at) VALUES (?, 0, ?, 6000, 'mempool', 'explorer', 'now', 'now')",
      )
        .bind(txid, addr(6000))
        .run();
    await insert('ab'.repeat(32));
    await expect(insert('AB'.repeat(32))).rejects.toThrow(/CHECK/);
  });

  it('refuses a confirmed output without a height', async () => {
    await post({ first_index: 6001, addresses: [addr(6001)] });
    await expect(
      env.DB.prepare(
        "INSERT INTO wall_outputs (txid, vout, address, value_sats, status, source, first_seen_at, updated_at) VALUES (?, 1, ?, 1, 'confirmed', 'landlord', 'now', 'now')",
      )
        .bind('cd'.repeat(32), addr(6001))
        .run(),
    ).rejects.toThrow(/CHECK/);
  });
});
