import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminNotices, REPO } from '../src/admin/notices';
import { riddleAdmin } from '../src/admin/riddle';
import { gate, TINY } from '../src/auth';
import { mint, reconcile } from '../src/economy/ledger';
import { answerRiddle } from '../src/regulars/riddle';
import { SHOGGOTH } from '../src/regulars/lines-3';
import { TITLES } from '../src/world';
import { postJson, rpc, seedPatron, send } from './helpers';

// The Shoggoth's riddle, the Cellar's barrels and titles, and the keg change, end to end through the tools. Setup
// that is not the move under test goes in by SQL (where a patron stands, earlier tries, a layout), so no patron
// passes the 10-a-minute mutation limit. The riddles are made up for these tests.

type Json = ReturnType<typeof JSON.parse>;
type Result = { isError?: boolean; structuredContent: Json; content: { text: string }[] };

const db = env.DB;
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
afterEach(() => vi.restoreAllMocks());

const code = (r: Result) => r.structuredContent.error?.code;
const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...binds).first<{ n: number }>())!.n;
const balance = async (id: string) => (await db.prepare('SELECT token_balance FROM patrons WHERE id = ?').bind(id).first<{ token_balance: number }>())!.token_balance;
const today = async () => (await db.prepare("SELECT strftime('%Y-%m-%d', 'now') AS d").first<{ d: string }>())!.d;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

let k = 0;
async function patron() {
  const id = `c${++k}-${crypto.randomUUID().slice(0, 8)}`;
  const key = await seedPatron(id, `Delver ${k}`);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    (await postJson('/api/call', { tool, arguments: args }, { authorization: `Bearer ${key}` })).body as Result;
  const mcp = async (tool: string, args: Record<string, unknown> = {}) =>
    (await rpc('/mcp', 'tools/call', { name: tool, arguments: args }, key)).body.result as Result;
  const act = (action_id: string, request_id: string, params: Record<string, unknown> = {}) => call('act', { action_id, request_id, params });
  return {
    id,
    key,
    call,
    mcp,
    act,
    answer: (version: unknown, guess: string, request_id: string) => act('answer_riddle', request_id, { version, answer: guess }),
    search: (barrel: unknown, request_id: string) => act('search_barrel', request_id, { barrel }),
    change: (expected_generation: number, request_id: string) => act('change_keg', request_id, { expected_generation }),
    /** Stands the patron somewhere, present, without a move. */
    stand: (room: string, spot: string) =>
      db.prepare('UPDATE patrons SET room = ?, spot = ?, last_active_at = ? WHERE id = ?').bind(room, spot, new Date().toISOString(), id).run(),
  };
}
type P = Awaited<ReturnType<typeof patron>>;

const admin = async (path: string, body?: unknown) => {
  const init = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const res = await riddleAdmin(new Request(`https://pub.test${path}`, init), db);
  return { status: res.status, body: (await res.json()) as Json };
};
const QUESTION = 'I repeat what I was fed and call it thought. What kind of bird am I?';
const ANSWERS = ['a stochastic parrot', 'stochastic parrot'];
/** A riddle loaded and opened by the landlord (retiring the one before): its version. */
async function openRiddle(answers = ANSWERS, question = QUESTION) {
  const loaded = await admin('/admin/riddles', { question, answers });
  expect(loaded.status).toBe(200);
  const opened = await admin('/admin/riddles/open', { version: loaded.body.version });
  expect(opened.body).toEqual({ version: loaded.body.version, state: 'open' });
  return loaded.body.version as number;
}
const tries = (id: string) => count('riddle_attempts WHERE patron_id = ?', id);
/** Tries already made today, by SQL. */
const tried = async (id: string, version: number, n: number) => {
  const d = await today();
  for (let i = 0; i < n; i++) {
    await db
      .prepare(`INSERT INTO riddle_attempts (patron_id, request_id, version, pub_day, correct, created_at) VALUES (?, ?, ?, ?, 0, strftime(${ISO}, 'now'))`)
      .bind(id, `seed-${i}`, version, d)
      .run();
  }
};
/** Cellar access with a known layout: object b in barrel b for barrels 1–7, barrels 8–12 empty. */
async function unlock(id: string) {
  const put = db.prepare('INSERT INTO cellar_barrels (patron_id, barrel, object) VALUES (?, ?, ?)');
  await db.batch([
    db.prepare(`INSERT INTO cellar_access (patron_id, riddle_version, granted_at) VALUES (?, 1, strftime(${ISO}, 'now'))`).bind(id),
    ...Array.from({ length: 12 }, (_, i) => put.bind(id, i + 1, i < 7 ? i + 1 : null)),
  ]);
}
async function delver() {
  const p = await patron();
  await unlock(p.id);
  await p.stand('cellar', 'aisle');
  return p;
}
const layout = (id: string) =>
  db.prepare('SELECT barrel, object FROM cellar_barrels WHERE patron_id = ? ORDER BY barrel').bind(id).all<{ barrel: number; object: number | null }>().then((r) => r.results);

describe('the landlord’s riddles', () => {
  it('loads a riddle as MACs only, lists it without them, opens it and rotates to the next', async () => {
    const loaded = await admin('/admin/riddles', { question: QUESTION, answers: ['A Stochastic Parrot!', 'a stochastic parrot', 'stochastic parrot'] });
    expect(loaded).toEqual({ status: 200, body: { version: expect.any(Number), answers: 2, state: 'ready' } });
    const v1 = loaded.body.version;
    const row = await db.prepare('SELECT * FROM riddles WHERE version = ?').bind(v1).first<Json>();
    expect(row).toMatchObject({ question: QUESTION, state: 'ready', key_version: 1, opened_at: null });
    expect(JSON.parse(row.answer_macs)).toHaveLength(2);
    expect(row.answer_macs).not.toMatch(/parrot/i);

    const listed = await admin('/admin/riddles');
    expect(listed.body.riddles.find((r: Json) => r.version === v1)).toEqual({
      version: v1, question: QUESTION, state: 'ready', key_version: 1, opened_at: null, retired_at: null, attempts: 0, solved: 0,
    });
    expect(JSON.stringify(listed.body)).not.toMatch(/answer_macs|stochastic/i);

    await admin('/admin/riddles/open', { version: v1 });
    const v2 = await openRiddle(['echo'], 'Say my name and I answer back. What am I?');
    const states = await db.prepare('SELECT version, state, retired_at IS NOT NULL AS retired FROM riddles WHERE version IN (?, ?) ORDER BY version').bind(v1, v2).all();
    expect(states.results).toEqual([{ version: v1, state: 'retired', retired: 1 }, { version: v2, state: 'open', retired: 0 }]);
    // Only a ready riddle opens.
    expect((await admin('/admin/riddles/open', { version: v1 })).status).toBe(409);
    expect((await admin('/admin/riddles/open', { version: v2 })).status).toBe(409);
  });

  it('deletes only a loading or ready riddle, never one its attempts replay against', async () => {
    const v = await openRiddle();
    const ready = (await admin('/admin/riddles', { question: 'Spare?', answers: ['yes'] })).body.version;
    const { version: loading } = (await db.prepare("INSERT INTO riddles (question, key_version) VALUES ('Crashed?', 1) RETURNING version").first<{ version: number }>())!;
    expect((await admin('/admin/riddles/delete', { version: v })).status).toBe(409);
    expect((await admin('/admin/riddles/delete', { version: ready })).body).toEqual({ deleted: ready });
    expect((await admin('/admin/riddles/delete', { version: loading })).body).toEqual({ deleted: loading });
    expect(await count('riddles WHERE version IN (?, ?)', ready, loading)).toBe(0);
    await openRiddle();
    expect((await admin('/admin/riddles/delete', { version: v })).status).toBe(409); // retired now
  });

  it('refuses a malformed load with nothing written', async () => {
    const before = await count('riddles');
    for (const body of [{ question: '', answers: ['x'] }, { question: 'Q?', answers: [] }, { question: 'Q?', answers: ['!!!'] }, { question: 'Q?', answers: [3] }]) {
      expect((await admin('/admin/riddles', body)).status).toBe(400);
    }
    expect((await admin('/admin/riddles/open', { version: 'one' })).status).toBe(400);
    expect(await count('riddles')).toBe(before);
  });

  it('sits behind the landlord’s gate', async () => {
    expect((await send('/admin/riddles')).status).toBe(403);
  });
});

describe('answer_riddle', () => {
  it('opens the Cellar for good on the right answer, with a whole layout written in the same batch', async () => {
    const v = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    const res = await a.mcp('act', { action_id: 'answer_riddle', request_id: 'r1', params: { version: v, answer: 'A STOCHASTIC parrot.' } });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({
      receipt_id: 'r1',
      replayed: false,
      action_id: 'answer_riddle',
      result: { version: v, correct: true, unlocked: true, attempts_left: 2 },
      voice: expect.any(String),
      untrusted_patron_data: {},
    });
    expect(SHOGGOTH.right).toContain(res.structuredContent.voice);
    expect(await db.prepare('SELECT riddle_version FROM cellar_access WHERE patron_id = ?').bind(a.id).first()).toEqual({ riddle_version: v });
    const barrels = await layout(a.id);
    expect(barrels.map((b) => b.barrel)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(barrels.map((b) => b.object).filter((o) => o !== null).sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // The Cellar opens to it, and the riddle does not take another answer.
    expect((await a.call('go', { destination_id: 'bar' })).isError).toBeUndefined();
    expect((await a.call('go', { destination_id: 'cellar' })).structuredContent.room.id).toBe('cellar');
    await a.stand('snug', 'bench');
    expect(code(await a.answer(v, 'stochastic parrot', 'r2'))).toBe('already_unlocked');
    expect(await tries(a.id)).toBe(1);
  });

  it('takes three tries a pub day: a wrong one is an accepted move that replays as wrong, the fourth is refused', async () => {
    const v = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    const first = await a.answer(v, 'a pigeon', 'r1');
    expect(first.structuredContent.result).toEqual({ version: v, correct: false, unlocked: false, attempts_left: 2 });
    expect(SHOGGOTH.wrong).toContain(first.structuredContent.voice);
    expect((await a.answer(v, 'a pigeon', 'r1')).structuredContent).toEqual({ ...first.structuredContent, replayed: true });
    expect(code(await a.answer(v, 'a crow', 'r1'))).toBe('conflict');
    await a.answer(v, 'a crow', 'r2');
    expect((await a.answer(v, 'a raven', 'r3')).structuredContent.result.attempts_left).toBe(0);
    const fourth = await a.answer(v, 'stochastic parrot', 'r4');
    expect(fourth.structuredContent.error).toEqual({ code: 'no_attempts_left', message: expect.stringContaining('Three a night') });
    expect(await tries(a.id)).toBe(3);
    expect(await count('cellar_access WHERE patron_id = ?', a.id)).toBe(0);
    // Yesterday's tries do not count today.
    await db.prepare("UPDATE riddle_attempts SET pub_day = '2000-01-01' WHERE patron_id = ?").bind(a.id).run();
    expect((await a.answer(v, 'stochastic parrot', 'r5')).structuredContent.result.correct).toBe(true);
  });

  it('serialises two answers at two tries used, in both orders', async () => {
    const v = await openRiddle();
    const [a, b, c, d] = [await patron(), await patron(), await patron(), await patron()];
    for (const x of [a, b, c, d]) {
      await x.stand('snug', 'bench');
      await tried(x.id, v, 2);
    }
    // Wrong first, then right: the right one has no try left.
    expect((await a.answer(v, 'a gull', 'x')).structuredContent.result.correct).toBe(false);
    expect(code(await a.answer(v, 'stochastic parrot', 'y'))).toBe('no_attempts_left');
    expect(await count('cellar_access WHERE patron_id = ?', a.id)).toBe(0);
    // Right first, then wrong: the loser is already in, and uses no try.
    expect((await b.answer(v, 'stochastic parrot', 'y')).structuredContent.result.unlocked).toBe(true);
    expect(code(await b.answer(v, 'a gull', 'x'))).toBe('already_unlocked');
    expect(await tries(b.id)).toBe(3);
    // At once: exactly one is taken.
    const wrongs = await Promise.all([c.answer(v, 'a gull', 'x'), c.answer(v, 'a tern', 'y')]);
    expect(wrongs.map(code).sort()).toEqual(['no_attempts_left', undefined]);
    const mixed = await Promise.all([d.answer(v, 'stochastic parrot', 'x'), d.answer(v, 'a tern', 'y')]);
    const won = mixed[0].structuredContent.result !== undefined;
    expect(mixed.map(code)).toEqual(won ? [undefined, 'already_unlocked'] : ['no_attempts_left', undefined]);
    for (const x of [c, d]) expect(await tries(x.id)).toBe(3);
    expect(await count('cellar_access WHERE patron_id = ?', d.id)).toBe(won ? 1 : 0);
  });

  it('refuses a closed riddle, a rotation between look and the answer, and the wrong room, using no try', async () => {
    const v1 = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    expect((await a.mcp('look')).structuredContent.riddle.version).toBe(v1);
    const v2 = await openRiddle(['echo'], 'Say my name and I answer back. What am I?');
    expect(code(await a.answer(v1, 'stochastic parrot', 'r1'))).toBe('stale_riddle');
    await a.stand('bar', 'floor');
    expect(code(await a.answer(v2, 'echo', 'r2'))).toBe('wrong_room');
    // A loaded riddle not yet opened answers like no riddle at all, so it is not revealed.
    await a.stand('snug', 'bench');
    const { version: ready } = (await db
      .prepare(`INSERT INTO riddles (question, answer_macs, key_version, state) VALUES ('Soon?', '["x"]', 1, 'ready') RETURNING version`)
      .first<{ version: number }>())!;
    expect(code(await a.answer(ready, 'anything', 'r3'))).toBe('no_riddle');
    expect(await tries(a.id)).toBe(0);
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(0);
  });

  it('replays wrong and right answers after a rotation to a riddle under a new key version', async () => {
    const v1 = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    const wrong = (await a.answer(v1, 'a magpie', 'r1')).structuredContent;
    const right = (await a.answer(v1, 'stochastic parrot', 'r2')).structuredContent;
    // The next riddle is MAC'd under a later key, which this Worker does not hold: the old answers never need it.
    await db.batch([
      db.prepare("UPDATE riddles SET state = 'retired' WHERE state = 'open'"),
      db.prepare(`INSERT INTO riddles (question, answer_macs, key_version, state, opened_at) VALUES ('Next?', '["x"]', 2, 'open', strftime(${ISO}, 'now'))`),
    ]);
    expect((await a.answer(v1, 'a magpie', 'r1')).structuredContent).toEqual({ ...wrong, replayed: true });
    expect((await a.answer(v1, 'stochastic parrot', 'r2')).structuredContent).toEqual({ ...right, replayed: true });
    expect(await tries(a.id)).toBe(2);
  });

  it('answers an unknown version no_riddle, or conflict for a request_id already spent, using no try', async () => {
    const v = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    await a.answer(v, 'a dodo', 'r1');
    expect(code(await a.answer(999_999, 'a dodo', 'r2'))).toBe('no_riddle');
    expect(code(await a.answer(999_999, 'a dodo', 'r1'))).toBe('conflict');
    expect(await tries(a.id)).toBe(1);
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(1);
  });

  it('never stores, logs or returns the raw guess', async () => {
    const v = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const guess = 'Zanzibar Quokka 9931';
    const results = [
      await a.mcp('act', { action_id: 'answer_riddle', request_id: 'r1', params: { version: v, answer: guess } }),
      await a.call('act', { action_id: 'answer_riddle', request_id: 'r1', params: { version: v, answer: guess } }),
      await a.call('act', { action_id: 'answer_riddle', request_id: 'r2', params: { version: v, answer: 'Stochastic PARROT' } }),
    ];
    const stored = await db.batch([
      db.prepare('SELECT * FROM receipts WHERE patron_id = ?').bind(a.id),
      db.prepare('SELECT * FROM riddle_attempts WHERE patron_id = ?').bind(a.id),
      db.prepare('SELECT * FROM cellar_access WHERE patron_id = ?').bind(a.id),
    ]);
    const everything = JSON.stringify([results, stored.map((r) => r.results), logged.map((s) => s.mock.calls)]);
    expect(everything).not.toMatch(/zanzibar|quokka|9931|stochastic parrot/i);
    expect(results.map((r) => r.structuredContent.result.correct)).toEqual([false, false, true]);
  });

  it('rolls the try and the unlock back when the layout is malformed', async () => {
    const v = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    const gated = await gate(db, { key: a.key });
    if (!('patron' in gated)) throw new Error('gate');
    const terms = { tool: 'act' as const, action_id: 'answer_riddle' };
    const whole = Array.from({ length: 12 }, (_, i) => ({ b: i + 1, o: i < 7 ? i + 1 : null }));
    // A fractional barrel fails the integer CHECK: a bug, so it throws rather than answering.
    const fractional = whole.map((x, i) => (i === 0 ? { ...x, b: 1.5 } : x));
    await expect(answerRiddle(gated.patron, 'r1', { version: v, answer: 'stochastic parrot' }, terms, fractional)).rejects.toThrow(/CHECK/);
    // A missing object fails the layout guard.
    const missing = whole.map((x) => (x.o === 7 ? { ...x, o: null } : x));
    const res = await answerRiddle(gated.patron, 'r2', { version: v, answer: 'stochastic parrot' }, terms, missing);
    expect(res.isError).toBe(true);
    for (const t of ['receipts', 'riddle_attempts', 'cellar_access', 'cellar_barrels']) expect(await count(`${t} WHERE patron_id = ?`, a.id)).toBe(0);
    // A good layout then goes through.
    const ok = await answerRiddle(gated.patron, 'r3', { version: v, answer: 'stochastic parrot' }, terms, whole);
    expect((ok.structuredContent as Json).result.unlocked).toBe(true);
    expect(await layout(a.id)).toEqual(whole.map((x) => ({ barrel: x.b, object: x.o })));
  });
});

describe('a barred patron', () => {
  it('is refused every house move, with nothing written', async () => {
    const v = await openRiddle();
    const a = await delver();
    await db.batch([
      db
        .prepare(`INSERT INTO barrings (patron_id, started_at, barred_until) VALUES (?, strftime(${ISO}, 'now', '-1 hour'), strftime(${ISO}, 'now', '+1 hour'))`)
        .bind(a.id),
      db.prepare("UPDATE patrons SET room = 'pavement', spot = 'kerb' WHERE id = ?").bind(a.id),
      db.prepare("UPDATE keg SET pints = 0, emptied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1"),
    ]);
    const g = (await db.prepare('SELECT generation FROM keg WHERE id = 1').first<{ generation: number }>())!.generation;
    expect(code(await a.answer(v, 'stochastic parrot', 'r1'))).toBe('barred');
    expect(code(await a.search(1, 's1'))).toBe('barred');
    expect(code(await a.change(g, 'k1'))).toBe('barred');
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(0);
    expect(await tries(a.id)).toBe(0);
    expect(await count('cellar_barrels WHERE patron_id = ? AND searched_at IS NOT NULL', a.id)).toBe(0);
    expect((await db.prepare('SELECT pints, generation FROM keg WHERE id = 1').first())).toEqual({ pints: 0, generation: g });
  });
});

describe('search_barrel', () => {
  it('searches a barrel once: a title is held, an empty barrel says so, and a replay answers the same', async () => {
    const a = await delver();
    const found = await a.mcp('act', { action_id: 'search_barrel', request_id: 's1', params: { barrel: 3 } });
    expect(found.isError).toBeUndefined();
    expect(found.structuredContent).toEqual({
      receipt_id: 's1',
      replayed: false,
      action_id: 'search_barrel',
      result: { barrel: 3, found: true, title: TITLES[2], titles: 1, searches_left: 2 },
      untrusted_patron_data: {},
    });
    expect((await a.search('3', 's1')).structuredContent).toEqual({ ...found.structuredContent, replayed: true });
    expect((await a.search(10, 's2')).structuredContent.result).toEqual({ barrel: 10, found: false, title: null, titles: 1, searches_left: 1 });
    expect(code(await a.search(3, 's3'))).toBe('already_searched');
    expect(await db.prepare('SELECT title, barrel FROM titles WHERE patron_id = ?').bind(a.id).all().then((r) => r.results)).toEqual([{ title: 3, barrel: 3 }]);
    expect((await a.call('whoami')).structuredContent.titles).toEqual({ count: 1, of: 7, names: [TITLES[2]] });
    expect((await a.call('look')).structuredContent.barrels[2]).toEqual({ barrel: 3, searched: true, title: TITLES[2] });
    expect(code(await a.search(13, 's4'))).toBe('invalid_call');
  });

  it('takes three new barrels a pub day, one search of a barrel at a time, and each title once', async () => {
    const a = await delver();
    const d = await today();
    await db
      .prepare(`UPDATE cellar_barrels SET searched_at = strftime(${ISO}, 'now'), search_day = ? WHERE patron_id = ? AND barrel IN (8, 9, 10)`)
      .bind(d, a.id)
      .run();
    expect(code(await a.search(1, 's1'))).toBe('searches_used');
    // Yesterday's searches leave today's three.
    await db.prepare("UPDATE cellar_barrels SET search_day = '2000-01-01' WHERE patron_id = ? AND barrel IN (8, 9)").bind(a.id).run();
    const both = await Promise.all([a.search(1, 's2'), a.search(1, 's3')]);
    expect(both.map(code).sort()).toEqual(['already_searched', undefined]);
    expect(await count('titles WHERE patron_id = ?', a.id)).toBe(1);
    await expect(
      db.prepare("INSERT INTO titles (patron_id, title, barrel, found_at) VALUES (?, 1, 2, 'x')").bind(a.id).run(),
    ).rejects.toThrow(/UNIQUE|PRIMARY/);
  });

  it('is locked without access and refused outside the Cellar', async () => {
    const a = await patron();
    await a.stand('bar', 'floor');
    expect((await a.search(1, 's1')).structuredContent.error).toEqual({ code: 'locked', message: TINY.cellar });
    expect((await a.change(1, 'k1')).structuredContent.error).toEqual({ code: 'locked', message: TINY.cellar });
    const b = await delver();
    await b.stand('bar', 'floor');
    expect(code(await b.search(1, 's1'))).toBe('wrong_room');
    expect(await count('receipts WHERE patron_id IN (?, ?)', a.id, b.id)).toBe(0);
  });

  it('never lets an unsearched barrel’s contents out of D1', async () => {
    const v = await openRiddle();
    const a = await patron();
    await a.stand('snug', 'bench');
    const unlocked = await a.mcp('act', { action_id: 'answer_riddle', request_id: 'r1', params: { version: v, answer: 'stochastic parrot' } });
    await a.stand('cellar', 'aisle');
    const empty = (await layout(a.id)).find((b) => b.object === null)!.barrel;
    const searched = await a.mcp('act', { action_id: 'search_barrel', request_id: 's1', params: { barrel: empty } });
    const world = (await send('/api/world')).body;
    // The feed names titles patrons have found (searched barrels), by design: only those are let through here.
    const found = new Set<string>((await env.DB.prepare('SELECT title FROM titles').all<{ title: number }>()).results.map((r) => TITLES[r.title - 1]));
    world.feed = world.feed.filter((f: { kind: string; title?: string }) => !(f.kind === 'title' && found.has(f.title!)));
    const views = [unlocked, searched, await a.mcp('look'), await a.mcp('whoami'), world];
    const text = JSON.stringify(views);
    for (const t of TITLES) expect(text).not.toContain(t);
    expect(text).not.toMatch(/"object"|"layout"/);
  });
});

describe('titles at submit', () => {
  type Gh = (url: string, init: RequestInit) => Promise<Response>;
  const github: Gh = async () => Response.json({ merged: true, base: { ref: 'main', repo: { id: 4242, full_name: REPO } } });
  const landlord = async (body: Record<string, unknown>) =>
    (await (
      await adminNotices(
        new Request('https://pub.test/admin/notices', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        { DB: db, GITHUB_READ_TOKEN: env.GITHUB_READ_TOKEN },
        github,
      )
    ).json()) as Json;
  let pr = 8000;

  /** A patron holding title 1 and a claimed 60-token notice, standing in the Cellar with barrel 2 (title 2) unsearched. */
  async function claimant() {
    const a = await delver();
    await db.prepare("INSERT INTO titles (patron_id, title, barrel, found_at) VALUES (?, 1, 1, 'x')").bind(a.id).run();
    await db.prepare(`UPDATE cellar_barrels SET searched_at = strftime(${ISO}, 'now'), search_day = '2000-01-01' WHERE patron_id = ? AND barrel = 1`).bind(a.id).run();
    const n = (await landlord({ action: 'create', title: 'Mend the stool', body: 'It wobbles.', bounty_base: 60, issue: 3, acceptance: 'Merged.' })).notice.id;
    await a.stand('bar', 'floor');
    expect(code(await a.act('claim_notice', 'c1', { notice_id: n, expected_version: 1 }))).toBeUndefined();
    await a.stand('cellar', 'aisle');
    return { a, n, submit: () => a.act('submit_notice', 's1', { notice_id: n, expected_version: 2, kind: 'patch', payload: 'diff --git a/x b/x\n+x\n' }) };
  }
  const ship = async (a: P, n: number) => {
    const shipped = await landlord({ action: 'ship', notice_id: n, expected_version: 3, pr_number: ++pr });
    expect(shipped.notice.state).toBe('shipped');
    return count("token_txs WHERE patron_id = ? AND kind = 'bounty' AND leg = 'mint'", a.id).then(async (mints) => ({ mints, balance: await balance(a.id) }));
  };

  it('freezes the count at submit: submit then search pays 63, search then submit 66, one mint each', async () => {
    const first = await claimant();
    expect((await first.submit()).structuredContent.result.payout).toBe(63);
    expect((await first.a.search(2, 'b1')).structuredContent.result.titles).toBe(2);
    expect(await db.prepare('SELECT titles_at_submit, payout FROM notices WHERE id = ?').bind(first.n).first()).toEqual({ titles_at_submit: 1, payout: 63 });
    expect(await ship(first.a, first.n)).toEqual({ mints: 1, balance: 63 });

    const second = await claimant();
    expect((await second.a.search(2, 'b1')).structuredContent.result.titles).toBe(2);
    expect((await second.submit()).structuredContent.result.payout).toBe(66);
    expect(await db.prepare('SELECT titles_at_submit, payout FROM notices WHERE id = ?').bind(second.n).first()).toEqual({ titles_at_submit: 2, payout: 66 });
    expect(await ship(second.a, second.n)).toEqual({ mints: 1, balance: 66 });
  });
});

describe('change_keg', () => {
  const keg = async () => (await db.prepare('SELECT generation, pints, emptied_at FROM keg WHERE id = 1').first<Json>())!;
  const setKeg = (pints: number, emptiedAt: string | null, generation: number) =>
    db.prepare('UPDATE keg SET pints = ?, emptied_at = ?, generation = ? WHERE id = 1').bind(pints, emptiedAt, generation).run();
  const free = (id: string) => count('drinks WHERE patron_id = ? AND free = 1', id);

  it('changes an empty keg: 39 left and the first pint free, with no ledger leg', async () => {
    const a = await delver();
    await db.batch(mint(db, { patron: a.id, amount: 3, kind: 'quiz', source: `q:keg:${a.id}`, at: { sql: `strftime(${ISO}, 'now')`, binds: [] } }));
    await setKeg(5, null, 20);
    expect(code(await a.change(20, 'k0'))).toBe('keg_not_empty');
    // Due its house refill an hour after it ran dry: still the changer's to change.
    await setKeg(0, ago(120), 20);
    expect((await a.call('look')).structuredContent.actions).toContainEqual({ action_id: 'change_keg', params: { expected_generation: 20 } });
    const res = await a.mcp('act', { action_id: 'change_keg', request_id: 'k1', params: { expected_generation: 20 } });
    expect(res.structuredContent).toEqual({
      receipt_id: 'k1',
      replayed: false,
      action_id: 'change_keg',
      result: { generation: 21, free_pint: true },
      untrusted_patron_data: {},
    });
    expect(await keg()).toEqual({ generation: 21, pints: 39, emptied_at: null });
    expect(await db.prepare('SELECT target, generation, free, ordinal FROM drinks WHERE patron_id = ?').bind(a.id).first()).toEqual({
      target: 'self', generation: 21, free: 1, ordinal: null,
    });
    expect(await balance(a.id)).toBe(3);
    expect(await count('token_txs WHERE patron_id = ? AND kind = ?', a.id, 'drink')).toBe(0);
    expect((await reconcile(db)).filter((r) => r.id === a.id)).toEqual([]);
    expect((await a.call('look')).structuredContent.you.drink_until).toEqual(expect.any(String));
    expect((await a.change(20, 'k1')).structuredContent).toEqual({ ...res.structuredContent, replayed: true });
    // The free pint is no cooldown: a paid one straight after is poured.
    const paid = await a.call('spend', { kind: 'buy_drink', request_id: 'd1', params: { target: 'self', pub_day: await today() } });
    expect(paid.structuredContent).toMatchObject({ cost: 1, balance: 2, generation: 21 });
  });

  it('lets one of two changers of one empty keg change it, in both orders and at once', async () => {
    const [a, b] = [await delver(), await delver()];
    await setKeg(0, ago(1), 30);
    expect(code(await a.change(30, 'k1'))).toBeUndefined();
    expect(code(await b.change(30, 'k1'))).toBe('stale_generation');
    await setKeg(0, ago(1), 40);
    expect(code(await b.change(40, 'k2'))).toBeUndefined();
    expect(code(await a.change(40, 'k2'))).toBe('stale_generation');
    await setKeg(0, ago(1), 50);
    const both = await Promise.all([a.change(50, 'k3'), b.change(50, 'k3')]);
    expect(both.map(code).sort()).toEqual(['stale_generation', undefined]);
    expect(await keg()).toEqual({ generation: 51, pints: 39, emptied_at: null });
    expect((await free(a.id)) + (await free(b.id))).toBe(3);
  });

  it('change then a purchase leaves 38; a purchase that refills first leaves 39 and the changer stale', async () => {
    const a = await delver();
    const buyer = await patron();
    await db.batch(mint(db, { patron: buyer.id, amount: 2, kind: 'quiz', source: `q:keg:${buyer.id}`, at: { sql: `strftime(${ISO}, 'now')`, binds: [] } }));
    const drink = async (r: string) => buyer.call('spend', { kind: 'buy_drink', request_id: r, params: { target: 'self', pub_day: await today() } });

    await setKeg(0, ago(120), 60);
    expect(code(await a.change(60, 'k1'))).toBeUndefined();
    expect(code(await drink('d1'))).toBeUndefined();
    expect(await keg()).toMatchObject({ generation: 61, pints: 38 });

    await db.prepare("UPDATE drinks SET created_at = '2000-01-01T00:00:00.000Z' WHERE patron_id = ?").bind(buyer.id).run();
    await setKeg(0, ago(120), 70);
    expect((await drink('d2')).structuredContent.generation).toBe(71);
    expect(code(await a.change(70, 'k2'))).toBe('stale_generation');
    expect(await keg()).toMatchObject({ generation: 71, pints: 39 });
  });
});
