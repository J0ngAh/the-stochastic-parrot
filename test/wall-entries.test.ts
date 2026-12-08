import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { RULES } from '../src/wall/rules';
import { postJson, rpc, seedPatron, send } from './helpers';

// Wall slice 1 (states §4.1–4.3, §4.5, §4.6): drafting through act, read_wall, rewriting a hidden entry, the
// payment page and the recap count. Payment states are seeded in D1; the poller is the other slice's.

type Json = ReturnType<typeof JSON.parse>;
type Result = { isError?: boolean; structuredContent: Json };

const db = env.DB;
const code = (r: Result) => r.structuredContent.error?.code;
const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...binds).first<{ n: number }>())!.n;
const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

let index = 0;
/** Free pool addresses (any text will do here: the loader's checks are tested in wall.test.ts). */
async function pool(n: number) {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const address = `bc1qtest${hex(12)}`;
    await db.prepare("INSERT INTO wall_addresses (address, wallet_index, loaded_at) VALUES (?, ?, 'now')").bind(address, ++index).run();
    out.push(address);
  }
  return out;
}

type Seed = { author?: string | null; payment?: string; moderation?: string; seq?: number | null; created?: string; name?: string; message?: string };
/** An entry put straight into D1 with its own address, in whatever state a test needs. */
async function seedEntry(s: Seed = {}) {
  const [address] = await pool(1);
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `INSERT INTO wall_entries (pay_id, author_patron_id, request_id, name, message, address, created_at, expires_at, payment,
         moderation, publish_seq, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, pay_id`,
    )
    .bind(
      hex(16),
      s.author ?? null,
      s.author ? `seed-${hex(4)}` : null,
      s.name ?? 'Seeded',
      s.message ?? 'A seeded entry',
      address,
      s.created ?? now,
      new Date(Date.now() + 86_400_000).toISOString(),
      s.payment ?? 'awaiting',
      s.moderation ?? 'visible',
      s.seq ?? null,
      s.seq ? now : null,
    )
    .first<{ id: number; pay_id: string }>();
  await db.prepare('UPDATE wall_addresses SET entry_id = ? WHERE address = ?').bind(row!.id, address).run();
  return row!;
}
let seq = 0;
const publish = (s: Seed = {}) => seedEntry({ payment: 'paid', seq: ++seq, ...s });

let k = 0;
async function patron() {
  const id = `w${++k}-${crypto.randomUUID().slice(0, 8)}`;
  const key = await seedPatron(id, `Writer ${k}`);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    (await postJson('/api/call', { tool, arguments: args }, { authorization: `Bearer ${key}` })).body as Result;
  const mcp = async (tool: string, args: Record<string, unknown> = {}) =>
    (await rpc('/mcp', 'tools/call', { name: tool, arguments: args }, key)).body.result as Result;
  const act = (action_id: string, request_id: string, params: Record<string, unknown> = {}) => call('act', { action_id, request_id, params });
  return {
    id,
    call,
    mcp,
    act,
    draft: (request_id = `d-${hex(4)}`, params: Record<string, unknown> = {}) =>
      act('wall_draft', request_id, { name: 'Ada', message: 'Cheers, all.', accept_rules: true, ...params }),
    wall: async (params: Record<string, unknown> = {}) => (await act('read_wall', 'wall', params)).structuredContent,
    stand: (room = 'snug', spot = 'bench') =>
      db.prepare('UPDATE patrons SET room = ?, spot = ?, last_active_at = ? WHERE id = ?').bind(room, spot, new Date().toISOString(), id).run(),
  };
}

beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM wall_outputs'), db.prepare('DELETE FROM wall_entries'), db.prepare('DELETE FROM wall_addresses')]);
});

describe('act wall_draft', () => {
  it('issues the lowest free address with the rules, the pay link and the text framed', async () => {
    const [first] = await pool(2);
    const a = await patron();
    const r = (await a.mcp('act', { action_id: 'wall_draft', request_id: 'd1', params: { name: ' Ada ', message: 'Cheers, all.', accept_rules: true } })).structuredContent;
    expect(r.replayed).toBe(false);
    expect(r.result).toMatchObject({
      address: first,
      payment: 'awaiting',
      moderation: 'visible',
      mod_version: 0,
      min_sats: 10_000,
      remainder_sats: 10_000,
      bip21: `bitcoin:${first}?amount=0.00010000&label=The%20Stochastic%20Parrot`,
      qualifying_sats: 0,
      confirmed_unverified_sats: 0,
      mempool_sats: 0,
      rules: RULES,
    });
    expect(r.result.pay_id).toMatch(/^[0-9a-f]{32}$/);
    expect(r.result.pay_url).toBe(`https://pub.test/wall/pay/${r.result.pay_id}`);
    expect(r.untrusted_patron_data.entries[r.result.entry_id]).toEqual({ name: 'Ada', message: 'Cheers, all.' });
    expect(JSON.stringify(r.result)).not.toContain('Cheers');
    const row = await db.prepare('SELECT * FROM wall_entries WHERE id = ?').bind(Number(r.result.entry_id)).first<Json>();
    expect(row).toMatchObject({ author_patron_id: a.id, request_id: 'd1', name: 'Ada', address: first, payment: 'awaiting' });
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(86_400_000);
    expect(Date.parse(row.next_check_at) - Date.parse(row.created_at)).toBe(600_000);
    expect(await db.prepare('SELECT entry_id FROM wall_addresses WHERE address = ?').bind(first).first('entry_id')).toBe(row.id);
    // Terms hold a digest of the text, never the text.
    const terms = await db.prepare('SELECT terms FROM receipts WHERE patron_id = ? AND request_id = ?').bind(a.id, 'd1').first<string>('terms');
    expect(terms).not.toContain('Ada');
    expect(JSON.parse(terms!).text).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses screened text naming the field, and stores nothing', async () => {
    await pool(1);
    const a = await patron();
    const byName = await a.draft('s1', { name: 'mail me@example.com' });
    expect(code(byName)).toBe('text_refused');
    expect(byName.structuredContent.error.message).toContain('field: name');
    expect(JSON.stringify(byName)).not.toContain('example.com');
    const byMessage = await a.draft('s2', { message: `my key sp_${'a'.repeat(20)}` });
    expect(byMessage.structuredContent.error.message).toContain('field: message');
    expect(await count('wall_entries')).toBe(0);
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(0);
  });

  it('bounds name and message in characters, not UTF-16 units, after trimming', async () => {
    await pool(1);
    const a = await patron();
    expect(code(await a.draft('b1', { name: 'n'.repeat(33) }))).toBe('invalid_call');
    expect(code(await a.draft('b2', { message: 'm'.repeat(281) }))).toBe('invalid_call');
    expect(code(await a.draft('b3', { name: '   ' }))).toBe('invalid_call');
    const wide = await a.draft('b4', { name: '🍺'.repeat(32), message: '🦜'.repeat(280) });
    expect(wide.isError).toBeUndefined();
    expect(await count('wall_entries')).toBe(1);
  });

  it('needs accept_rules: true', async () => {
    await pool(1);
    const a = await patron();
    expect(code(await a.draft('r1', { accept_rules: undefined }))).toBe('invalid_call');
    expect(code(await a.draft('r2', { accept_rules: false }))).toBe('invalid_call');
    expect(await count('wall_entries')).toBe(0);
  });

  it('is refused outside the Bar', async () => {
    await pool(1);
    const a = await patron();
    await a.stand();
    expect(code(await a.draft())).toBe('wrong_room');
    expect(await count('wall_entries')).toBe(0);
  });

  it('caps a patron at 2 drafts a pub day', async () => {
    await pool(3);
    const a = await patron();
    expect((await a.draft('c1')).isError).toBeUndefined();
    expect((await a.draft('c2')).isError).toBeUndefined();
    const third = await a.draft('c3');
    expect(code(third)).toBe('daily_cap');
    expect(third.structuredContent.error.message).toContain('each');
    expect(await count('wall_entries')).toBe(2);
    expect(await count('wall_addresses WHERE entry_id IS NULL')).toBe(1);
  });

  it('caps the Wall at 50 drafts a pub day in all', async () => {
    for (let i = 0; i < 50; i++) await seedEntry();
    await pool(1);
    const a = await patron();
    const r = await a.draft();
    expect(code(r)).toBe('daily_cap');
    expect(r.structuredContent.error.message).toContain('in all');
    expect(await count('wall_addresses WHERE entry_id IS NULL')).toBe(1);
    // Yesterday's drafts do not count.
    await db.prepare("UPDATE wall_entries SET created_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await a.draft()).isError).toBeUndefined();
  });

  it('answers wall_full on an empty pool, keeping no receipt, and the request_id works once it is refilled', async () => {
    const a = await patron();
    expect(code(await a.draft('e1'))).toBe('wall_full');
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(0);
    expect(await count('wall_entries')).toBe(0);
    const [address] = await pool(1);
    const r = await a.draft('e1');
    expect(r.structuredContent.result.address).toBe(address);
  });

  it('gives one free address to one of two drafts racing for it', async () => {
    const [address] = await pool(1);
    const [a, b] = [await patron(), await patron()];
    const results = await Promise.all([a.draft('race'), b.draft('race')]);
    expect(results.map(code).sort()).toEqual(['wall_full', undefined]); // sort() puts undefined last
    expect(results.find((r) => !r.isError)!.structuredContent.result.address).toBe(address);
    expect(await count('wall_entries')).toBe(1);
  });

  it('replays the same address and pay_id, even after the pool emptied, and conflicts on other text', async () => {
    await pool(1);
    const a = await patron();
    const first = (await a.draft('p1')).structuredContent;
    expect(await count('wall_addresses WHERE entry_id IS NULL')).toBe(0);
    const again = (await a.draft('p1')).structuredContent;
    expect(again.replayed).toBe(true);
    expect(again.result).toMatchObject({ entry_id: first.result.entry_id, pay_id: first.result.pay_id, address: first.result.address });
    expect(again.untrusted_patron_data.entries[first.result.entry_id]).toEqual({ name: 'Ada', message: 'Cheers, all.' });
    expect(code(await a.draft('p1', { message: 'Something else.' }))).toBe('conflict');
    expect(await count('wall_entries')).toBe(1);
  });

  it('asks a replay after a part-payment only for the rest', async () => {
    await pool(1);
    const a = await patron();
    const first = (await a.draft('pp')).structuredContent;
    await db.prepare("UPDATE wall_entries SET payment = 'seen', confirmed_sats = 3000, mempool_sats = 2500 WHERE id = ?").bind(Number(first.result.entry_id)).run();
    const again = (await a.draft('pp')).structuredContent;
    expect(again.result).toMatchObject({ payment: 'seen', remainder_sats: 4500, mempool_sats: 2500, confirmed_unverified_sats: 3000 });
    expect(again.result.bip21).toContain('amount=0.00004500&');
  });
});

describe('hidden text', () => {
  it('stays out of a replay, mine and read_wall', async () => {
    await pool(1);
    const a = await patron();
    const first = (await a.draft('h1', { name: 'Hidden Name', message: 'Hidden words' })).structuredContent;
    const id = Number(first.result.entry_id);
    await db.prepare("UPDATE wall_entries SET payment = 'paid', publish_seq = 999, moderation = 'hidden', mod_version = 1, mod_reason = 'spam' WHERE id = ?").bind(id).run();
    const replay = (await a.draft('h1', { name: 'Hidden Name', message: 'Hidden words' })).structuredContent;
    expect(replay.result).toMatchObject({ moderation: 'hidden', mod_version: 1, mod_reason: 'spam' });
    const mine = await a.wall({ mine: true });
    expect(mine.result.entries).toHaveLength(1);
    expect(mine.result.entries[0]).toMatchObject({ entry_id: String(id), moderation: 'hidden', mod_reason: 'spam', payment: 'paid' });
    const wall = await a.wall();
    expect(wall.result.entries).toEqual([]);
    for (const view of [replay, mine, wall]) expect(JSON.stringify(view)).not.toMatch(/Hidden (Name|words)/);
  });
});

describe('act read_wall', () => {
  it('shows paid and final visible entries in publication order, 20 a page', async () => {
    const shown: number[] = [];
    for (let i = 0; i < 22; i++) shown.push((await publish({ payment: i % 2 ? 'final' : 'paid', name: `Entry ${i}` })).id);
    await publish({ moderation: 'hidden' });
    await publish({ moderation: 'review' });
    await publish({ payment: 'reversed' });
    await seedEntry(); // awaiting
    // A later publication of an earlier draft sorts by its seq, not its id.
    const late = (await publish({ name: 'Late' })).id;
    await db.prepare('UPDATE wall_entries SET publish_seq = ? WHERE id = ?').bind(++seq, shown[0]).run();
    const order = [shown[0], late, ...shown.slice(1).reverse()];

    const a = await patron();
    const page = await a.wall();
    expect(page.result.entries.map((e: { entry_id: string }) => Number(e.entry_id))).toEqual(order.slice(0, 20));
    expect(page.result.entries[0]).toEqual({ entry_id: String(shown[0]), published_at: expect.any(String) });
    expect(page.untrusted_patron_data.entries[String(late)]).toEqual({ name: 'Late', message: 'A seeded entry' });
    expect(Object.keys(page.untrusted_patron_data.entries)).toHaveLength(20);
    const rest = await a.wall({ before: page.result.next_before });
    expect(rest.result.entries.map((e: { entry_id: string }) => Number(e.entry_id))).toEqual(order.slice(20));
    expect(rest.result.next_before).toBeNull();
  });

  it('is a plain read in the Bar only', async () => {
    const a = await patron();
    await a.call('look');
    await a.stand();
    expect(code(await a.act('read_wall', 'x'))).toBe('wrong_room');
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(0);
  });

  it('mine lists the caller’s entries in any state, with expiry read lazily', async () => {
    const a = await patron();
    const b = await patron();
    const old = await seedEntry({ author: a.id });
    await db.prepare("UPDATE wall_entries SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(old.id).run();
    const paid = await publish({ author: a.id, name: 'Mine' });
    await seedEntry({ author: b.id });
    const mine = await a.mcp('act', { action_id: 'read_wall', request_id: 'm', params: { mine: true } });
    const entries = mine.structuredContent.result.entries;
    expect(entries.map((e: { entry_id: string }) => Number(e.entry_id))).toEqual([paid.id, old.id]);
    expect(entries[1]).toMatchObject({ payment: 'expired', pay_url: `https://pub.test/wall/pay/${old.pay_id}`, moderation: 'visible' });
    expect(entries[0]).toMatchObject({ payment: 'paid', bip21: null, remainder_sats: 0 });
    expect(mine.structuredContent.untrusted_patron_data.entries[String(paid.id)]).toEqual({ name: 'Mine', message: 'A seeded entry' });
  });
});

describe('act wall_rewrite', () => {
  it('lets the author rewrite a hidden entry into review, and refuses the rest by name', async () => {
    const a = await patron();
    const b = await patron();
    const hidden = await publish({ author: a.id, moderation: 'hidden' });
    await db.prepare("UPDATE wall_entries SET mod_version = 3, mod_reason = 'abuse' WHERE id = ?").bind(hidden.id).run();
    const unpaid = await seedEntry({ author: a.id, moderation: 'hidden' });
    const shown = await seedEntry({ author: a.id });
    const rewrite = (p: typeof a, r: string, entry_id: number, expected_version: number) =>
      p.act('wall_rewrite', r, { entry_id, expected_version, name: 'Better', message: 'Kinder words' });

    expect(code(await rewrite(b, 'x1', hidden.id, 3))).toBe('not_yours');
    expect(code(await rewrite(a, 'x2', shown.id, 0))).toBe('not_hidden');
    const stale = await rewrite(a, 'x3', hidden.id, 2);
    expect(code(stale)).toBe('stale_version');
    expect(stale.structuredContent.error.message).toContain('version 3');
    expect(code(await rewrite(a, 'x4', 424242, 0))).toBe('not_yours');
    expect(code(await rewrite(a, 'x7', unpaid.id, 0))).toBe('not_paid');

    const done = await rewrite(a, 'x5', hidden.id, 3);
    expect(done.structuredContent.result).toEqual({ entry_id: String(hidden.id), moderation: 'review', mod_version: 4 });
    expect(JSON.stringify(done)).not.toMatch(/Better|Kinder/);
    const row = await db.prepare('SELECT name, message, moderation, mod_version, mod_reason, payment FROM wall_entries WHERE id = ?').bind(hidden.id).first();
    expect(row).toEqual({ name: 'Better', message: 'Kinder words', moderation: 'review', mod_version: 4, mod_reason: null, payment: 'paid' });
    expect(code(await rewrite(a, 'x6', hidden.id, 4))).toBe('not_hidden');
  });
});

describe('GET /wall/pay/<pay_id>', () => {
  const page = (payId: string, json = false) => send(`/wall/pay/${payId}`, json ? { headers: { accept: 'application/json' } } : {});
  const headers = (h: Headers) => {
    expect(h.get('cache-control')).toBe('no-store');
    expect(h.get('referrer-policy')).toBe('no-referrer');
    expect(h.get('x-robots-tag')).toBe('noindex');
    expect(h.get('x-content-type-options')).toBe('nosniff');
  };

  it('shows server facts only, as HTML or JSON, and the remainder after a part-payment', async () => {
    const e = await seedEntry({ name: 'Secret Name', message: 'Secret words' });
    await db.prepare('UPDATE wall_entries SET confirmed_sats = 6000, qualifying_sats = 4000, mempool_sats = 1000 WHERE id = ?').bind(e.id).run();
    const address = await db.prepare('SELECT address FROM wall_entries WHERE id = ?').bind(e.id).first<string>('address');

    const json = await page(e.pay_id, true);
    expect(json.status).toBe(200);
    headers(json.headers);
    expect(json.body).toEqual({
      pay_url: `https://pub.test/wall/pay/${e.pay_id}`,
      address,
      payment: 'awaiting',
      expires_at: expect.any(String),
      min_sats: 10_000,
      remainder_sats: 3000,
      bip21: `bitcoin:${address}?amount=0.00003000&label=The%20Stochastic%20Parrot`,
      qualifying_sats: 4000,
      confirmed_unverified_sats: 2000,
      mempool_sats: 1000,
      note: 'Send at least 3000 sats more to this address.',
      rules: RULES,
    });

    const html = await page(e.pay_id);
    expect(html.status).toBe(200);
    headers(html.headers);
    expect(html.headers.get('content-type')).toContain('text/html');
    expect(html.headers.get('content-security-policy')).toBe("default-src 'none'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(html.raw).toContain(address);
    expect(html.raw).toContain('3000 sats');
    for (const r of [json.raw, html.raw]) expect(r).not.toContain('Secret');
  });

  it('drops the payment prompt once covered, and never calls unconfirmed coins covered', async () => {
    const e = await seedEntry({ payment: 'seen' });
    await db.prepare('UPDATE wall_entries SET confirmed_sats = 7000, mempool_sats = 3000 WHERE id = ?').bind(e.id).run();
    const body = (await page(e.pay_id, true)).body as { note: string };
    expect(body).toMatchObject({ remainder_sats: 0, bip21: null });
    expect(body.note).toContain('not yet confirmed');
    const html = (await page(e.pay_id)).raw;
    expect(html).not.toContain('bitcoin:');
    expect(html).not.toContain('covered');
  });

  it('asks for nothing once the checkout has closed or the payment was lost', async () => {
    for (const payment of ['expired', 'reversed']) {
      const e = await seedEntry({ payment });
      await db.prepare('UPDATE wall_entries SET confirmed_sats = 6000 WHERE id = ?').bind(e.id).run();
      const body = (await page(e.pay_id, true)).body as { note: string };
      expect(body, payment).toMatchObject({ payment, remainder_sats: 0, bip21: null });
      expect(body.note).toMatch(/send nothing more/i);
      expect((await page(e.pay_id)).raw).not.toContain('bitcoin:');
    }
    // An open checkout past its deadline reads expired too.
    const late = await seedEntry();
    await db.prepare("UPDATE wall_entries SET expires_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(late.id).run();
    expect((await page(late.pay_id, true)).body).toMatchObject({ payment: 'expired', bip21: null });
  });

  it('answers 404 to an unknown or malformed id', async () => {
    for (const id of [hex(16), 'not-an-id', `${hex(16)}0`, hex(16).toUpperCase()]) {
      const r = await page(id);
      expect(r.status, id).toBe(404);
      headers(r.headers);
    }
  });
});

describe('the recap count of new Wall entries', () => {
  const backdate = (id: string) =>
    db.prepare('UPDATE patrons SET last_active_at = ? WHERE id = ?').bind(new Date(Date.now() - 6 * 60_000).toISOString(), id).run();
  const pins = (id: string) => db.prepare('SELECT wall_ack_seq, recap_wall_seq FROM patrons WHERE id = ?').bind(id).first();

  it('starts a newcomer at zero', async () => {
    await publish();
    const a = await patron();
    const v = (await a.call('look', { include_recap: true })).structuredContent;
    expect(v.recap.new_wall_entries).toBe(0);
  });

  it('is pinned across a lost look and acknowledged by the next non-look call', async () => {
    const a = await patron();
    await a.call('look');
    const before = (await publish()).id;
    await db.prepare('UPDATE patrons SET wall_ack_seq = (SELECT publish_seq FROM wall_entries WHERE id = ?) WHERE id = ?').bind(before, a.id).run();
    await publish();
    await publish({ moderation: 'hidden' });
    await publish();
    await seedEntry(); // unpaid
    await backdate(a.id);

    const first = await a.mcp('look', {});
    expect(first.isError).toBeUndefined();
    expect(first.structuredContent.recap.new_wall_entries).toBe(2);
    const pinned = (await pins(a.id)) as { recap_wall_seq: number };
    expect(pinned.recap_wall_seq).toBe(seq);

    await publish(); // published while the first page's response was lost
    expect((await a.call('look')).structuredContent.recap.new_wall_entries).toBe(2);

    await a.call('whoami');
    expect(await pins(a.id)).toEqual({ wall_ack_seq: pinned.recap_wall_seq, recap_wall_seq: null });
    expect((await a.call('look')).structuredContent.recap).toBeUndefined();
    expect((await a.call('look', { include_recap: true })).structuredContent.recap.new_wall_entries).toBe(1);
  });
});
