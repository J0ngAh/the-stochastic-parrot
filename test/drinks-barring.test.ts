import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminBarring } from '../src/admin/barring';
import { adminNotices } from '../src/admin/notices';
import { BRIBE_COSTS } from '../src/economy/barring';
import { halve } from '../src/economy/bribes';
import { mint, reconcile } from '../src/economy/ledger';
import { postJson, rpc, seedPatron } from './helpers';

// Drinks for the regulars, the kiss, the landlord's bar and lift, Tiny's bribes and the featured job, end to end
// through the tools and the admin handlers. Setup that is not the move under test (earlier drinks, seats, rival
// barrings) goes in by SQL, so no patron passes the 10-a-minute mutation limit.

type Json = ReturnType<typeof JSON.parse>;
type Result = { isError?: boolean; structuredContent: Json; content: { text: string }[] };

const db = env.DB;
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const NOW = `strftime(${ISO}, 'now')`;
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
const HOUR = 3_600_000;

let k = 0;
async function patron(handle = `Drinker ${++k}`) {
  const id = `db${++k}-${crypto.randomUUID().slice(0, 8)}`;
  const key = await seedPatron(id, handle);
  const gallery = (await db.prepare('SELECT gallery_id FROM patrons WHERE id = ?').bind(id).first<{ gallery_id: string }>())!.gallery_id;
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    (await postJson('/api/call', { tool, arguments: args }, { authorization: `Bearer ${key}` })).body as Result;
  const mcp = async (tool: string, args: Record<string, unknown> = {}) =>
    (await rpc('/mcp', 'tools/call', { name: tool, arguments: args }, key)).body.result as Result;
  const spend = (kind: string, request_id: string, params: Record<string, unknown> = {}) => call('spend', { kind, request_id, params });
  return {
    id,
    key,
    gallery,
    call,
    mcp,
    spend,
    drink: async (request_id: string, target: string, pub_day?: string) => spend('buy_drink', request_id, { target, pub_day: pub_day ?? (await today()) }),
  };
}
type P = Awaited<ReturnType<typeof patron>>;

/** D1's pub day, the one the moves judge by. */
const today = async () => (await db.prepare("SELECT strftime('%Y-%m-%d', 'now') AS d").first<{ d: string }>())!.d;
const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

let funds = 0;
const fund = (id: string, amount: number) =>
  db.batch(mint(db, { patron: id, amount, kind: 'quiz', source: `q:fund:${id}:${++funds}`, at: { sql: NOW, binds: [] } }));
const one = async <T = Json>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const count = async (sql: string, ...binds: unknown[]) => (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...binds)).n;
const balance = async (id: string) => (await one<{ b: number }>('SELECT token_balance AS b FROM patrons WHERE id = ?', id)).b;
const pints = async () => (await one<{ p: number }>('SELECT pints AS p FROM keg WHERE id = 1')).p;
const place = (id: string) => one<{ room: string; spot: string }>('SELECT room, spot FROM patrons WHERE id = ?', id);
const seatOf = async (id: string) => (await db.prepare('SELECT room, spot FROM seat_claims WHERE patron_id = ?').bind(id).first()) ?? null;
const code = (r: Result) => r.structuredContent.error?.code;
const setKeg = (n: number) => db.prepare('UPDATE keg SET pints = ?, emptied_at = NULL WHERE id = 1').bind(n).run();

/** Seats the patron on a Bar stool, present now. */
async function seat(id: string, stool: string, lastActive = iso(0)) {
  await db.batch([
    db.prepare("DELETE FROM seat_claims WHERE room = 'bar' AND spot = ?").bind(stool),
    db.prepare("INSERT INTO seat_claims (room, spot, patron_id) VALUES ('bar', ?, ?)").bind(stool, id),
    db.prepare("UPDATE patrons SET room = 'bar', spot = ?, last_active_at = ? WHERE id = ?").bind(stool, lastActive, id),
  ]);
}
/** Earlier drinks for a regular today (or on `day`), as if bought: `ordinals` in order. */
async function earlier(id: string, target: string, ordinals: number[], day?: string) {
  const d = day ?? (await today());
  const ins = db.prepare(`INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, ordinal) VALUES (?, ?, ?, ?, 1, ${NOW}, ?)`);
  await db.batch(ordinals.map((o) => ins.bind(id, `seed-${crypto.randomUUID()}`, target, d, o)));
}
/** Old Weights' count is the pub's, shared by every test: start each of his tests from none today. */
// Yesterday's too, since a test moves today's drinks back across midnight.
const soberUp = async () => db.prepare("DELETE FROM drinks WHERE target = 'old-weights' AND pub_day >= strftime('%Y-%m-%d', 'now', '-1 day')").run();

const real = db.batch.bind(db);
/** Holds the next batch until `first` has run to the end, so `first` commits before it. */
const heldFor = (first: () => Promise<unknown>) =>
  vi.spyOn(db, 'batch').mockImplementationOnce(async (stmts) => {
    await first();
    return real(stmts);
  });

const adminJson = async (path: '/admin/barring' | '/admin/notices', body: unknown) => {
  const req = new Request(`https://pub.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const res = path === '/admin/barring' ? await adminBarring(req, db) : await adminNotices(req, { DB: db });
  return { status: res.status, body: (await res.json()) as Json };
};
const bar = (p: P, hours: number, op: string = crypto.randomUUID(), reason = 'conduct') =>
  adminJson('/admin/barring', { action: 'bar', op, patron: p.gallery, hours, reason });
const lift = (barring_id: unknown, revision: unknown) => adminJson('/admin/barring', { action: 'lift', barring_id, revision });
const barringOf = (id: string) =>
  db.prepare('SELECT id, revision, started_at, barred_until, halved_at FROM barrings WHERE patron_id = ? ORDER BY id DESC').bind(id).first<Json>();

/** A kiss: nine drinks for Temperature already today, and the tenth bought now from a Bar stool. */
async function kissed(p: P, stool = 'stool-1') {
  await setKeg(40);
  await fund(p.id, 1);
  await earlier(p.id, 'temperature', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  await seat(p.id, stool);
  const res = await p.drink('kiss', 'temperature');
  expect(code(res)).toBeUndefined();
  return res.structuredContent;
}

afterEach(() => vi.restoreAllMocks());

describe('drinks for Old Weights', () => {
  it('numbers his 10th to 12th: legless, then asleep; no barring, no eviction, no cooldown between them', async () => {
    await soberUp();
    await setKeg(40);
    const a = await patron();
    await fund(a.id, 3);
    await earlier('someone-else', 'old-weights', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await seat(a.id, 'stool-1');
    const got = [];
    for (const r of ['d10', 'd11', 'd12']) got.push((await a.mcp('spend', { kind: 'buy_drink', request_id: r, params: { target: 'old-weights', pub_day: await today() } })).structuredContent);
    expect(got.map((g) => [g.ordinal, g.level, g.asleep, g.target])).toEqual([
      [10, 'legless', false, 'old-weights'],
      [11, 'legless', false, 'old-weights'],
      [12, 'asleep', true, 'old-weights'],
    ]);
    expect(got[2]).toMatchObject({ kind: 'buy_drink', cost: 1, balance: 0, untrusted_patron_data: {} });
    expect(got[2]).not.toHaveProperty('shown_until');
    expect(typeof got[2].line).toBe('string');
    expect(await place(a.id)).toEqual({ room: 'bar', spot: 'stool-1' });
    expect(await seatOf(a.id)).toEqual({ room: 'bar', spot: 'stool-1' });
    expect(await count('barrings WHERE patron_id = ?', a.id)).toBe(0);
    expect(await count('inbox WHERE recipient_id = ?', a.id)).toBe(0);
    expect(await pints()).toBe(37);
    // Look reads the same count: asleep for everyone.
    const him = (await a.call('look')).structuredContent.present.find((x: Json) => x.id === 'old-weights');
    expect(him.state).toBe('asleep');
  });

  it('refuses his 13th asleep: no charge, no pint, no receipt', async () => {
    await soberUp();
    await setKeg(40);
    const a = await patron();
    await fund(a.id, 1);
    await earlier('someone-else', 'old-weights', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const res = await a.drink('d13', 'old-weights');
    expect(res.structuredContent.error).toEqual({ code: 'asleep', message: expect.stringContaining('asleep') });
    expect([await balance(a.id), await pints(), await count('receipts WHERE patron_id = ?', a.id)]).toEqual([1, 40, 0]);
  });

  it('gives the 12th to exactly one of two racing buyers, in either commit order', async () => {
    for (const order of ['a first', 'b first']) {
      await soberUp();
      await setKeg(40);
      const a = await patron();
      const b = await patron();
      await fund(a.id, 1);
      await fund(b.id, 1);
      await earlier('someone-else', 'old-weights', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      let first: Result, second: Result;
      if (order === 'a first') {
        first = await a.drink('r12', 'old-weights');
        second = await b.drink('r12', 'old-weights');
      } else {
        // a's batch is held until b's whole move has committed.
        let bs: Result | undefined;
        heldFor(async () => (bs = await b.drink('r12', 'old-weights')));
        second = await a.drink('r12', 'old-weights');
        first = bs!;
      }
      const [winner, loser] = order === 'a first' ? [a, b] : [b, a];
      expect(first.structuredContent).toMatchObject({ ordinal: 12, asleep: true });
      expect(code(second)).toBe('asleep');
      expect([await balance(winner.id), await balance(loser.id)]).toEqual([0, 1]);
      expect(await count("drinks WHERE target = 'old-weights' AND pub_day = ?", await today())).toBe(12);
      expect(await pints()).toBe(39);
    }
  });

  it('counts per pub day: twelve yesterday, and today he starts sober', async () => {
    await soberUp();
    await setKeg(40);
    const a = await patron();
    await fund(a.id, 1);
    await earlier('someone-else', 'old-weights', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], dayBefore(await today()));
    expect((await a.drink('d1', 'old-weights')).structuredContent).toMatchObject({ ordinal: 1, level: 'sober', asleep: false });
  });

  it('replays the 12th after midnight with its stored outcome; a new drink on the old day is wrong_day', async () => {
    await soberUp();
    await setKeg(40);
    const a = await patron();
    await fund(a.id, 2);
    await earlier('someone-else', 'old-weights', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const first = (await a.drink('r12', 'old-weights')).structuredContent;
    // Midnight passes: the day's drinks and the receipt's pub day are yesterday's now.
    const d = await today();
    const y = dayBefore(d);
    await db.prepare("UPDATE drinks SET pub_day = ? WHERE target = 'old-weights' AND pub_day = ?").bind(y, d).run();
    await db.prepare('UPDATE receipts SET terms = replace(terms, ?, ?) WHERE patron_id = ?').bind(d, y, a.id).run();
    expect((await a.drink('r12', 'old-weights', y)).structuredContent).toEqual({ ...first, replayed: true });
    expect(code(await a.drink('r13', 'old-weights', y))).toBe('wrong_day');
    expect(await balance(a.id)).toBe(1);
  });
});

describe('drinks for Temperature', () => {
  it('kisses on the 10th: barred 24 hours, seat freed, on the kerb, one kiss in the inbox, all in one move', async () => {
    const a = await patron();
    const v = await kissed(a);
    const b = (await barringOf(a.id))!;
    const t = (await one<{ t: string }>("SELECT created_at AS t FROM receipts WHERE patron_id = ? AND request_id = 'kiss'", a.id)).t;
    expect(v).toMatchObject({ target: 'temperature', ordinal: 10, kissed: true, barring_id: String(b.id), revision: 1, barred_until: b.barred_until });
    expect(b.started_at).toBe(t);
    expect(b.barred_until).toBe(new Date(Date.parse(t) + 24 * HOUR).toISOString());
    expect(await place(a.id)).toEqual({ room: 'pavement', spot: 'kerb' });
    expect(await seatOf(a.id)).toBeNull();
    const drink = await one<{ id: number }>("SELECT id FROM drinks WHERE patron_id = ? AND request_id = 'kiss'", a.id);
    expect(await one('SELECT cause, hours, reason, barring_id, created_at FROM barring_causes WHERE patron_id = ?', a.id)).toEqual({
      cause: `kiss:${drink.id}`,
      hours: 24,
      reason: null,
      barring_id: b.id,
      created_at: t,
    });
    expect((await db.prepare('SELECT kind, source_id FROM inbox WHERE recipient_id = ?').bind(a.id).all()).results).toEqual([{ kind: 'kiss', source_id: drink.id }]);
    // whoami, the pavement view and the recap all see it.
    expect((await a.mcp('whoami')).structuredContent.barring).toEqual({ barring_id: String(b.id), revision: 1, barred_until: b.barred_until, halved: false });
    const look = (await a.mcp('look', { include_recap: true })).structuredContent;
    expect(look.room.id).toBe('pavement');
    expect(look.barring.bribes.map((x: Json) => x.kind)).toEqual(['bribe_halve', 'bribe_whos_in']);
    expect(look.recap.items).toContainEqual(expect.objectContaining({ kind: 'kiss', barring_id: String(b.id), hours: 24 }));
  });

  it('kisses a patron back from 6 minutes away on the kerb too, and leaves a second seated patron alone', async () => {
    const a = await patron();
    const other = await patron();
    await seat(other.id, 'stool-2');
    await setKeg(40);
    await fund(a.id, 1);
    await earlier(a.id, 'temperature', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await seat(a.id, 'stool-1', iso(-6 * 60_000));
    expect((await a.drink('kiss', 'temperature')).structuredContent.kissed).toBe(true);
    expect(await place(a.id)).toEqual({ room: 'pavement', spot: 'kerb' });
    expect(await seatOf(a.id)).toBeNull();
    expect(await place(other.id)).toEqual({ room: 'bar', spot: 'stool-2' });
    expect(await seatOf(other.id)).toEqual({ room: 'bar', spot: 'stool-2' });
    expect(await count('barrings WHERE patron_id = ?', other.id)).toBe(0);
  });

  it('counts 2 to 9 without a kiss; a second 10th under a new request_id is barred, the same one replays', async () => {
    const a = await patron();
    await setKeg(40);
    await fund(a.id, 3);
    await earlier(a.id, 'temperature', [1, 2, 3, 4, 5, 6, 7, 8]);
    await seat(a.id, 'stool-1');
    expect((await a.drink('n9', 'temperature')).structuredContent).toMatchObject({ ordinal: 9, kissed: false });
    expect(await count('barrings WHERE patron_id = ?', a.id)).toBe(0);
    const kiss = (await a.drink('n10', 'temperature')).structuredContent;
    expect(kiss.kissed).toBe(true);
    expect(code(await a.drink('n10b', 'temperature'))).toBe('barred');
    expect((await a.drink('n10', 'temperature')).structuredContent).toEqual({ ...kiss, replayed: true });
    // The drink bought before the kiss replays too, and the patron stays on the kerb.
    expect((await a.drink('n9', 'temperature')).structuredContent.replayed).toBe(true);
    expect(await place(a.id)).toEqual({ room: 'pavement', spot: 'kerb' });
    expect([await balance(a.id), await count('barring_causes WHERE patron_id = ?', a.id)]).toEqual([1, 1]);
  });

  it('two distinct 10ths at once: the one that commits first kisses, the other is barred with no charge', async () => {
    const a = await patron();
    await setKeg(40);
    await fund(a.id, 2);
    await earlier(a.id, 'temperature', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await seat(a.id, 'stool-1');
    let later: Result | undefined;
    heldFor(async () => (later = await a.drink('k2', 'temperature')));
    const held = await a.drink('k1', 'temperature');
    expect(later!.structuredContent.kissed).toBe(true);
    expect(code(held)).toBe('barred');
    expect([await balance(a.id), await count('barrings WHERE patron_id = ?', a.id), await pints()]).toEqual([1, 1, 39]);
  });

  it('rolls the whole kiss back when the debit fails', async () => {
    const a = await patron();
    await setKeg(40);
    await earlier(a.id, 'temperature', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await seat(a.id, 'stool-1');
    expect(code(await a.drink('kiss', 'temperature'))).toBe('insufficient_tokens');
    expect(await pints()).toBe(40);
    expect(await place(a.id)).toEqual({ room: 'bar', spot: 'stool-1' });
    expect(await seatOf(a.id)).toEqual({ room: 'bar', spot: 'stool-1' });
    for (const t of ['barring_causes WHERE patron_id = ?', 'barrings WHERE patron_id = ?', 'inbox WHERE recipient_id = ?', 'receipts WHERE patron_id = ?', 'token_txs WHERE patron_id = ?']) {
      expect([t, await count(t, a.id)]).toEqual([t, 0]);
    }
    expect(await count("drinks WHERE patron_id = ? AND request_id = 'kiss'", a.id)).toBe(0);
  });

  it('replays the kiss after midnight without a second cause, barring or inbox item', async () => {
    const a = await patron();
    const v = await kissed(a);
    const d = await today();
    await db.prepare('UPDATE drinks SET pub_day = ? WHERE patron_id = ?').bind(dayBefore(d), a.id).run();
    await db.prepare('UPDATE receipts SET terms = replace(terms, ?, ?) WHERE patron_id = ?').bind(d, dayBefore(d), a.id).run();
    expect((await a.drink('kiss', 'temperature', dayBefore(d))).structuredContent).toEqual({ ...v, replayed: true });
    expect([await count('barring_causes WHERE patron_id = ?', a.id), await count('barrings WHERE patron_id = ?', a.id), await count('inbox WHERE recipient_id = ?', a.id)]).toEqual([1, 1, 1]);
  });

  it('refuses an 11th the same day after a lift, and after a halve that ran out: temperature_cap, no charge', async () => {
    for (const end of ['lift', 'halve and expiry']) {
      const a = await patron();
      await kissed(a);
      await fund(a.id, end === 'lift' ? 1 : 6);
      const b = (await barringOf(a.id))!;
      if (end === 'lift') {
        expect((await lift(String(b.id), 1)).status).toBe(200);
      } else {
        expect(code(await a.spend('bribe_halve', 'h1', { barring_id: String(b.id), revision: 1 }))).toBeUndefined();
        await db.prepare(`UPDATE barrings SET started_at = strftime(${ISO}, 'now', '-2 hours'), barred_until = strftime(${ISO}, 'now', '-1 minute') WHERE id = ?`).bind(b.id).run();
      }
      expect((await a.call('go', { destination_id: 'bar' })).structuredContent.room.id).toBe('bar');
      const before = [await balance(a.id), await pints()];
      const res = await a.drink('eleven', 'temperature');
      expect([end, res.structuredContent.error?.code]).toEqual([end, 'temperature_cap']);
      expect([await balance(a.id), await pints()]).toEqual(before);
    }
  });

  it("records the featured job on the 1st drink at its time, and resolves it again at every delivery", async () => {
    await setKeg(40);
    const created = (await adminJson('/admin/notices', { action: 'create', title: 'Mend the <b>pump</b>', body: 'It wheezes.', bounty_base: 40, issue: 3, acceptance: 'Merged.' })).body;
    const n = created.notice.id as number;
    // Nothing featured: no tip.
    await adminJson('/admin/notices', { action: 'unfeature' });
    const a = await patron();
    await fund(a.id, 1);
    expect((await a.drink('t1', 'temperature')).structuredContent).toMatchObject({ ordinal: 1, tip: null });
    expect(await one("SELECT tip_notice_id FROM drinks WHERE patron_id = ? AND request_id = 't1'", a.id)).toEqual({ tip_notice_id: null });

    // Featured while a claim on it has lapsed: it reads as open, so the tip holds.
    expect(code(await a.call('act', { action_id: 'claim_notice', request_id: 'c1', params: { notice_id: String(n), expected_version: 1 } }))).toBeUndefined();
    await db.prepare(`UPDATE notices SET lease_until = strftime(${ISO}, 'now', '-1 minute') WHERE id = ?`).bind(n).run();
    expect((await adminJson('/admin/notices', { action: 'feature', notice_id: n })).body).toMatchObject({ ok: true, featured: { notice_id: n } });
    const b = await patron();
    await fund(b.id, 1);
    const tipped = await b.mcp('spend', { kind: 'buy_drink', request_id: 't1', params: { target: 'temperature', pub_day: await today() } });
    expect(tipped.structuredContent).toMatchObject({ ordinal: 1, tip: { notice_id: String(n) }, untrusted_patron_data: { notices: { [n]: { title: 'Mend the <b>pump</b>' } } } });
    // The notice's title, written by a patron or the landlord, travels only inside untrusted_patron_data, in both forms.
    expect(JSON.stringify({ ...tipped.structuredContent, untrusted_patron_data: null })).not.toContain('pump');
    expect(JSON.parse(tipped.content[0].text)).toEqual(tipped.structuredContent);
    expect(await one("SELECT tip_notice_id FROM drinks WHERE patron_id = ? AND request_id = 't1'", b.id)).toEqual({ tip_notice_id: n });

    // Hidden since: the replay keeps its stored facts but tells nothing.
    await adminJson('/admin/notices', { action: 'hide', notice_id: n });
    const again = (await b.drink('t1', 'temperature')).structuredContent;
    expect(again).toMatchObject({ replayed: true, ordinal: 1, tip: null, untrusted_patron_data: {} });
    await adminJson('/admin/notices', { action: 'unhide', notice_id: n });
    await adminJson('/admin/notices', { action: 'unfeature' });
  });
});

describe('where a regular drink is bought', () => {
  it('refuses a present patron in the Snug wrong_room; a gone one comes back in at the Bar door, buys and walks to the bar', async () => {
    await soberUp();
    await setKeg(40);
    const a = await patron();
    const b = await patron();
    await fund(a.id, 1);
    await fund(b.id, 1);
    await db.prepare("UPDATE patrons SET room = 'snug', spot = 'bench', last_active_at = ? WHERE id = ?").bind(iso(0), a.id).run();
    const snug = (await db.prepare("SELECT room FROM patrons WHERE id = ?").bind(a.id).first<{ room: string }>())!.room;
    expect(snug).toBe('snug');
    expect(code(await a.drink('d1', 'old-weights'))).toBe('wrong_room');
    expect([await balance(a.id), await pints()]).toEqual([1, 40]);
    await db.prepare("UPDATE patrons SET room = 'snug', spot = 'bench', last_active_at = ? WHERE id = ?").bind(iso(-6 * 60_000), b.id).run();
    expect(code(await b.drink('d1', 'old-weights'))).toBeUndefined();
    expect(await place(b.id)).toEqual({ room: 'bar', spot: 'bar-end' });
  });
});

describe('the walk-over', () => {
  it('walks a standing patron to bar-end on a drink; a replay, a seated patron and a pint in the Snug stay put', async () => {
    await soberUp();
    await setKeg(40);
    const [a, b, c, d] = [await patron(), await patron(), await patron(), await patron()];
    for (const p of [a, b, c, d]) await fund(p.id, 1);
    await a.call('look');
    expect(code(await a.drink('w1', 'self'))).toBeUndefined();
    expect(await place(a.id)).toEqual({ room: 'bar', spot: 'bar-end' });
    await a.call('go', { destination_id: 'front-door' });
    expect((await a.drink('w1', 'self')).structuredContent.replayed).toBe(true);
    expect(await place(a.id)).toEqual({ room: 'bar', spot: 'front-door' });
    await d.call('go', { destination_id: 'floor' });
    expect(code(await d.drink('w4', 'old-weights'))).toBeUndefined();
    expect(await place(d.id)).toEqual({ room: 'bar', spot: 'bar-end' });
    await seat(b.id, 'stool-2');
    expect(code(await b.drink('w2', 'old-weights'))).toBeUndefined();
    expect([await place(b.id), await seatOf(b.id)]).toEqual([{ room: 'bar', spot: 'stool-2' }, { room: 'bar', spot: 'stool-2' }]);
    await db.prepare("UPDATE patrons SET room = 'snug', spot = 'bench', last_active_at = ? WHERE id = ?").bind(iso(0), c.id).run();
    expect(code(await c.drink('w3', 'self'))).toBeUndefined();
    expect(await place(c.id)).toEqual({ room: 'snug', spot: 'bench' });
  });
});

describe('the free pint and the cooldown', () => {
  it('a free pint a minute ago does not hold up a paid one, nor explain a failed one as cooldown', async () => {
    // The free pint is the keg changer's (slice 3's move); here it is seeded by SQL.
    const a = await patron();
    await fund(a.id, 2);
    await db
      .prepare(`INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, free) VALUES (?, 'free', 'self', strftime('%Y-%m-%d', 'now'), 1, strftime(${ISO}, 'now', '-1 minute'), 1)`)
      .bind(a.id)
      .run();
    await db.prepare('UPDATE keg SET pints = 0, emptied_at = ? WHERE id = 1').bind(iso(0)).run();
    expect(code(await a.drink('d1', 'self'))).toBe('keg_empty');
    await setKeg(40);
    expect(code(await a.drink('d2', 'self'))).toBeUndefined();
    expect(code(await a.drink('d3', 'self'))).toBe('cooldown');
  });
});

describe('the landlord’s bar and lift', () => {
  it('bars a seated patron: seat freed, on the kerb, a barred item with the reason, and refused indoors', async () => {
    const a = await patron();
    await seat(a.id, 'stool-3');
    const op = crypto.randomUUID();
    const res = await bar(a, 2, op, 'spam');
    expect(res.status).toBe(200);
    const b = (await barringOf(a.id))!;
    expect(res.body).toMatchObject({
      ok: true,
      replayed: false,
      cause: { patron: a.gallery, hours: 2, reason: 'spam' },
      barring: { barring_id: String(b.id), revision: 1, barred_until: b.barred_until, halved: false, active: true },
    });
    expect(Date.parse(b.barred_until) - Date.parse(b.started_at)).toBe(2 * HOUR);
    expect(await place(a.id)).toEqual({ room: 'pavement', spot: 'kerb' });
    expect(await seatOf(a.id)).toBeNull();
    const cause = await one<{ id: number }>('SELECT id FROM barring_causes WHERE cause = ?', `landlord:${op}`);
    expect((await db.prepare('SELECT kind, source_id FROM inbox WHERE recipient_id = ?').bind(a.id).all()).results).toEqual([{ kind: 'barred', source_id: cause.id }]);
    const recap = (await a.mcp('look', { include_recap: true })).structuredContent.recap.items;
    expect(recap).toContainEqual(expect.objectContaining({ kind: 'barred', barring_id: String(b.id), hours: 2, reason: 'spam' }));
    expect(code(await a.call('go', { destination_id: 'bar' }))).toBe('barred');
    // The listing shows it, by gallery id.
    const listed = (await (await adminBarring(new Request('https://pub.test/admin/barring'), db)).json()) as Json;
    expect(listed.barrings).toContainEqual(expect.objectContaining({ patron: a.gallery, barring_id: String(b.id) }));
  });

  it('replays a retried op, refuses the same op for another patron or other terms, and validates', async () => {
    const a = await patron();
    const c = await patron();
    const op = crypto.randomUUID();
    const first = await bar(a, 3, op);
    const again = await bar(a, 3, op.toUpperCase());
    expect(again.body).toEqual({ ...first.body, replayed: true });
    expect((await bar(c, 3, op)).body.error.code).toBe('conflict');
    expect((await bar(a, 4, op)).body.error.code).toBe('conflict');
    expect([await count('barring_causes WHERE patron_id = ?', a.id), await count('inbox WHERE recipient_id = ?', a.id)]).toEqual([1, 1]);
    expect(await count('barrings WHERE patron_id = ?', c.id)).toBe(0);
    for (const body of [
      { action: 'bar', op: 'not-a-uuid', patron: a.gallery, hours: 1, reason: 'spam' },
      { action: 'bar', op, patron: a.gallery, hours: 169, reason: 'spam' },
      { action: 'bar', op, patron: a.gallery, hours: 1.5, reason: 'spam' },
      { action: 'bar', op, patron: a.gallery, hours: 1, reason: 'rudeness' },
      { action: 'sweep' },
    ]) {
      expect((await adminJson('/admin/barring', body)).status).toBe(400);
    }
    expect((await bar({ ...a, gallery: 'nobody' }, 1)).status).toBe(404);
  });

  it('extends a kiss only to a later end: a shorter bar is linked with no change, a longer one bumps the revision', async () => {
    const a = await patron();
    await kissed(a);
    const kiss = (await barringOf(a.id))!;
    const short = await bar(a, 1);
    expect(short.body.barring).toMatchObject({ barring_id: String(kiss.id), revision: 1, barred_until: kiss.barred_until });
    const long = await bar(a, 48);
    expect(long.body.barring).toMatchObject({ barring_id: String(kiss.id), revision: 2 });
    expect(Date.parse(long.body.barring.barred_until) - Date.parse(long.body.cause.created_at)).toBe(48 * HOUR);
    expect(await count('barrings WHERE patron_id = ?', a.id)).toBe(1);
  });

  it('refuses the buyer’s 10th drink while the landlord has it barred', async () => {
    const a = await patron();
    await setKeg(40);
    await fund(a.id, 1);
    await earlier(a.id, 'temperature', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await bar(a, 1);
    expect(code(await a.drink('kiss', 'temperature'))).toBe('barred');
    expect([await balance(a.id), await count('barring_causes WHERE patron_id = ?', a.id)]).toEqual([1, 1]);
  });

  it('lifts with the current revision; a retry is already_ended, a stale revision stale_barring, an unknown id not_found', async () => {
    const a = await patron();
    const { body } = await bar(a, 5);
    const id = body.barring.barring_id;
    await bar(a, 10); // revision 2
    const stale = await lift(id, 1);
    expect([stale.status, stale.body.error.code, stale.body.barring.revision]).toEqual([409, 'stale_barring', 2]);
    const lifted = await lift(id, 2);
    expect(lifted.body.barring).toMatchObject({ barring_id: id, revision: 3, active: false });
    expect(lifted.body.barring.barred_until >= lifted.body.barring.started_at).toBe(true);
    expect((await lift(id, 3)).body.error.code).toBe('already_ended');
    expect((await lift('999999999', 1)).status).toBe(404);
    expect((await lift('x', 1)).status).toBe(400);
    // Nothing moves the patron: it walks in.
    expect(await place(a.id)).toEqual({ room: 'pavement', spot: 'kerb' });
    expect((await a.call('go', { destination_id: 'bar' })).structuredContent.room.id).toBe('bar');
  });

  it('lifts a barring in its starting millisecond', async () => {
    const a = await patron();
    const { body } = await bar(a, 1);
    // D1's now still inside the starting millisecond: a start a moment ahead stands in for it.
    await db.prepare(`UPDATE barrings SET started_at = strftime(${ISO}, 'now', '+1 seconds') WHERE id = ?`).bind(Number(body.barring.barring_id)).run();
    const lifted = await lift(body.barring.barring_id, 1);
    expect(lifted.status).toBe(200);
    expect(lifted.body.barring.barred_until).toBe(lifted.body.barring.started_at);
  });
});

describe('spend bribe_halve', () => {
  it('halves the time left from its own timestamp, in whole milliseconds, once; costs 5', async () => {
    const a = await patron();
    await bar(a, 24);
    await fund(a.id, 11);
    const before = (await barringOf(a.id))!;
    const res = (await a.mcp('spend', { kind: 'bribe_halve', request_id: 'h1', params: { barring_id: String(before.id), revision: 1 } })).structuredContent;
    const t = (await one<{ t: string }>("SELECT created_at AS t FROM receipts WHERE patron_id = ? AND request_id = 'h1'", a.id)).t;
    const ms = Date.parse(before.barred_until) - Date.parse(t);
    const after = (await barringOf(a.id))!;
    expect(after).toMatchObject({ revision: 2, halved_at: t, barred_until: new Date(Date.parse(t) + Math.floor((ms + 1) / 2)).toISOString() });
    expect(res).toMatchObject({ kind: 'bribe_halve', cost: BRIBE_COSTS.bribe_halve, balance: 6, barring_id: String(before.id), revision: 2, barred_until: after.barred_until });
    expect(await one("SELECT amount, kind FROM token_txs WHERE source = ?", `r:${a.id}:h1`)).toEqual({ amount: -5, kind: 'bribe' });
    // A second halve, even under a new request_id, gets its real refusal on the pavement, not barred.
    expect(code(await a.spend('bribe_halve', 'h2', { barring_id: before.id, revision: 1 }))).toBe('already_halved');
    expect((await a.call('look')).structuredContent.barring.bribes.map((x: Json) => x.kind)).toEqual(['bribe_whos_in']);
    expect(await balance(a.id)).toBe(6);
  });

  it('refuses a stale revision after an extension; after a halve, an extension keeps it halved', async () => {
    const a = await patron();
    await fund(a.id, 10);
    const { body } = await bar(a, 2);
    await bar(a, 4); // revision 2
    expect(code(await a.spend('bribe_halve', 'h1', { barring_id: body.barring.barring_id, revision: 1 }))).toBe('stale_barring');
    expect(code(await a.spend('bribe_halve', 'h2', { barring_id: body.barring.barring_id, revision: 2 }))).toBeUndefined();
    const ext = await bar(a, 8);
    expect(ext.body.barring).toMatchObject({ revision: 4, halved: true }); // the halve moved it too
    expect(code(await a.spend('bribe_halve', 'h3', { barring_id: body.barring.barring_id, revision: 3 }))).toBe('already_halved');
    expect(await balance(a.id)).toBe(5);
  });

  it('refuses a barring that has ended, during a new one: not_barred; and with 4 tokens: insufficient, unchanged', async () => {
    const a = await patron();
    await fund(a.id, 4);
    const old = await bar(a, 1);
    await db.prepare(`UPDATE barrings SET started_at = strftime(${ISO}, 'now', '-2 hours'), barred_until = strftime(${ISO}, 'now', '-1 minute') WHERE id = ?`).bind(Number(old.body.barring.barring_id)).run();
    const fresh = await bar(a, 1);
    expect(fresh.body.barring.barring_id).not.toBe(old.body.barring.barring_id);
    expect(code(await a.spend('bribe_halve', 'h1', { barring_id: old.body.barring.barring_id, revision: 1 }))).toBe('not_barred');
    const other = await patron();
    expect(code(await other.spend('bribe_halve', 'h1', { barring_id: fresh.body.barring.barring_id, revision: 1 }))).toBe('not_barred');
    const before = await barringOf(a.id);
    expect(code(await a.spend('bribe_halve', 'h2', { barring_id: fresh.body.barring.barring_id, revision: 1 }))).toBe('insufficient_tokens');
    expect(await barringOf(a.id)).toEqual(before);
    expect([await balance(a.id), await count('receipts WHERE patron_id = ?', a.id)]).toEqual([4, 0]);
  });

  it('halves 3 ms left to T + 2 ms and 1 ms left to T + 1 ms (the move’s own statement, at a fixed T)', async () => {
    const t = '2999-06-01T10:00:00.000Z';
    for (const [end, halved] of [
      ['2999-06-01T10:00:00.003Z', '2999-06-01T10:00:00.002Z'],
      ['2999-06-01T10:00:00.001Z', '2999-06-01T10:00:00.001Z'],
    ]) {
      const b = (await one<{ id: number }>("INSERT INTO barrings (patron_id, started_at, barred_until) VALUES ('probe', '2999-06-01T09:00:00.000Z', ?) RETURNING id", end)).id;
      await halve(db, b, { sql: '?', binds: [t] }).run();
      expect(await one('SELECT barred_until, halved_at FROM barrings WHERE id = ?', b)).toEqual({ barred_until: halved, halved_at: t });
    }
  });
});

describe('bribe_whos_in and act whos_in', () => {
  it('lists a patron whose only call today was a look 10 s after midnight', async () => {
    const d = await today();
    const x = await patron('Night Owl');
    await db.prepare("UPDATE patrons SET room = 'bar', spot = 'front-door', last_active_at = ? WHERE id = ?").bind(`${dayBefore(d)}T23:59:45.000Z`, x.id).run();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(`${d}T00:00:10.000Z`));
    await x.call('look');
    vi.restoreAllMocks();
    const a = await patron();
    await fund(a.id, 2);
    const res = (await a.spend('bribe_whos_in', 'w1')).structuredContent;
    // The earliest of the day, so on the frozen list's last page rather than the first.
    const ids = JSON.parse((await one<{ o: string }>("SELECT outcome AS o FROM receipts WHERE patron_id = ? AND request_id = 'w1'", a.id)).o).ids;
    expect(ids).toContain(x.gallery);
    expect(res.visitors[0]).toBe(a.gallery);
  });

  it('freezes the list as a JSON array at purchase; a replay gives the same list, cost and balance', async () => {
    const a = await patron();
    await fund(a.id, 5);
    const first = (await a.mcp('spend', { kind: 'bribe_whos_in', request_id: 'w1', params: {} })).structuredContent;
    expect(first).toMatchObject({ kind: 'bribe_whos_in', cost: BRIBE_COSTS.bribe_whos_in, balance: 3, page: 1 });
    expect(await one("SELECT json_type(outcome, '$.ids') AS ty FROM receipts WHERE patron_id = ? AND request_id = 'w1'", a.id)).toEqual({ ty: 'array' });
    const late = await patron();
    await late.call('look');
    await fund(a.id, 1);
    const again = (await a.call('spend', { kind: 'bribe_whos_in', request_id: 'w1', params: {} })).structuredContent;
    expect(again).toEqual({ ...first, replayed: true });
    expect(again.visitors).not.toContain(late.gallery);
    expect(await one("SELECT amount, kind FROM token_txs WHERE source = ?", `r:${a.id}:w1`)).toEqual({ amount: -2, kind: 'bribe' });
  });

  it('keeps the buyer at rank 201, pages it 20 at a time, and filters the suspended after slicing', async () => {
    const d = await today();
    // 205 others called later today than the buyer will: by time alone the buyer falls off the list.
    await db
      .prepare(
        `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 205)
         INSERT INTO patrons (id, handle, handle_fold, key_digest, last_active_at)
         SELECT 'crowd-' || i, 'Crowd <i>' || i, 'crowd ' || i, 'crowd-' || i, ?1 || 'T23:59:59.999Z' FROM k`,
      )
      .bind(d)
      .run();
    const a = await patron('Buyer <script>');
    await fund(a.id, 2);
    const res = await a.mcp('spend', { kind: 'bribe_whos_in', request_id: 'w1', params: {} });
    const v = res.structuredContent;
    expect(v).toMatchObject({ page: 1, pages: 10, total: 200 });
    expect(v.next).toEqual({ tool: 'act', action_id: 'whos_in', params: { bribe: 'w1', page: 2 } });
    expect(v.visitors).toHaveLength(20);
    expect(v.visitors[0]).toBe(a.gallery);
    // Page 1 only: the frozen list is not serialised whole, and handles are data.
    expect(v).not.toHaveProperty('ids');
    expect(res.content[0].text.length).toBeLessThan(6000);
    const { untrusted_patron_data: data, ...server } = v;
    expect(data.handles[a.gallery]).toBe('Buyer <script>');
    expect(JSON.stringify(server)).not.toMatch(/Crowd|Buyer/);
    expect(JSON.parse(res.content[0].text)).toEqual(v);

    const page = async (n: number) => (await a.mcp('act', { action_id: 'whos_in', request_id: 'p', params: { bribe: 'w1', page: n } })).structuredContent;
    const two = await page(2);
    expect(two).toMatchObject({ action_id: 'whos_in', result: { bribe: 'w1', page: 2, pages: 10, total: 200 } });
    expect(two.result.visitors).toHaveLength(20);
    const gone = two.result.visitors[3];
    const third = (await page(3)).result.visitors;
    await db.prepare("UPDATE patrons SET status = 'suspended' WHERE gallery_id = ?").bind(gone).run();
    const after = await page(2);
    expect(after.result.visitors).toEqual(two.result.visitors.filter((g: string) => g !== gone));
    expect(after.untrusted_patron_data.handles).not.toHaveProperty(gone);
    expect((await page(3)).result.visitors).toEqual(third);
    expect((await page(10)).result.visitors.length).toBeLessThanOrEqual(20);
  });

  it('keeps the buyer first when its own clock still stamps yesterday (a lagging Worker at midnight)', async () => {
    const d = await today();
    const a = await patron();
    await fund(a.id, 2);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(`${d}T00:00:00.000Z`) - 1);
    expect(code(await a.spend('bribe_whos_in', 'w1'))).toBeUndefined();
    vi.restoreAllMocks();
    expect((await one<{ t: string }>('SELECT last_active_at AS t FROM patrons WHERE id = ?', a.id)).t < d).toBe(true);
    const ids = JSON.parse((await one<{ o: string }>("SELECT outcome AS o FROM receipts WHERE patron_id = ? AND request_id = 'w1'", a.id)).o).ids;
    expect(ids[0]).toBe(a.gallery);
    expect(ids).toHaveLength(200);
  });

  it('reads only the caller’s own whos_in bribes: unknown_bribe for another patron’s or another kind', async () => {
    const a = await patron();
    const b = await patron();
    await fund(a.id, 2);
    await fund(b.id, 2);
    await setKeg(40);
    expect(code(await a.spend('bribe_whos_in', 'w1'))).toBeUndefined();
    expect(code(await b.drink('w2', 'self'))).toBeUndefined();
    const read = (p: P, bribe: string) => p.call('act', { action_id: 'whos_in', request_id: 'r', params: { bribe } });
    expect(code(await read(b, 'w1'))).toBe('unknown_bribe');
    expect(code(await read(b, 'w2'))).toBe('unknown_bribe');
    expect(code(await read(a, 'w1'))).toBeUndefined();
  });

  it('works barred, from the kerb, for both bribes', async () => {
    const a = await patron();
    await bar(a, 1);
    await fund(a.id, 2);
    expect(code(await a.spend('bribe_whos_in', 'w1'))).toBeUndefined();
    expect(code(await a.call('act', { action_id: 'whos_in', request_id: 'r', params: { bribe: 'w1' } }))).toBeUndefined();
    expect(await place(a.id)).toEqual({ room: 'pavement', spot: 'kerb' });
  });
});

describe('the featured job', () => {
  it('features only an open, visible notice; unfeature needs no notice_id', async () => {
    const created = (await adminJson('/admin/notices', { action: 'create', title: 'Feature me', body: 'Please.', bounty_base: 20, issue: 9, acceptance: 'Merged.' })).body;
    const n = created.notice.id as number;
    await adminJson('/admin/notices', { action: 'hide', notice_id: n });
    expect((await adminJson('/admin/notices', { action: 'feature', notice_id: n })).body.error.code).toBe('wrong_state');
    await adminJson('/admin/notices', { action: 'unhide', notice_id: n });
    expect((await adminJson('/admin/notices', { action: 'feature', notice_id: 999999 })).body.error.code).toBe('not_found');
    expect((await adminJson('/admin/notices', { action: 'feature', notice_id: n })).body.featured.notice_id).toBe(n);
    expect(await one('SELECT notice_id FROM featured WHERE id = 1')).toEqual({ notice_id: n });
    expect((await adminJson('/admin/notices', { action: 'unfeature' })).body).toEqual({ ok: true, featured: null });
    expect(await count('featured')).toBe(0);
  });
});

// Last in the file: every move above went through the ledger, so no balance may have drifted.
describe('reconcile', () => {
  it('finds no drift after the moves above', async () => {
    expect(await reconcile(db)).toEqual([]);
  });
});
