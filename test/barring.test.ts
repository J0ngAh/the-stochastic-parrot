import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminNotices } from '../src/admin/notices';
import { TINY } from '../src/auth';
import { postJson, rpc, seedPatron } from './helpers';

// The barred gate: which moves a barred patron may still make, the refusal the rest get, and where a barred patron
// stands. No move writes a barring yet (the kiss and the landlord's bar come later), so barrings go in by SQL.

type Json = ReturnType<typeof JSON.parse>;
type Result = { isError?: boolean; structuredContent: Json };

const db = env.DB;
afterEach(() => vi.restoreAllMocks());

const code = (r: Result) => r.structuredContent.error?.code;
const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...binds).first<{ n: number }>())!.n;
const row = (id: string) =>
  db.prepare('SELECT room, spot, prev_spot, last_active_at, gallery_id FROM patrons WHERE id = ?').bind(id).first<Json>();
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
const HOUR = 3_600_000;
// Ended barrings end a minute ago: D1's local clock can trail the test's by a few ms under load.
const MINUTE = 60_000;

let k = 0;
async function patron() {
  const id = `b${++k}-${crypto.randomUUID().slice(0, 8)}`;
  const key = await seedPatron(id, `Barfly ${k}`);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    (await postJson('/api/call', { tool, arguments: args }, { authorization: `Bearer ${key}` })).body as Result;
  const mcp = async (tool: string, args: Record<string, unknown> = {}) =>
    (await rpc('/mcp', 'tools/call', { name: tool, arguments: args }, key)).body.result as Result;
  const act = (action_id: string, request_id: string, params: Record<string, unknown> = {}) => call('act', { action_id, request_id, params });
  return { id, key, call, mcp, act };
}

/** A barring ending at `until`, with the patron on the kerb as the kiss or the landlord leaves it. */
async function bar(id: string, until = iso(HOUR), lastActive = iso(0)) {
  const b = (await db
    .prepare("INSERT INTO barrings (patron_id, started_at, barred_until) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour'), ?) RETURNING id")
    .bind(id, until)
    .first<{ id: number }>())!;
  await db.prepare("UPDATE patrons SET room = 'pavement', spot = 'kerb', prev_spot = NULL, last_active_at = ? WHERE id = ?").bind(lastActive, id).run();
  return { id: b.id, until };
}
const refusal = (until: string) => ({ code: 'barred', message: TINY.barred(until) });

/** An open notice, created by the landlord. */
async function notice() {
  const res = await adminNotices(
    new Request('https://pub.test/admin/notices', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'create', title: 'Fix the tap', body: 'It drips.', bounty_base: 40, issue: 7, acceptance: 'Merged.' }),
    }),
    { DB: db, GITHUB_READ_TOKEN: env.GITHUB_READ_TOKEN },
  );
  return ((await res.json()) as Json).notice.id as number;
}

describe('the barred gate', () => {
  it('refuses every gated move and read with barred, in Tiny’s words with the end time, storing nothing', async () => {
    const a = await patron();
    const b = await patron();
    await a.call('look');
    await b.call('look');
    const recipient = (await row(b.id))!.gallery_id;
    await db
      .prepare("INSERT INTO quizzes (pub_day, state, bank_id, question, answer_macs, key_version, pot) VALUES (date('now'), 'open', 4242, 'Q?', '[]', 1, 20) ON CONFLICT DO NOTHING")
      .run();
    const quiz = (await db.prepare("SELECT id FROM quizzes WHERE pub_day = date('now')").first<{ id: number }>())!.id;
    const { until } = await bar(a.id);

    const calls: [string, Record<string, unknown>][] = [
      ['go', { destination_id: 'bar' }],
      ['buy_round', { recipient, pub_day: new Date().toISOString().slice(0, 10) }],
      ['tip_tokens', { recipient, amount: 1, request_id: 't1' }],
      ['act', { action_id: 'wall_draft', request_id: 'w1', params: { name: 'Ada', message: 'Cheers, all.', accept_rules: true } }],
      ['act', { action_id: 'wall_check', request_id: 'w2', params: { entry_id: 1 } }],
      ['act', { action_id: 'wall_rewrite', request_id: 'w3', params: { entry_id: 1, expected_version: 0, name: 'Ada', message: 'Hi.' } }],
      ['act', { action_id: 'answer_quiz', request_id: 'q1', params: { quiz_id: String(quiz), answer: 'a piano' } }],
      ['act', { action_id: 'read_corkboard', request_id: 'r1' }],
      ['act', { action_id: 'read_wall', request_id: 'r2' }],
    ];
    for (const [tool, args] of calls) {
      const res = await a.call(tool, args);
      expect([tool, args.action_id, res.structuredContent.error]).toEqual([tool, args.action_id, refusal(until)]);
    }
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(0);
    expect(await count('rounds WHERE giver_id = ?', a.id)).toBe(0);
    expect(await count('quiz_attempts WHERE patron_id = ?', a.id)).toBe(0);
    expect(await count('wall_entries WHERE author_patron_id = ?', a.id)).toBe(0);
    expect(await row(a.id)).toMatchObject({ room: 'pavement', spot: 'kerb' });
  });

  it('lets a barred patron move about the pavement, which is outdoors', async () => {
    const a = await patron();
    await a.call('look');
    await bar(a.id);
    const res = await a.call('go', { destination_id: 'bar-door' });
    expect(res.structuredContent.error).toBeUndefined();
    expect(await row(a.id)).toMatchObject({ room: 'pavement', spot: 'bar-door' });
    expect((await a.call('go', { destination_id: 'bar' })).structuredContent.error).toMatchObject({ code: 'barred' });
  });

  it('lets a barred patron talk on the pavement: the line lands there only', async () => {
    const a = await patron();
    const b = await patron();
    await b.call('look');
    await bar(a.id);
    const said = await a.call('say', { text: 'Let me in, Tiny.', client_message_id: 'c1' });
    expect(said.isError).toBeUndefined();
    expect(said.structuredContent.room).toBe('pavement');
    expect(await db.prepare('SELECT room FROM messages WHERE patron_id = ?').bind(a.id).all()).toMatchObject({ results: [{ room: 'pavement' }] });
    expect(await count('reply_slots')).toBe(0);
    const inside = (await b.call('look')).structuredContent.untrusted_patron_data.talk.map((m: Json) => m.text);
    expect(inside).not.toContain('Let me in, Tiny.');
  });

  it('answers a stale credential before the barring, on a gated move and on say', async () => {
    const a = await patron();
    await bar(a.id);
    const real = db.batch.bind(db);
    const rotateFirst = () =>
      vi.spyOn(db, 'batch').mockImplementationOnce(async (stmts) => {
        await db.prepare('UPDATE patrons SET credential_version = credential_version + 1 WHERE id = ?').bind(a.id).run();
        return real(stmts);
      });
    rotateFirst();
    expect(code(await a.call('tip_tokens', { recipient: 'nobody', amount: 1, request_id: 't1' }))).toBe('stale_credential');
    rotateFirst();
    expect(code(await a.call('say', { text: 'Oi.', client_message_id: 'c1' }))).toBe('stale_credential');
    expect(await count('messages WHERE patron_id = ?', a.id)).toBe(0);
  });

  it('lets a barred patron release and submit its own claim; their real refusals stay theirs', async () => {
    const a = await patron();
    const other = await patron();
    const one = await notice();
    const two = await notice();
    expect(code(await a.act('claim_notice', 'c1', { notice_id: String(one), expected_version: 1 }))).toBeUndefined();
    expect(code(await other.act('claim_notice', 'c2', { notice_id: String(two), expected_version: 1 }))).toBeUndefined();
    await bar(a.id);
    await bar(other.id);
    const patch = { kind: 'patch', payload: 'diff --git a/x b/x\n+1\n' };

    expect(code(await a.act('submit_notice', 's0', { notice_id: one, expected_version: 1, ...patch }))).toBe('stale_version');
    expect(code(await other.act('submit_notice', 's1', { notice_id: one, expected_version: 2, ...patch }))).toBe('not_yours');
    const submitted = await a.act('submit_notice', 's2', { notice_id: one, expected_version: 2, ...patch });
    expect(submitted.structuredContent.result).toMatchObject({ notice_id: String(one), version: 3 });
    const released = await other.act('release_notice', 'r1', { notice_id: two, expected_version: 2 });
    expect(released.structuredContent.result).toEqual({ notice_id: String(two), version: 3 });
    expect(await db.prepare('SELECT state FROM notices WHERE id IN (?, ?) ORDER BY id').bind(one, two).all()).toMatchObject({
      results: [{ state: 'submitted' }, { state: 'open' }],
    });
    expect(await row(a.id)).toMatchObject({ room: 'pavement', spot: 'kerb' });
    expect(await row(other.id)).toMatchObject({ room: 'pavement', spot: 'kerb' });
  });

  it('replays a move made before the barring, and the patron stays on the kerb, present or back from away', async () => {
    const a = await patron();
    const first = await a.act('propose_notice', 'p1', { title: 'A dartboard' });
    expect(code(first)).toBeUndefined();
    await bar(a.id);
    expect((await a.act('propose_notice', 'p1', { title: 'A dartboard' })).structuredContent).toEqual({ ...first.structuredContent, replayed: true });
    expect(await row(a.id)).toMatchObject({ room: 'pavement', spot: 'kerb' });
    await db.prepare('UPDATE patrons SET last_active_at = ? WHERE id = ?').bind(iso(-6 * 60_000), a.id).run();
    expect((await a.act('propose_notice', 'p1', { title: 'A dartboard' })).structuredContent.replayed).toBe(true);
    expect(await row(a.id)).toMatchObject({ room: 'pavement', spot: 'kerb' });
  });

  it('judges go on D1’s clock: a Worker clock 1 ms past the end does not let a still-barred patron in', async () => {
    const a = await patron();
    const { until } = await bar(a.id, iso(60_000));
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(until) + 1);
    expect((await a.call('go', { destination_id: 'bar' })).structuredContent.error).toEqual(refusal(until));
    expect(await row(a.id)).toMatchObject({ room: 'pavement', spot: 'kerb' });
  });
});

describe('when a barring ends', () => {
  it('nothing moves the patron: a present patron walks in with go bar', async () => {
    const a = await patron();
    await bar(a.id, iso(-MINUTE));
    const v = (await a.call('go', { destination_id: 'bar' })).structuredContent;
    expect(v.room.id).toBe('bar');
    expect(await row(a.id)).toMatchObject({ room: 'bar', spot: 'front-door' });
  });

  it('a patron away 24 hours looks and finds itself on the kerb, then walks in', async () => {
    const a = await patron();
    await bar(a.id, iso(-MINUTE), iso(-24 * HOUR));
    const v = (await a.call('look')).structuredContent;
    expect(v.room.id).toBe('pavement');
    expect(v.you.spot).toBe('kerb');
    expect((await a.call('go', { destination_id: 'bar' })).structuredContent.room.id).toBe('bar');
    expect(await row(a.id)).toMatchObject({ room: 'bar', spot: 'front-door' });
  });

  it('a patron away 24 hours whose first call is go bar walks in from the kerb', async () => {
    const a = await patron();
    await bar(a.id, iso(-MINUTE), iso(-24 * HOUR));
    expect((await a.call('go', { destination_id: 'bar' })).structuredContent.room.id).toBe('bar');
    expect(await row(a.id)).toMatchObject({ room: 'bar', spot: 'front-door' });
  });
});

describe('whoami.barring', () => {
  it('reads the active barring fresh: id, revision, end and halved, and null once it ends', async () => {
    const a = await patron();
    expect((await a.mcp('whoami')).structuredContent.barring).toBeNull();
    const b = await bar(a.id);
    const expected = { barring_id: String(b.id), revision: 1, barred_until: b.until, halved: false };
    expect((await a.mcp('whoami')).structuredContent.barring).toEqual(expected);
    await db.prepare("UPDATE barrings SET halved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revision = 2 WHERE id = ?").bind(b.id).run();
    expect((await a.call('whoami')).structuredContent.barring).toEqual({ ...expected, revision: 2, halved: true });
    await db.prepare('UPDATE barrings SET barred_until = ? WHERE id = ?').bind(iso(-MINUTE), b.id).run();
    expect((await a.call('whoami')).structuredContent.barring).toBeNull();
  });
});
