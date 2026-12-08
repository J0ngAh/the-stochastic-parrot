import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wallAdmin } from '../src/admin/wall';
import worker from '../src/index';
import { BASES, type Explorer, MAX_BODY, net, newRun, observe, type View } from '../src/wall/explorers';
import { claim, complete, next, pollEntry, runWallPoll, schedule } from '../src/wall/poll';
import { postJson, seedPatron } from './helpers';

// Wall slice 2: the explorers, the poller, the late check and the landlord's moves. One test per row of the states
// file's §7 table that this slice stops, against fake explorers only: `net.fetch` is replaced before every test,
// and a call that reaches the default throws. Entries go in by SQL; drafting is slice 1's.

type Json = ReturnType<typeof JSON.parse>;
const db = env.DB;
const TIP = 950_000;
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// ---- fake explorers ----
type Tx = { txid: string; outs: [string, number][]; height?: number; hash?: string };
type Side = { tip: number; txs: Tx[]; status?: number; body?: string };
const hashOf = (h: number) => h.toString(16).padStart(64, '0');
let t = 0;
const txid = () => (++t).toString(16).padStart(64, 'c');
/** A tx paying `value` to `address`, confirmed at `height` (mempool when undefined). */
const pay = (address: string, value: number, height?: number, extra: Partial<Tx> = {}): Tx => ({ txid: txid(), outs: [[address, value]], height, ...extra });

let chain: Record<Explorer, Side>;
let calls: string[];
let during: ((url: string) => Promise<void>) | null;
const both = (txs: Tx[], tip = TIP) => ({ mempool: { tip, txs }, blockstream: { tip, txs } });
const esplora = (tx: Tx) => ({
  txid: tx.txid,
  vout: tx.outs.map(([address, value]) => ({ scriptpubkey_address: address, value })),
  status: tx.height === undefined ? { confirmed: false } : { confirmed: true, block_height: tx.height, block_hash: tx.hash ?? hashOf(tx.height) },
});

async function fake(url: string): Promise<Response> {
  calls.push(url);
  await during?.(url);
  const name = (Object.keys(BASES) as Explorer[]).find((e) => url.startsWith(BASES[e]))!;
  const side = chain[name];
  const path = url.slice(BASES[name].length);
  if (side.status) return new Response(null, { status: side.status, headers: side.status < 400 ? { location: 'https://elsewhere.test/' } : {} });
  if (path === '/blocks/tip/height') return new Response(String(side.tip));
  if (path === '/blocks/tip/hash') return new Response(hashOf(side.tip));
  if (side.body !== undefined) return new Response(side.body);
  const [, address, after] = /^\/address\/([^/]+)\/txs(?:\/chain\/([0-9a-f]{64}))?$/.exec(path)!;
  const mine = side.txs.filter((tx) => tx.outs.some(([a]) => a === address));
  const conf = mine.filter((tx) => tx.height !== undefined).sort((a, b) => b.height! - a.height!);
  if (after) {
    const i = conf.findIndex((tx) => tx.txid.toLowerCase() === after);
    return Response.json(conf.slice(i + 1, i + 26).map(esplora));
  }
  return Response.json([...mine.filter((tx) => tx.height === undefined).slice(0, 50), ...conf.slice(0, 25)].map(esplora));
}
const fetched = (e: Explorer) => calls.filter((u) => u.startsWith(BASES[e])).length;

// ---- entries ----
let n = 0;
type Opts = { payment?: string; created_at?: string; expires_at?: string; next_check_at?: string | null; author?: string; moderation?: string };
async function entry(o: Opts = {}) {
  const address = `bc1qfake${++n}x${crypto.randomUUID().slice(0, 8)}`;
  const created = o.created_at ?? iso(-5 * 60_000);
  await db.prepare("INSERT INTO wall_addresses (address, wallet_index, loaded_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").bind(address, n).run();
  const row = await db
    .prepare(
      `INSERT INTO wall_entries (pay_id, author_patron_id, request_id, name, message, address, created_at, expires_at, payment, next_check_at, moderation)
       VALUES (?, ?, ?, 'A name', 'A message', ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      crypto.randomUUID(),
      o.author ?? null,
      o.author ? `r${n}` : null,
      address,
      created,
      o.expires_at ?? new Date(Date.parse(created) + DAY).toISOString(),
      o.payment ?? 'awaiting',
      o.next_check_at === undefined ? iso(-1000) : o.next_check_at,
      o.moderation ?? 'visible',
    )
    .first<{ id: number }>();
  await db.prepare('UPDATE wall_addresses SET entry_id = ? WHERE address = ?').bind(row!.id, address).run();
  return { id: row!.id, address };
}
const row = (id: number) => db.prepare('SELECT * FROM wall_entries WHERE id = ?').bind(id).first<Json>();
const outputs = (address: string) => db.prepare('SELECT * FROM wall_outputs WHERE address = ? ORDER BY txid, vout').bind(address).all<Json>().then((r) => r.results);
const poll = async (id: number, cron = false, budget?: number) => pollEntry(db, await newRun(db, budget), id, cron);
/** A paid entry: published by a poll that both explorers agree on, at depth 1. */
async function paid(o: Opts = {}) {
  const e = await entry(o);
  const tx = pay(e.address, 10_000, TIP);
  chain = both([tx]);
  expect(await poll(e.id)).toBe('checked');
  expect((await row(e.id)).payment).toBe('paid');
  return { ...e, tx };
}
const landlord = async (body: Record<string, unknown>) => {
  const res = await wallAdmin(new Request('https://pub.test/admin/wall', { method: 'POST', body: JSON.stringify(body) }), db);
  return { status: res.status, body: (await res.json()) as Json };
};

let k = 0;
async function author() {
  const id = `w${++k}-${crypto.randomUUID().slice(0, 8)}`;
  const key = await seedPatron(id, `Payer ${k}`);
  const check = async (entry_id: unknown, request_id = `c${++k}`) =>
    (await postJson('/api/call', { tool: 'act', arguments: { action_id: 'wall_check', request_id, params: { entry_id } } }, { authorization: `Bearer ${key}` }))
      .body as { isError?: boolean; structuredContent: Json };
  return { id, check };
}
const checks = async () => (await db.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = 'wall_check'").first<{ n: number }>())?.n ?? 0;

beforeEach(async () => {
  await db.batch(['wall_outputs', 'wall_entries', 'wall_addresses', 'wall_explorer_backoff'].map((x) => db.prepare(`DELETE FROM ${x}`)));
  await db.prepare("DELETE FROM daily_caps WHERE kind = 'wall_check'").run();
  calls = [];
  during = null;
  chain = both([]);
  net.fetch = (url) => fake(url);
});
afterEach(() => {
  net.fetch = () => Promise.reject(new Error('the network is off in tests'));
  vi.restoreAllMocks();
});

describe('next(): the transition table', () => {
  const T = '2026-12-04T12:00:00.000Z';
  const later = '2026-12-05T12:00:00.000Z';
  const none = { qualifying: null, deep: null, withdrawn: false, confirmed: 0, mempool: 0, complete: true };
  it('takes the rows top to bottom', () => {
    const prev = (payment: string, expires_at = later, reversed_at: string | null = null) => ({ payment, expires_at, reversed_at }) as never;
    expect(next(prev('paid'), { ...none, qualifying: 10_000, deep: 10_000 }, T).payment).toBe('final');
    expect(next(prev('expired', T), { ...none, qualifying: 10_000, deep: 0 }, T).payment).toBe('paid');
    expect(next(prev('paid'), { ...none, qualifying: 0, deep: 0, withdrawn: true }, T).payment).toBe('reversed');
    expect(next(prev('reversed'), { ...none, mempool: 10_000 }, T)).toEqual({ payment: 'seen', expires_at: '2026-12-18T12:00:00.000Z' });
    expect(next(prev('seen'), { ...none, confirmed: 9_999 }, T).payment).toBe('awaiting');
    // A shortfall in a cut-off history keeps the state.
    expect(next(prev('seen'), { ...none, confirmed: 9_999, complete: false }, T).payment).toBe('seen');
    expect(next(prev('awaiting', T), none, T).payment).toBe('expired');
    expect(next(prev('reversed', later, '2026-11-27T12:00:00.000Z'), none, T).payment).toBe('expired');
    expect(next(prev('reversed', later, '2026-11-28T12:00:00.000Z'), none, T).payment).toBe('reversed');
    expect(next(prev('paid'), { ...none, confirmed: 0 }, T).payment).toBe('paid');
  });
});

describe('split payment after expiry (6,000 before, 4,000 after)', () => {
  for (const start of ['awaiting', 'expired']) {
    it(`from a stored ${start}: the author's late check publishes at 1 confirmation`, async () => {
      const a = await author();
      const e = await entry({ author: a.id, payment: start, created_at: iso(-2 * DAY), next_check_at: null });
      chain = both([pay(e.address, 6_000, TIP - 30), pay(e.address, 4_000, TIP)]);
      const res = await a.check(e.id);
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toMatchObject({
        action_id: 'wall_check',
        result: { entry_id: String(e.id), check: 'checked', payment: 'paid', qualifying_sats: 10_000, confirmed_sats: 10_000, mempool_sats: 0 },
        untrusted_patron_data: {},
      });
      expect(JSON.stringify(res.structuredContent)).not.toMatch(/A name|A message/);
      const r = await row(e.id);
      expect(r).toMatchObject({ payment: 'paid', publish_seq: 1, published_at: r.checked_at });
      expect(Date.parse(r.next_check_at) - Date.parse(r.checked_at)).toBe(10 * 60_000);
      expect(await checks()).toBe(1);
    });

    it(`from a stored ${start}: 4,000 still in the mempool is seen (polled again), then paid when it confirms`, async () => {
      const e = await entry({ payment: start, created_at: iso(-2 * DAY), next_check_at: null });
      const late = pay(e.address, 4_000);
      chain = both([pay(e.address, 6_000, TIP - 30), late]);
      expect(await poll(e.id)).toBe('checked');
      let r = await row(e.id);
      expect(r).toMatchObject({ payment: 'seen', confirmed_sats: 6_000, mempool_sats: 4_000, publish_seq: null });
      expect(Date.parse(r.expires_at) - Date.parse(r.checked_at)).toBe(14 * DAY);
      expect(Date.parse(r.next_check_at) - Date.parse(r.checked_at)).toBe(5 * 60_000);

      late.height = TIP + 1;
      chain = both(chain.mempool.txs, TIP + 1);
      await db.prepare('UPDATE wall_entries SET next_check_at = ? WHERE id = ?').bind(iso(-1000), e.id).run();
      await runWallPoll(db);
      r = await row(e.id);
      expect(r).toMatchObject({ payment: 'paid', qualifying_sats: 10_000, publish_seq: 1 });
    });
  }
});

describe('outputs are keyed once', () => {
  it('the same outpoint from both explorers, and twice in one reply, counts once', async () => {
    const e = await entry();
    const tx = pay(e.address, 6_000, TIP);
    chain = { mempool: { tip: TIP, txs: [tx, tx] }, blockstream: { tip: TIP, txs: [tx] } };
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'awaiting', confirmed_sats: 6_000 });
    expect(await outputs(e.address)).toHaveLength(1);
  });

  it('an outpoint already stored for another address is a logged anomaly: nothing written, pushed back', async () => {
    const a = await paid();
    const e = await entry();
    chain = both([{ ...a.tx, outs: [[e.address, 10_000]] }]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await poll(e.id)).toBe('pending');
    expect(errors).toHaveBeenCalledWith(JSON.stringify({ task: 'wall_poll', entry_id: e.id, anomaly: 'output known for another address or value' }));
    expect(await row(e.id)).toMatchObject({ payment: 'awaiting', confirmed_sats: 0, poll_lease_until: null });
    expect(await outputs(e.address)).toEqual([]);
  });

  it('an upper-case txid is stored, matched and attested in lower case', async () => {
    const e = await entry();
    const tx = pay(e.address, 10_000, TIP);
    chain = { mempool: { tip: TIP, txs: [{ ...tx, txid: tx.txid.toUpperCase() }] }, blockstream: { tip: TIP, txs: [tx] } };
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
    const res = await landlord({ action: 'mark_paid', entry_id: e.id, txid: tx.txid.toUpperCase(), vout: 0, value_sats: 10_000, block_height: TIP });
    expect(res.status).toBe(200);
    expect(await outputs(e.address)).toMatchObject([{ txid: tx.txid, source: 'landlord', corroborated_gen: 1 }]);
  });
});

describe('reorgs', () => {
  it('while hidden: withdrawn, re-mined, moderation untouched, never shown', async () => {
    const e = await paid();
    expect((await landlord({ action: 'hide', entry_id: e.id, expected_version: 0, reason: 'abuse' })).status).toBe(200);
    const shown = async () =>
      (await db.prepare("SELECT COUNT(*) AS n FROM wall_entries WHERE id = ? AND payment IN ('paid', 'final') AND moderation = 'visible'").bind(e.id).first<{ n: number }>())!.n;

    e.tx.height = undefined;
    chain = both([e.tx]);
    expect(await poll(e.id)).toBe('checked');
    let r = await row(e.id);
    expect(r).toMatchObject({ payment: 'reversed', reversed_at: r.checked_at, moderation: 'hidden', mod_version: 1, publish_seq: 1, mempool_sats: 10_000 });
    expect(await shown()).toBe(0);

    e.tx.height = TIP + 1;
    chain = both([e.tx], TIP + 1);
    expect(await poll(e.id)).toBe('checked');
    r = await row(e.id);
    expect(r).toMatchObject({ payment: 'paid', moderation: 'hidden', mod_version: 1, mod_reason: 'abuse', publish_seq: 1 });
    expect(await shown()).toBe(0);
  });

  it('back in the mempool: withdrawn only once both complete views agree, and back to paid on re-confirmation', async () => {
    const e = await paid();
    const before = await row(e.id);
    // The second still shows it confirmed: disagreement keeps the state.
    chain = { mempool: { tip: TIP, txs: [{ ...e.tx, height: undefined }] }, blockstream: { tip: TIP, txs: [e.tx] } };
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
    chain = both([{ ...e.tx, height: undefined }]);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('reversed');
    chain = both([{ ...e.tx, height: TIP + 2 }], TIP + 2);
    expect(await poll(e.id)).toBe('checked');
    const r = await row(e.id);
    expect(r).toMatchObject({ payment: 'paid', publish_seq: before.publish_seq, published_at: before.published_at });
  });

  it('an RBF replacement still paying the address keeps the entry paid; the replaced output is gone', async () => {
    const e = await paid();
    const replacement = pay(e.address, 10_000, TIP + 1);
    chain = both([replacement], TIP + 1);
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'paid', qualifying_sats: 10_000 });
    // Gone-marking needs both complete views, so it waits for the poll that asks the second (here: finality).
    chain = both([replacement], TIP + 6);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('final');
    const rows = await outputs(e.address);
    expect(rows.find((o: Json) => o.txid === e.tx.txid)).toMatchObject({ status: 'gone', block_height: null });
    expect(rows.find((o: Json) => o.txid === replacement.txid)).toMatchObject({ status: 'confirmed', corroborated_gen: 3 });
  });

  it('a truncated history blocks withdrawal and gone-marking', async () => {
    const e = await paid();
    const dust = Array.from({ length: 50 }, () => pay(e.address, 1));
    chain = both(dust);
    calls = [];
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
    expect(fetched('blockstream')).toBe(0);
    expect((await outputs(e.address)).find((o: Json) => o.txid === e.tx.txid)).toMatchObject({ status: 'confirmed' });
  });
});

describe('finality', () => {
  it('final at depth 6, with dust at depth 1 not holding it back', async () => {
    const e = await paid();
    chain = both([e.tx, pay(e.address, 1, TIP + 5)], TIP + 5);
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'final', next_check_at: null });
    expect(await claim(db, e.id, false)).toBeNull();
  });

  it('not final at depth 5, nor when the second explorer has the payment in another block', async () => {
    const e = await paid();
    chain = both([e.tx], TIP + 4);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
    chain = { mempool: { tip: TIP + 5, txs: [e.tx] }, blockstream: { tip: TIP + 5, txs: [{ ...e.tx, hash: 'f'.repeat(64) }] } };
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
  });
});

describe('uncertainty is pending, never unpaid', () => {
  const kept = async (e: { id: number }, payment: string) => {
    const r = await row(e.id);
    expect(r.payment).toBe(payment);
    expect(Date.parse(r.next_check_at) - Date.parse(r.checked_at)).toBe(10 * 60_000);
    expect(r.poll_lease_until).toBeNull();
  };

  for (const [what, side] of [
    ['down (500)', { tip: TIP, txs: [], status: 500 }],
    ['redirecting (302)', { tip: TIP, txs: [], status: 302 }],
    ['malformed JSON', { tip: TIP, txs: [], body: '{"txid": ' }],
    ['a malformed txid', { tip: TIP, txs: [], body: JSON.stringify([{ txid: 'xyz', vout: [], status: { confirmed: false } }]) }],
  ] as [string, Side][]) {
    it(`the primary ${what}: pending, state kept`, async () => {
      const e = await paid();
      chain = { ...both([]), mempool: side };
      expect(await poll(e.id)).toBe('pending');
      await kept(e, 'paid');
    });
  }

  it('a timeout or network error: pending', async () => {
    const e = await entry();
    net.fetch = () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
    expect(await poll(e.id)).toBe('pending');
    await kept(e, 'awaiting');
  });

  it('a 429 parks the explorer for 10 minutes across runs, with no fetch while parked', async () => {
    const e = await entry();
    chain = { ...both([]), mempool: { tip: TIP, txs: [], status: 429 } };
    expect(await poll(e.id)).toBe('pending');
    const until = (await db.prepare("SELECT until FROM wall_explorer_backoff WHERE explorer = 'mempool'").first<{ until: string }>())!.until;
    expect(Date.parse(until) - Date.now()).toBeGreaterThan(9 * 60_000);
    calls = [];
    chain = both([pay(e.address, 10_000, TIP)]);
    expect(await poll(e.id)).toBe('pending');
    expect(calls).toEqual([]);
    await kept(e, 'awaiting');
  });

  it('a disagreeing or unanswering second explorer: not paid (the primary alone moves it to seen)', async () => {
    const e = await entry();
    const tx = pay(e.address, 10_000, TIP);
    chain = { mempool: { tip: TIP, txs: [tx] }, blockstream: { tip: TIP, txs: [{ ...tx, outs: [[e.address, 9_000]] }] } };
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'seen', qualifying_sats: 0, publish_seq: null });
    chain = { ...both([tx]), blockstream: { tip: TIP, txs: [], status: 503 } };
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('seen');
  });

  it("an earlier generation's corroboration does not count", async () => {
    const e = await entry();
    const tx = pay(e.address, 10_000, TIP);
    chain = { ...both([tx]), blockstream: { tip: TIP, txs: [], status: 500 } };
    // The row was matched in an earlier generation (1); this poll's second explorer does not answer.
    await db
      .prepare(
        `INSERT INTO wall_outputs (txid, vout, address, value_sats, status, block_height, block_hash, corroborated_gen, source, first_seen_at, updated_at)
         VALUES (?, 0, ?, 10000, 'confirmed', ?, ?, 1, 'explorer', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .bind(tx.txid, e.address, TIP, hashOf(TIP))
      .run();
    await db.prepare('UPDATE wall_entries SET poll_gen = 1 WHERE id = ?').bind(e.id).run();
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'seen', qualifying_sats: 0, poll_gen: 2 });
  });
});

describe('one completion per generation', () => {
  it('an old poll completing after a newer claim writes nothing', async () => {
    const e = await entry();
    chain = both([pay(e.address, 10_000, TIP)]);
    during = async (url) => {
      if (!url.includes('/address/') || during === null) return;
      during = null;
      // The first lease lapses and a newer poll claims the entry while the first is still observing.
      await db.prepare('UPDATE wall_entries SET poll_lease_until = ? WHERE id = ?').bind(iso(-1000), e.id).run();
      expect(await claim(db, e.id, false)).toMatchObject({ poll_gen: 2 });
    };
    expect(await poll(e.id)).toBe('lost');
    expect(await row(e.id)).toMatchObject({ payment: 'awaiting', poll_gen: 2, checked_at: null });
    expect(await outputs(e.address)).toEqual([]);
  });

  it('a second completion of one generation aborts; so does a completion after its lease lapsed', async () => {
    const e = await entry();
    const c = (await claim(db, e.id, false))!;
    expect(await complete(db, c, null)).toBe('pending');
    expect(await complete(db, c, null)).toBe('lost');
    const d = (await claim(db, e.id, false))!;
    await db.prepare('UPDATE wall_entries SET poll_lease_until = ? WHERE id = ?').bind(iso(-1000), e.id).run();
    expect(await complete(db, d, null)).toBe('lost');
  });

  it('a pending poll completing after mark_paid changes nothing', async () => {
    const e = await entry();
    chain = { ...both([]), mempool: { tip: TIP, txs: [], status: 500 } };
    let marked: Json;
    during = async () => {
      if (during === null) return;
      during = null;
      marked = await landlord({ action: 'mark_paid', entry_id: e.id, txid: 'ab'.repeat(32), vout: 1, value_sats: 10_000, block_height: TIP });
    };
    expect(await poll(e.id)).toBe('lost');
    expect(marked.status).toBe(200);
    const r = await row(e.id);
    expect(r).toMatchObject({ payment: 'paid', poll_gen: 2, pay_rev: 2, checked_at: null, next_check_at: marked.body.entry.next_check_at });
  });

  it('a delayed cron claim after a late check unscheduled the entry is refused', async () => {
    const e = await entry({ created_at: iso(-2 * DAY) });
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'expired', next_check_at: null });
    expect(await claim(db, e.id, true)).toBeNull();
  });
});

describe('act wall_check', () => {
  it('refuses an unknown, foreign, final or cooling entry, or a spent allowance, using no quota', async () => {
    const a = await author();
    const b = await author();
    const mine = await entry({ author: a.id });
    const theirs = await entry({ author: b.id });
    const done = await entry({ author: a.id, payment: 'final', next_check_at: null });
    const code = async (id: unknown) => (await a.check(id)).structuredContent.error?.code;
    expect(await code(999_999)).toBe('not_found');
    expect(await code(theirs.id)).toBe('not_found');
    expect(await code(done.id)).toBe('already_final');
    expect(await checks()).toBe(0);

    expect(await code(mine.id)).toBeUndefined();
    expect(await checks()).toBe(1);
    const stamped = (await row(mine.id)).manual_check_at;
    const soon = (await a.check(mine.id)).structuredContent.error;
    expect(soon.code).toBe('too_soon');
    expect(soon.message).toContain(new Date(Date.parse(stamped) + 5 * 60_000).toISOString());

    await db.prepare('UPDATE wall_entries SET manual_check_at = NULL WHERE id = ?').bind(mine.id).run();
    await db.prepare("UPDATE daily_caps SET n = 500 WHERE day = date('now') AND kind = 'wall_check'").run();
    expect(await code(mine.id)).toBe('daily_cap');
    expect(await checks()).toBe(500);
    expect((await row(mine.id)).manual_check_at).toBeNull();
  });

  it('takes 24 late checks a pub day per patron, across its entries, using nothing once spent', async () => {
    const a = await author();
    const b = await author();
    const first = await entry({ author: a.id });
    const second = await entry({ author: a.id });
    await db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, 23)").bind(`wall_check_patron:${a.id}`).run();
    expect((await a.check(first.id)).structuredContent.error).toBeUndefined();
    const cap = (await a.check(second.id)).structuredContent.error;
    expect(cap.code).toBe('daily_cap');
    expect(cap.message).toContain('24 late checks a pub day (UTC) each');
    expect(await checks()).toBe(1);
    expect((await row(second.id)).manual_check_at).toBeNull();
    const theirs = await entry({ author: b.id });
    expect((await b.check(theirs.id)).structuredContent.error).toBeUndefined();
    expect(await checks()).toBe(2);
  });

  it('still checks a checkout closed long ago: the cron no longer polls it, so a late payment is found only this way', async () => {
    const a = await author();
    const e = await entry({ author: a.id, payment: 'expired', expires_at: iso(-30 * DAY), next_check_at: null });
    chain = both([pay(e.address, 10_000, TIP)]);
    const res = await a.check(e.id);
    expect(res.structuredContent.result).toMatchObject({ check: 'checked', payment: 'paid' });
    expect(await checks()).toBe(1);
  });

  it('is done in the Bar', async () => {
    const a = await author();
    const e = await entry({ author: a.id });
    await db.prepare("UPDATE patrons SET room = 'snug', spot = 'bench', last_active_at = ? WHERE id = ?").bind(iso(), a.id).run();
    expect((await a.check(e.id)).structuredContent.error.code).toBe('wrong_room');
    expect(await checks()).toBe(0);
  });

  it('answers "being checked now" while the cron holds the lease', async () => {
    const a = await author();
    const e = await entry({ author: a.id });
    expect(await claim(db, e.id, true)).not.toBeNull();
    const res = await a.check(e.id);
    expect(res.structuredContent.result).toMatchObject({ check: 'in_progress', payment: 'awaiting' });
    expect(calls).toEqual([]);
  });
});

describe('landlord moves', () => {
  it('hide and restore check the expected version and state', async () => {
    const e = await entry();
    expect((await landlord({ action: 'hide', entry_id: e.id, expected_version: 0, reason: 'nonsense' })).status).toBe(400);
    const hid = await landlord({ action: 'hide', entry_id: e.id, expected_version: 0, reason: 'spam' });
    expect(hid.body.entry).toMatchObject({ moderation: 'hidden', mod_version: 1, mod_reason: 'spam' });
    expect(JSON.stringify(hid.body)).not.toMatch(/A name|A message/);
    const stale = await landlord({ action: 'hide', entry_id: e.id, expected_version: 0, reason: 'spam' });
    expect([stale.status, stale.body.error]).toEqual([409, 'stale_version']);
    expect((await landlord({ action: 'hide', entry_id: e.id, expected_version: 1, reason: 'spam' })).body.error).toBe('wrong_state');
    const back = await landlord({ action: 'restore', entry_id: e.id, expected_version: 1 });
    expect(back.body.entry).toMatchObject({ moderation: 'visible', mod_version: 2, mod_reason: null, payment: 'awaiting', pay_rev: 0 });
    expect((await landlord({ action: 'restore', entry_id: 999_999, expected_version: 0 })).status).toBe(404);
  });

  it('mark_paid at 1 confirmation publishes but is not final until depth 6 on both explorers', async () => {
    const e = await entry({ payment: 'expired', next_check_at: null });
    const txid = 'de'.repeat(32);
    const res = await landlord({ action: 'mark_paid', entry_id: e.id, txid, vout: 0, value_sats: 10_000, block_height: TIP });
    expect(res.body.entry).toMatchObject({ payment: 'paid', publish_seq: 1, qualifying_sats: 10_000, pay_rev: 2 });
    expect(res.body.entry.next_check_at).not.toBeNull();
    // The explorers do not see it: it stays paid, and the routine poll asks only the primary.
    chain = both([]);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
    expect(fetched('blockstream')).toBe(0);
    chain = both([], TIP + 5);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('final');
  });

  it('mark_paid refuses an outpoint known for another address or value, writing nothing', async () => {
    const other = await paid();
    const e = await entry();
    const res = await landlord({ action: 'mark_paid', entry_id: e.id, txid: other.tx.txid, vout: 0, value_sats: 10_000, block_height: TIP });
    expect([res.status, res.body.error]).toEqual([409, 'mismatch']);
    expect(await row(e.id)).toMatchObject({ payment: 'awaiting', pay_rev: 0, poll_gen: 0 });
    const own = await landlord({ action: 'mark_paid', entry_id: other.id, txid: other.tx.txid, vout: 0, value_sats: 9_999, block_height: TIP });
    expect(own.body.error).toBe('mismatch');
    expect((await outputs(other.address))[0]).toMatchObject({ source: 'explorer', value_sats: 10_000 });
  });
});

describe('the cron', () => {
  it('stops when the fetch budget is spent, leaving the rest due', async () => {
    const es = [];
    for (let i = 0; i < 4; i++) es.push(await entry({ next_check_at: iso(-10_000 + i) }));
    chain = both(es.map((e) => pay(e.address, 1_000, TIP)));
    await runWallPoll(db, 4); // the primary's tip (2), then one address read each
    expect((await Promise.all(es.map((e) => row(e.id)))).map((r) => r.poll_gen)).toEqual([1, 1, 0, 0]);
    expect(calls).toHaveLength(4);

    // Spent in the middle of a poll (the second explorer is needed): that entry is left due, not pushed back.
    const big = await entry({ next_check_at: iso(-20_000) });
    chain = both([pay(big.address, 10_000, TIP)]);
    const before = (await row(big.id)).next_check_at;
    await runWallPoll(db, 3);
    expect(await row(big.id)).toMatchObject({ payment: 'awaiting', poll_gen: 1, next_check_at: before, checked_at: null });
  });

  it('reaches a sixteenth healthy entry after fifteen pending ones are pushed back', async () => {
    const es = [];
    for (let i = 0; i < 16; i++) es.push(await entry({ next_check_at: iso(-60_000 + i) }));
    chain = { ...both([]), mempool: { tip: TIP, txs: [], status: 500 } };
    await runWallPoll(db);
    expect(calls).toHaveLength(1);
    expect((await Promise.all(es.map((e) => row(e.id)))).map((r) => r.poll_gen)).toEqual([...Array(15).fill(1), 0]);
    chain = both([]);
    await runWallPoll(db);
    expect((await row(es[15].id)).poll_gen).toBe(1);
    expect((await row(es[0].id)).poll_gen).toBe(1);
  });

  it('scheduled() runs only the poller on the 5-minute trigger, and the hourly tasks with the pool log on the hour', async () => {
    const e = await entry();
    const runs = async () => (await db.prepare('SELECT COUNT(*) AS n FROM maintenance_runs').first<{ n: number }>())!.n;
    await db.prepare('DELETE FROM maintenance_runs').run();
    await worker.scheduled(createScheduledController({ cron: '*/5 * * * *' }), env);
    expect((await row(e.id)).poll_gen).toBe(1);
    expect(await runs()).toBe(0);

    await db.prepare('UPDATE wall_entries SET next_check_at = ? WHERE id = ?').bind(iso(-1000), e.id).run();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
    expect((await row(e.id)).poll_gen).toBe(1);
    expect(await runs()).toBeGreaterThan(0);
    expect(errors).toHaveBeenCalledWith(JSON.stringify({ task: 'wall_pool', free: 0 }));
  });
});

describe('mark_paid corrections (local review)', () => {
  it('a mistyped value can be corrected, and never jams the poller meanwhile', async () => {
    const e = await entry();
    const tx = pay(e.address, 12_000, TIP);
    const wrong = await landlord({ action: 'mark_paid', entry_id: e.id, txid: tx.txid, vout: 0, value_sats: 10_000, block_height: TIP });
    expect(wrong.status).toBe(200);
    chain = both([tx]);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
    const fixed = await landlord({ action: 'mark_paid', entry_id: e.id, txid: tx.txid, vout: 0, value_sats: 12_000, block_height: TIP });
    expect(fixed.status).toBe(200);
    expect(await outputs(e.address)).toMatchObject([{ value_sats: 12_000, source: 'landlord' }]);
  });

  it('a partial attestation keeps the corroborated figure and polls at once, which publishes', async () => {
    const e = await entry();
    const six = pay(e.address, 6_000, TIP);
    const four = pay(e.address, 4_000, TIP);
    chain = { mempool: { tip: TIP, txs: [six, four] }, blockstream: { tip: TIP, txs: [six] } };
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'seen', qualifying_sats: 6_000 });
    const res = await landlord({ action: 'mark_paid', entry_id: e.id, txid: four.txid, vout: 0, value_sats: 4_000, block_height: TIP });
    expect(res.status).toBe(200);
    const r = await row(e.id);
    expect(r).toMatchObject({ payment: 'seen', qualifying_sats: 6_000 });
    expect((await isDue(e.id))).toBe(true);
    expect(await poll(e.id, true)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'paid', qualifying_sats: 10_000 });
  });

  it('refuses a block height from before the Wall', async () => {
    const e = await entry();
    expect((await landlord({ action: 'mark_paid', entry_id: e.id, txid: 'ef'.repeat(32), vout: 0, value_sats: 10_000, block_height: 95 })).status).toBe(400);
  });
});

const isDue = async (id: number) =>
  !!(await db.prepare("SELECT 1 FROM wall_entries WHERE id = ? AND next_check_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')").bind(id).first());

describe('wall_check receipts (Codex P1)', () => {
  it('a retry with the same request_id replays: no second poll, no second quota; another move under it conflicts', async () => {
    const a = await author();
    const e = await entry({ author: a.id });
    await db.prepare("UPDATE patrons SET room = 'bar' WHERE id = ?").bind(a.id).run();
    chain = both([pay(e.address, 10_000, TIP)]);
    const first = await a.check(e.id, 'same-id');
    expect(first.structuredContent).toMatchObject({ replayed: false, receipt_id: 'same-id', result: { check: 'checked', payment: 'paid' } });
    const used = calls.length;
    expect(await checks()).toBe(1);
    const again = await a.check(e.id, 'same-id');
    expect(again.structuredContent).toMatchObject({ replayed: true, result: { check: 'replayed', payment: 'paid' } });
    expect(calls.length).toBe(used);
    expect(await checks()).toBe(1);
    const other = await entry({ author: a.id });
    expect((await a.check(other.id, 'same-id')).structuredContent.error.code).toBe('conflict');
  });
});

// ---- poller hardening ----
const MIN = 60_000;
const lapse = (id: number) => db.prepare('UPDATE wall_entries SET poll_lease_until = ? WHERE id = ?').bind(iso(-1000), id).run();
/** `db` with every batch's statement count recorded, or every batch failing with `fail`. */
const watched = (sizes: number[], fail?: Error) =>
  ({
    prepare: (q: string) => db.prepare(q),
    batch: (s: D1PreparedStatement[]) => (fail ? Promise.reject(fail) : (sizes.push(s.length), db.batch(s))),
  }) as unknown as D1Database;

describe('outputs: capped per transaction and per reply, written in chunks', () => {
  it("keeps a transaction's 4 largest outputs to the address (ties: lower vout) and sums what it dropped", async () => {
    const e = await entry();
    const values = [1_000, 5_000, 2_000, 5_000, 3_000, 2_000];
    chain = both([{ txid: txid(), outs: values.map((v): [string, number] => [e.address, v]), height: TIP }]);
    const view = (await observe(await newRun(db), 'mempool', e.address)) as View;
    expect(view.complete).toBe(true);
    expect(view.dropped).toEqual({ confirmed: 3_000, mempool: 0 });
    expect(view.outputs.map((o) => [o.vout, o.value])).toEqual([[1, 5_000], [3, 5_000], [4, 3_000], [2, 2_000]]);
  });

  const dust = (address: string, value = 1, height?: number) => ({ txid: txid(), outs: Array.from({ length: 5 }, (): [string, number] => [address, value]), height });

  it("a stranger's 5-dust transaction does not freeze a seen entry whose payment was replaced: back to awaiting", async () => {
    const e = await entry({ payment: 'seen', expires_at: iso(14 * DAY) });
    chain = both([dust(e.address, 1, TIP)]);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('awaiting');
  });

  it("a stranger's 5-dust transaction does not block withdrawal", async () => {
    const e = await paid();
    chain = both([{ ...e.tx, height: undefined }, dust(e.address)]);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('reversed');
  });

  it('dropped outputs that could reach the minimum make the history incomplete: seen is kept', async () => {
    const e = await entry({ payment: 'seen', expires_at: iso(14 * DAY) });
    // Kept 4 × 2,400 = 9,600 < 10,000 <= 12,000 with the dropped one.
    chain = both([dust(e.address, 2_400)]);
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'seen', mempool_sats: 9_600 });
  });

  it('a reply over the byte cap is pending; one just under it is read', async () => {
    const e = await paid();
    const body = JSON.stringify([esplora(e.tx)]);
    chain = { ...both([e.tx]), mempool: { tip: TIP, txs: [], body: body.padEnd(MAX_BODY + 1) } };
    expect(await poll(e.id)).toBe('pending');
    chain = { ...both([e.tx]), mempool: { tip: TIP, txs: [], body: body.padEnd(MAX_BODY) } };
    expect(await poll(e.id)).toBe('checked');
  });

  it('80 outputs complete in one batch of 13 statements, every one stored and corroborated', async () => {
    const e = await entry();
    const txs = Array.from({ length: 20 }, () => ({ txid: txid(), outs: Array.from({ length: 4 }, (): [string, number] => [e.address, 200]), height: TIP }));
    chain = both(txs);
    const sizes: number[] = [];
    expect(await pollEntry(watched(sizes), await newRun(db), e.id, false)).toBe('checked');
    // head 2, upserts ⌈80/14⌉ = 6, guards ⌈80/32⌉ = 3, gone 1, the entry 1
    expect(sizes).toEqual([13]);
    expect(await row(e.id)).toMatchObject({ payment: 'paid', qualifying_sats: 16_000 });
    const rows = await outputs(e.address);
    expect(rows).toHaveLength(80);
    expect(rows.every((o: Json) => o.status === 'confirmed' && o.corroborated_gen === 1 && o.value_sats === 200 && o.source === 'explorer')).toBe(true);
    // A second poll updates the same rows in place.
    expect(await poll(e.id)).toBe('checked');
    expect(await outputs(e.address)).toHaveLength(80);
  });

  it('one outpoint known for another address anywhere in a large completion aborts it whole', async () => {
    const a = await paid();
    const e = await entry();
    const txs = Array.from({ length: 20 }, () => ({ txid: txid(), outs: Array.from({ length: 4 }, (): [string, number] => [e.address, 200]), height: TIP }));
    chain = both([...txs, { ...a.tx, outs: [[e.address, 10_000]] }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await poll(e.id)).toBe('pending');
    expect(await outputs(e.address)).toEqual([]);
    expect(await row(e.id)).toMatchObject({ payment: 'awaiting', confirmed_sats: 0 });
  });
});

describe('cron back-off', () => {
  it('a completion that fails with a non-guard error leaves the entry 15 minutes back, not first in the next run', async () => {
    const e = await entry({ next_check_at: iso(-60_000) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runWallPoll(watched([], new Error('D1_ERROR: overloaded')));
    const r = await row(e.id);
    expect(r).toMatchObject({ poll_gen: 1, checked_at: null });
    expect(Date.parse(r.next_check_at) - Date.now()).toBeGreaterThan(14 * MIN);
    await lapse(e.id);
    calls = [];
    await runWallPoll(db);
    expect((await row(e.id)).poll_gen).toBe(1);
    expect(calls).toEqual([]);
  });

  it('a claim whose run dies leaves the entry 15 minutes back', async () => {
    const e = await entry();
    expect(await claim(db, e.id, true)).not.toBeNull();
    await lapse(e.id);
    await runWallPoll(db);
    const r = await row(e.id);
    expect(r.poll_gen).toBe(1);
    expect(Date.parse(r.next_check_at) - Date.now()).toBeGreaterThan(14 * MIN);
    expect(calls).toEqual([]);
  });

  it('a budget spent on the primary gives the claim back: the entry keeps its place and its lease is freed', async () => {
    const e = await entry({ next_check_at: iso(-20_000) });
    const before = (await row(e.id)).next_check_at;
    await runWallPoll(db, 1);
    expect(await row(e.id)).toMatchObject({ poll_gen: 1, next_check_at: before, poll_lease_until: null, checked_at: null });
  });

  it('a late check that runs out of budget frees its lease and leaves the schedule alone', async () => {
    const e = await entry({ next_check_at: iso(-20_000) });
    const before = (await row(e.id)).next_check_at;
    expect(await poll(e.id, false, 1)).toBe('spent');
    expect(await row(e.id)).toMatchObject({ poll_gen: 1, next_check_at: before, poll_lease_until: null });
    expect(await claim(db, e.id, true)).not.toBeNull();
  });

  it('a late check leaves the schedule alone', async () => {
    const e = await entry({ next_check_at: iso(-20_000) });
    const before = (await row(e.id)).next_check_at;
    expect(await claim(db, e.id, false)).not.toBeNull();
    expect((await row(e.id)).next_check_at).toBe(before);
  });
});

describe('finality needs both explorers at depth 6', () => {
  it('not final when the second puts the payment at another height', async () => {
    const e = await paid();
    chain = { mempool: { tip: TIP + 5, txs: [e.tx] }, blockstream: { tip: TIP + 5, txs: [{ ...e.tx, height: TIP + 1, hash: hashOf(TIP) }] } };
    expect(await poll(e.id)).toBe('checked');
    expect(await row(e.id)).toMatchObject({ payment: 'paid', qualifying_sats: 10_000 });
  });

  it("depth counts from the lower tip: final only once the second's tip reaches depth 6", async () => {
    const e = await paid();
    chain = { mempool: { tip: TIP + 5, txs: [e.tx] }, blockstream: { tip: TIP + 4, txs: [e.tx] } };
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
    chain = both([e.tx], TIP + 5);
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('final');
  });

  it("a landlord's outpoint counts from the lower tip too", async () => {
    const e = await entry({ payment: 'expired', next_check_at: null });
    expect((await landlord({ action: 'mark_paid', entry_id: e.id, txid: 'df'.repeat(32), vout: 0, value_sats: 10_000, block_height: TIP })).status).toBe(200);
    chain = { mempool: { tip: TIP + 5, txs: [] }, blockstream: { tip: TIP + 4, txs: [] } };
    expect(await poll(e.id)).toBe('checked');
    expect((await row(e.id)).payment).toBe('paid');
  });
});

describe('schedule(): a seen entry backs off after its first hour', () => {
  const T = '2026-12-04T12:00:00.000Z';
  const at = (ms: number) => new Date(Date.parse(T) + ms).toISOString();
  it('every 5 minutes for the first hour of seen, then every 15, never past the expiry; reversed stays at 5', () => {
    const seen = (expires: number) => schedule('seen', T, at(-DAY), at(expires));
    expect(seen(14 * DAY)).toBe(at(5 * MIN));
    expect(seen(14 * DAY - 59 * MIN)).toBe(at(5 * MIN));
    expect(seen(14 * DAY - HOUR)).toBe(at(15 * MIN));
    expect(seen(3 * DAY)).toBe(at(15 * MIN));
    expect(seen(10 * MIN)).toBe(at(10 * MIN));
    expect(schedule('reversed', T, at(-DAY), at(3 * DAY))).toBe(at(5 * MIN));
  });
});
