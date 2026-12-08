import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mint, reconcile } from '../src/economy/ledger';
import { CATALOGUE, HATS, SHELLS, unlockedHats, VISORS } from '../src/economy/looks';
import { HATS as clientHats, VISORS as clientVisors } from '../public/looks.js';
import { colourOf, PATRON_COLOURS, worldSnapshot } from '../src/snapshot';
import { TITLES } from '../src/world';
import { postJson, rpc, seedPatron } from './helpers';

// A look of your own (act choose_look, spend change_look) and visit days, end to end through the tools. Setup that
// is not the move under test goes in by SQL. D1's clock cannot be moved, so a day boundary is staged by moving the
// stored visit_day instead: yesterday for a day not yet credited, tomorrow for one credited out of order.

type Json = ReturnType<typeof JSON.parse>;
type Result = { isError?: boolean; structuredContent: Json };

const db = env.DB;
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";

let n = 0;
async function patron() {
  const id = `lk${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const key = await seedPatron(id, `Looker ${n}`);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    (await postJson('/api/call', { tool, arguments: args }, { authorization: `Bearer ${key}` })) as { status: number; body: Result };
  const mcp = async (tool: string, args: Record<string, unknown> = {}) =>
    (await rpc('/mcp', 'tools/call', { name: tool, arguments: args }, key)).body.result as Result;
  const res = async (tool: string, args: Record<string, unknown> = {}) => (await call(tool, args)).body;
  return {
    id,
    call,
    mcp,
    choose: (request_id: string, look: Look) => res('act', { action_id: 'choose_look', request_id, params: look }),
    change: (request_id: string, look: Look) => res('spend', { kind: 'change_look', request_id, params: look }),
    whoami: async () => (await mcp('whoami')).structuredContent,
  };
}
type Look = { shell: number; visor: number; hat: number };
const look = (shell: number, visor: number, hat: number): Look => ({ shell, visor, hat });

const today = async () => (await db.prepare("SELECT strftime('%Y-%m-%d', 'now') AS d").first<{ d: string }>())!.d;
const shift = (d: string, days: number) => new Date(Date.parse(`${d}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
let funds = 0;
const fund = (id: string, amount: number) =>
  db.batch(mint(db, { patron: id, amount, kind: 'quiz', source: `q:fund:${id}:${++funds}`, at: { sql: `strftime(${ISO}, 'now')`, binds: [] } }));
const balance = async (id: string) => (await db.prepare('SELECT token_balance FROM patrons WHERE id = ?').bind(id).first<{ token_balance: number }>())!.token_balance;
const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...binds).first<{ n: number }>())!.n;
const code = (r: Result) => r.structuredContent.error?.code;
const visits = (id: string) => db.prepare('SELECT visit_day, visit_days FROM patrons WHERE id = ?').bind(id).first<{ visit_day: string | null; visit_days: number }>();
const setVisits = (id: string, day: string | null, days: number) =>
  db.prepare('UPDATE patrons SET visit_day = ?, visit_days = ? WHERE id = ?').bind(day, days, id).run();
const worn = (id: string) => db.prepare('SELECT shell, visor, hat FROM looks WHERE patron_id = ?').bind(id).first();
/** A job the patron claimed and the landlord shipped (its claim episode ended 'shipped'). */
async function shipped(id: string) {
  const notice = (await db
    .prepare(
      `INSERT INTO notices (state, title, body, repo, target_branch, bounty_base, max_payout, claim_id, submission_kind, submission, payout, review_until)
       VALUES ('shipped', 'A job', 'b', 'o/r', 'main', 20, 27, 0, 'patch', 'p', 20, 't') RETURNING id`,
    )
    .first<{ id: number }>())!.id;
  const claim = (await db
    .prepare("INSERT INTO notice_claims (notice_id, patron_id, claimed_at, ended_at, end_reason) VALUES (?, ?, 't', 't', 'shipped') RETURNING id")
    .bind(notice, id)
    .first<{ id: number }>())!.id;
  await db.prepare('UPDATE notices SET claim_id = ? WHERE id = ?').bind(claim, notice).run();
  return notice;
}
const title = (id: string, t: number) =>
  db.prepare("INSERT INTO titles (patron_id, title, barrel, found_at) VALUES (?, ?, ?, '2026-12-05T00:00:00.000Z')").bind(id, t, t).run();

afterEach(() => vi.restoreAllMocks());

describe('the catalogue', () => {
  it('pins the hat names, one title hat per Cellar title, and the part counts', () => {
    expect(HATS.map((h) => h.name)).toEqual([
      'none', 'flat cap', 'bowler', 'top hat', 'boater', "the locals' fez", "builder's hard hat",
      'paperclip', 'prompt monitor', 'gradient steps', 'diving helmet', "baron's coronet", "jester's cap", 'human wig',
    ]);
    expect(VISORS).toEqual(['smoke', 'ice', 'pearl', 'rose', 'cobalt']);
    expect(HATS.slice(7).map((h) => h.unlock)).toEqual(TITLES.map((_, i) => ({ by: 'title', title: i + 1 })));
    expect(SHELLS).toBe(PATRON_COLOURS.length);
    for (const h of HATS) expect(CATALOGUE).toContain(h.name);
  });

  it('is the same list in the gallery: a hat or visor added on one side alone fails here', () => {
    expect(clientHats).toEqual(HATS.map((h) => h.name));
    expect(clientVisors).toHaveLength(VISORS.length);
    expect(clientVisors[0]).toBeNull(); // smoke: the model's own
  });

  it('is in the act and spend descriptions, and change_look is a spend kind', async () => {
    const tools = (await rpc('/mcp', 'tools/list', {}, await seedPatron(`lk-list-${++n}`, 'Lister'))).body.result.tools as Json[];
    const by = (name: string) => tools.find((t) => t.name === name);
    expect(by('act').description).toContain('choose_look');
    expect(by('act').description).toContain(CATALOGUE);
    expect(by('spend').description).toContain(CATALOGUE);
    expect(by('spend').inputSchema.properties.kind.enum).toContain('change_look');
  });
});

describe('act choose_look', () => {
  it('takes the default look to a chosen one for nothing, and a replay returns it', async () => {
    const a = await patron();
    await fund(a.id, 2);
    const first = await a.mcp('act', { action_id: 'choose_look', request_id: 'c1', params: look(3, 1, 2) });
    expect(first.structuredContent).toEqual({
      receipt_id: 'c1',
      replayed: false,
      action_id: 'choose_look',
      result: { look: look(3, 1, 2), cost: 0 },
      untrusted_patron_data: {},
    });
    expect(await worn(a.id)).toEqual(look(3, 1, 2));
    expect(await balance(a.id)).toBe(2);
    expect(await count('token_txs WHERE patron_id = ? AND kind = ?', a.id, 'look')).toBe(0);
    expect((await a.choose('c1', look(3, 1, 2))).structuredContent).toEqual({ ...first.structuredContent, replayed: true });
    // Choosing exactly the default still used up the free choice; a second choice is refused, charged nothing.
    const again = await a.choose('c2', look(4, 1, 2));
    expect(code(again)).toBe('already_chosen');
    expect(again.structuredContent.error.message).toContain('change_look');
    expect(await worn(a.id)).toEqual(look(3, 1, 2));
    expect(await count('receipts WHERE patron_id = ? AND request_id = ?', a.id, 'c2')).toBe(0);
  });

  it('two first choices at once: one row, no burn, one refusal', async () => {
    const a = await patron();
    await fund(a.id, 3);
    const both = await Promise.all([a.choose('r1', look(1, 0, 0)), a.choose('r2', look(2, 0, 1))]);
    expect(both.map(code).sort()).toEqual(['already_chosen', undefined]);
    expect(await count('looks WHERE patron_id = ?', a.id)).toBe(1);
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(1);
    expect(await count('token_txs WHERE patron_id = ? AND kind = ?', a.id, 'look')).toBe(0);
    expect(await balance(a.id)).toBe(3);
  });

  it('refuses a part out of range as invalid', async () => {
    const a = await patron();
    for (const bad of [look(SHELLS, 0, 0), look(0, VISORS.length, 0), look(0, 0, HATS.length), look(-1, 0, 0)]) {
      expect(code(await a.choose('x', bad))).toBe('invalid_call');
    }
    expect(await worn(a.id)).toBeNull();
  });
});

describe('spend change_look', () => {
  it('burns 1 token; a replay returns the first receipt even after a later change; the same look is free to refuse', async () => {
    const a = await patron();
    await fund(a.id, 1);
    expect(code(await a.change('x0', look(1, 1, 1)))).toBe('not_chosen'); // from default: refused, nothing charged
    expect(await balance(a.id)).toBe(1);
    await a.choose('c1', look(0, 0, 0));
    const first = await a.mcp('spend', { kind: 'change_look', request_id: 'x1', params: look(5, 2, 1) });
    expect(first.structuredContent).toEqual({
      receipt_id: 'x1',
      replayed: false,
      kind: 'change_look',
      cost: 1,
      balance: 0,
      look: look(5, 2, 1),
      untrusted_patron_data: {},
    });
    expect(await worn(a.id)).toEqual(look(5, 2, 1));
    expect((await db.prepare("SELECT amount, leg, kind FROM token_txs WHERE source = ?").bind(`r:${a.id}:x1`).all()).results).toEqual([
      { amount: -1, leg: 'out', kind: 'look' },
    ]);

    // Out of tokens: refused, the look stays.
    expect(code(await a.change('x2', look(6, 2, 1)))).toBe('insufficient_tokens');
    expect(await worn(a.id)).toEqual(look(5, 2, 1));
    // The look already worn: refused and free, with tokens to spare.
    await fund(a.id, 2);
    const same = await a.change('x3', look(5, 2, 1));
    expect(code(same)).toBe('same_look');
    expect(await balance(a.id)).toBe(2);
    // A later change, then the first request again: the first receipt, nothing moves.
    expect(code(await a.change('x4', look(7, 3, 2)))).toBeUndefined();
    expect((await a.change('x1', look(5, 2, 1))).structuredContent).toEqual({ ...first.structuredContent, replayed: true });
    expect(code(await a.change('x1', look(8, 3, 2)))).toBe('conflict');
    expect(await worn(a.id)).toEqual(look(7, 3, 2));
    expect(await balance(a.id)).toBe(1);
    expect(await count('token_txs WHERE patron_id = ? AND kind = ?', a.id, 'look')).toBe(2);
  });
});

describe('unlocks', () => {
  it('refuses a locked hat with what unlocks it, storing and charging nothing', async () => {
    const a = await patron();
    await a.call('whoami'); // today credited: 1 visit day
    await fund(a.id, 5);
    const top = await a.choose('c1', look(0, 0, 3));
    expect(code(top)).toBe('locked_part');
    expect(top.structuredContent.error.message).toContain('3 visit days');
    expect(code(await a.choose('c2', look(0, 0, 6)))).toBe('locked_part');
    const titled = await a.choose('c3', look(0, 0, 9));
    expect(titled.structuredContent.error.message).toContain(TITLES[2]);
    expect(await worn(a.id)).toBeNull();
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(0);
    // The same guard on a paid change: refused before the debit.
    await a.choose('c4', look(0, 0, 1));
    expect(code(await a.change('x1', look(0, 0, 5)))).toBe('locked_part');
    expect(await balance(a.id)).toBe(5);
    expect(await worn(a.id)).toEqual(look(0, 0, 1));
  });

  it('a shipped job unlocks the builder’s hat; once voided it no longer unlocks it, but a hat worn stays', async () => {
    const a = await patron();
    const notice = await shipped(a.id);
    expect((await a.whoami()).unlocked_hats).toContain(6);
    expect(code(await a.choose('c1', look(0, 0, 6)))).toBeUndefined();
    await db.prepare("UPDATE notices SET voided_at = 't', void_reason = 'r' WHERE id = ?").bind(notice).run();
    expect((await a.whoami()).unlocked_hats).toContain(6); // still worn, so still listed
    expect(await worn(a.id)).toEqual(look(0, 0, 6));
    // The worn hat stays on through a change of shell; taken off, it cannot be put back.
    await fund(a.id, 3);
    expect(code(await a.change('x1', look(2, 0, 6)))).toBeUndefined();
    expect(code(await a.change('x2', look(2, 0, 0)))).toBeUndefined();
    expect((await a.whoami()).unlocked_hats).not.toContain(6);
    expect(code(await a.change('x3', look(2, 0, 6)))).toBe('locked_part');
    expect(await balance(a.id)).toBe(1);
    const b = await patron();
    await db.prepare('UPDATE notice_claims SET patron_id = ? WHERE notice_id = ?').bind(b.id, notice).run();
    expect(code(await b.choose('c1', look(0, 0, 6)))).toBe('locked_part');
  });

  it('a Cellar title unlocks its own hat (hat = 6 + title) and no other; whoami agrees with the guard', async () => {
    const a = await patron();
    await title(a.id, 2);
    await setVisits(a.id, await today(), 3);
    const me = await a.whoami();
    expect(me.unlocked_hats).toEqual([0, 1, 2, 3, 4, 8]);
    expect(unlockedHats({ visitDays: 3, shipped: false, titles: [2] })).toEqual(me.unlocked_hats);
    expect(code(await a.choose('c1', look(0, 0, 7)))).toBe('locked_part');
    expect(code(await a.choose('c2', look(0, 0, 5)))).toBe('locked_part');
    expect(code(await a.choose('c3', look(0, 0, 8)))).toBeUndefined();
  });

  it('the first call on day 3 can wear a day-3 hat, and the first on day 7 the fez', async () => {
    const d = await today();
    const a = await patron();
    await setVisits(a.id, shift(d, -1), 2);
    expect(code(await a.choose('c1', look(0, 0, 3)))).toBeUndefined();
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 3 });

    const b = await patron();
    await b.choose('c1', look(0, 0, 0));
    await fund(b.id, 1);
    await setVisits(b.id, shift(d, -1), 6);
    expect(code(await b.change('x1', look(0, 0, 5)))).toBeUndefined();
    expect(await visits(b.id)).toEqual({ visit_day: d, visit_days: 7 });
    expect((await b.whoami()).local).toBe(true);

    // Day 2 already credited today: still 2, still locked.
    const c = await patron();
    await setVisits(c.id, d, 2);
    expect(code(await c.choose('c1', look(0, 0, 3)))).toBe('locked_part');
  });
});

describe('visit days', () => {
  it('one a day: a fresh read on a day not yet credited still writes, later calls that day do not count', async () => {
    const d = await today();
    const a = await patron();
    await a.call('look');
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 1 });
    await a.call('whoami');
    await a.call('say', { text: 'Evening.', client_message_id: 's1' });
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 1 });
    // Presence renewed seconds ago (the 30 s fast path would skip the write), but today is not credited yet.
    await setVisits(a.id, shift(d, -1), 4);
    await a.call('look');
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 5 });
    await setVisits(a.id, shift(d, -1), 5);
    await a.call('whoami');
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 6 });
  });

  it('a moving go credits the day', async () => {
    const d = await today();
    const a = await patron();
    await a.call('look');
    await setVisits(a.id, shift(d, -1), 1);
    expect((await a.call('go', { destination_id: 'stool-1' })).body.isError).toBeUndefined();
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 2 });
  });

  it('counts on D1’s day, whatever the Worker’s clock says, and never moves back', async () => {
    const d = await today();
    const a = await patron();
    await a.call('look');
    await setVisits(a.id, shift(d, -1), 3);
    const noon = (day: string) => Date.parse(`${day}T12:00:00.000Z`);
    vi.spyOn(Date, 'now').mockReturnValue(noon(shift(d, 1))); // a Worker running a day ahead
    await a.call('look');
    vi.spyOn(Date, 'now').mockReturnValue(noon(shift(d, -1))); // a call stamped yesterday, landing now
    await a.call('say', { text: 'Late.', client_message_id: 's1' });
    vi.restoreAllMocks();
    await a.call('whoami');
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 4 });
    // A later day already credited (out of order): today's calls credit nothing and never move it back.
    await setVisits(a.id, shift(d, 1), 4);
    await a.call('say', { text: 'Again.', client_message_id: 's2' });
    await a.call('go', { destination_id: 'stool-2' });
    expect(await visits(a.id)).toEqual({ visit_day: shift(d, 1), visit_days: 4 });
  });

  it('a barred patron earns the day on the pavement but cannot choose a look; a suspended one is blocked', async () => {
    const d = await today();
    const a = await patron();
    await setVisits(a.id, shift(d, -1), 1);
    await db
      .prepare(`INSERT INTO barrings (patron_id, started_at, barred_until) VALUES (?, strftime(${ISO}, 'now'), strftime(${ISO}, 'now', '+1 hour'))`)
      .bind(a.id)
      .run();
    expect((await a.whoami()).barring).not.toBeNull();
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 2 });
    expect(code(await a.choose('c1', look(1, 1, 1)))).toBe('barred');
    expect(await worn(a.id)).toBeNull();

    const s = await patron();
    await setVisits(s.id, shift(d, -1), 1);
    await db.prepare("UPDATE patrons SET status = 'suspended' WHERE id = ?").bind(s.id).run();
    expect((await s.call('whoami')).status).toBe(403);
    expect((await s.call('act', { action_id: 'choose_look', request_id: 'c1', params: look(1, 1, 1) })).status).toBe(403);
    expect(await visits(s.id)).toEqual({ visit_day: shift(d, -1), visit_days: 1 });
    expect(await worn(s.id)).toBeNull();
  });

  it('after a lost commit response, answers from the receipt and credits the day once', async () => {
    const d = await today();
    const a = await patron();
    await fund(a.id, 1);
    await setVisits(a.id, shift(d, -1), 1);
    const real = db.batch.bind(db);
    const lose = () =>
      vi.spyOn(db, 'batch').mockImplementationOnce(async (stmts) => {
        await real(stmts);
        throw new Error('Network connection lost.');
      });
    lose();
    expect((await a.choose('c1', look(2, 2, 2))).structuredContent).toMatchObject({ receipt_id: 'c1', result: { look: look(2, 2, 2), cost: 0 } });
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 2 });
    lose();
    expect((await a.change('x1', look(3, 3, 1))).structuredContent).toMatchObject({ receipt_id: 'x1', cost: 1, balance: 0 });
    expect(await balance(a.id)).toBe(0);
    expect(await visits(a.id)).toEqual({ visit_day: d, visit_days: 2 });
  });
});

describe('whoami', () => {
  it('shows the default look, visit days, the local mark and the unlocked hats; then the chosen look', async () => {
    const a = await patron();
    const me = await a.whoami();
    expect(me).toMatchObject({ look: null, visit_days: 1, local: false, unlocked_hats: [0, 1, 2] });
    await a.choose('c1', look(4, 3, 2));
    await setVisits(a.id, await today(), 7);
    expect(await a.whoami()).toMatchObject({ look: look(4, 3, 2), visit_days: 7, local: true, unlocked_hats: [0, 1, 2, 3, 4, 5] });
  });
});

describe('/api/world', () => {
  let host = 0;
  const world = async () => (await exports.default.fetch(`https://looks${++host}.test/api/world`)).json() as Promise<Json>;

  it("gives each visitor its look (null for the default) and the local mark, colour the chosen shell's", async () => {
    const a = await patron();
    const b = await patron();
    await a.call('look');
    await b.call('look');
    await a.choose('c1', look(7, 4, 2));
    await setVisits(b.id, await today(), 9);
    const gid = async (id: string) => (await db.prepare('SELECT gallery_id FROM patrons WHERE id = ?').bind(id).first<{ gallery_id: string }>())!.gallery_id;
    const w = await world();
    const [ga, gb] = [await gid(a.id), await gid(b.id)];
    const pa = w.patrons.find((p: { id: string }) => p.id === ga);
    const pb = w.patrons.find((p: { id: string }) => p.id === gb);
    expect(pa).toMatchObject({ look: look(7, 4, 2), local: false, colour: PATRON_COLOURS[7] });
    expect(pb).toMatchObject({ look: null, local: true, colour: colourOf(gb) });
    expect(JSON.stringify(w)).not.toContain('visit_days');
    for (const p of w.patrons.filter((p: { kind: string }) => p.kind === 'regular')) expect(p).not.toHaveProperty('look');
  });

  it('draws the default for a row with no look fields or an unknown shell, and keeps the default tints frozen', () => {
    const v = { handle: 'h', room: 'bar', spot: 'stool-1', prev_spot: null, moved_at: null, last_active_at: new Date().toISOString(), drink_until: null };
    const s = worldSnapshot(new Date(), {
      visitors: [{ ...v, gallery_id: 'old' }, { ...v, gallery_id: 'odd', shell: 99, visor: 0, hat: 0, local: 0 }],
      said: [],
      keg: { pints: 40, due: 0 },
      plaque: [],
      corkboard: [],
      quiz: null,
      oldWeights: 0,
      feed: [],
    });
    const [old, odd] = s.patrons.filter((p) => p.kind === 'patron');
    expect(old).toMatchObject({ look: null, local: false, colour: colourOf('old') });
    expect(odd).toMatchObject({ local: false, colour: colourOf('odd') });
    // The first twelve shells are the default tints, in order: a shell appended later cannot recolour a default.
    expect(new Set(Array.from({ length: 300 }, (_, i) => colourOf(`id-${i}`)))).toEqual(new Set(PATRON_COLOURS.slice(0, 12)));
  });
});

describe('reconcile', () => {
  it('finds no drift after the moves above', async () => {
    expect(await reconcile(db)).toEqual([]);
  });
});
