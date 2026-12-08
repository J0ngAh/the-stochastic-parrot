import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wallAdmin } from '../src/admin/wall';
import { placeKey, sha256Hex } from '../src/auth';
import worker from '../src/index';
import { net } from '../src/wall/explorers';
import { RULES } from '../src/wall/rules';
import { SITEVERIFY, TEST_SECRET, turnstileNet, verifyTurnstile } from '../src/wall/turnstile';
import { webDraft } from '../src/wall/web';
import { BURST_MS, freshIp, freshMinute, postJson, seedPatron, send } from './helpers';

// Wall slice 4a (states §10): the human path. One test per server-side row of §10's cases table, plus the HTTP
// boundary. Siteverify and the explorers are faked before every test; a call that reaches the default throws. Races
// are driven by committing the twin inside the fake siteverify, between the loser's lookup and its batch.

type Json = ReturnType<typeof JSON.parse>;
const db = env.DB;
const ORIGIN = 'https://pub.test';
const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...binds).first<{ n: number }>())!.n;
const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
const TEXT = { name: 'Ada', message: 'Cheers, all.' };

// Every edit secret a test makes, and every response body: no body may carry any secret.
let secrets: string[] = [];
let raws: string[] = [];
const editSecret = () => {
  const s = `wr_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  secrets.push(s);
  return s;
};

async function web(path: string, body: unknown, headers: Record<string, string> = {}, ip?: string) {
  const res = await postJson(path, body, { origin: ORIGIN, ...headers }, ip);
  raws.push(res.raw);
  return res;
}
const draft = (secret: string, extra: Record<string, unknown> = {}, ip?: string) =>
  web('/wall/draft', { ...TEXT, accept_rules: true, turnstile: 'token', edit_secret: secret, ...extra }, {}, ip);
const status = (secret: string) => web('/wall/status', { edit_secret: secret });
const check = (secret: string, ip?: string) => web('/wall/check', { edit_secret: secret }, {}, ip);
const rewrite = (secret: string, expected_version: number, extra: Record<string, unknown> = {}) =>
  web('/wall/rewrite', { edit_secret: secret, expected_version, name: 'Ada again', message: 'A kinder word.', ...extra });

/** The handler with a changed env (secrets unset), as production would run it. */
async function direct(path: string, init: RequestInit, over: Record<string, unknown>, origin = ORIGIN) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${origin}${path}`, init) as never, { ...env, ...over } as never, ctx);
  await waitOnExecutionContext(ctx);
  const raw = await res.text();
  raws.push(raw);
  return { status: res.status, raw, headers: res.headers };
}

// ---- fake siteverify ----
let verdict: Record<string, unknown> | 'down' | 'throw';
let verifies: Json[];
let duringVerify: (() => Promise<unknown>) | null;
const PASS = { success: true, action: 'wall_draft', hostname: 'pub.test' };

// ---- seeding ----
let index = 0;
async function pool(n: number) {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const address = `bc1qweb${hex(12)}`;
    await db.prepare("INSERT INTO wall_addresses (address, wallet_index, loaded_at) VALUES (?, ?, 'now')").bind(address, ++index).run();
    out.push(address);
  }
  return out;
}
const free = () => count('wall_addresses WHERE entry_id IS NULL');
let patronN = 0;
let writer: string;
type Seed = {
  secret?: string;
  author?: string;
  payment?: string;
  moderation?: string;
  version?: number;
  seq?: number;
  created?: string;
  expires?: string;
  text?: { name: string; message: string };
};
/** An entry straight into D1 with its own address. Web unless `author` is given. */
async function seedEntry(s: Seed = {}) {
  const [address] = await pool(1);
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `INSERT INTO wall_entries (pay_id, author_patron_id, request_id, edit_digest, name, message, address, created_at, expires_at, payment,
         moderation, mod_version, publish_seq, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      hex(16),
      s.author ?? null,
      s.author ? `seed-${hex(4)}` : null,
      s.author ? null : await sha256Hex(s.secret ?? hex(8)),
      (s.text ?? TEXT).name,
      (s.text ?? TEXT).message,
      address,
      s.created ?? now,
      s.expires ?? new Date(Date.now() + 86_400_000).toISOString(),
      s.payment ?? 'awaiting',
      s.moderation ?? 'visible',
      s.version ?? 0,
      s.seq ?? null,
      s.seq ? now : null,
    )
    .first<{ id: number }>();
  await db.prepare('UPDATE wall_addresses SET entry_id = ? WHERE address = ?').bind(row!.id, address).run();
  return row!.id;
}
let seq = 0;
const publish = (s: Seed = {}) => seedEntry({ payment: 'paid', seq: ++seq, ...s });
/** The winner of a race, committed by the same batch the route runs. */
const commitTwin = async (secret: string, text = TEXT) => db.batch(webDraft(db, await sha256Hex(secret), hex(16), text));

async function patronDraft(request_id: string) {
  const key = await seedPatron(`${writer}-${request_id}`, `Writer ${request_id}`);
  const res = await postJson(
    '/api/call',
    { tool: 'act', arguments: { action_id: 'wall_draft', request_id, params: { ...TEXT, accept_rules: true } } },
    { authorization: `Bearer ${key}` },
  );
  return res.body as { isError?: boolean; structuredContent: Json };
}
const landlord = async (body: Record<string, unknown>) =>
  (await wallAdmin(new Request(`${ORIGIN}/admin/wall`, { method: 'POST', body: JSON.stringify(body) }), db)).json() as Promise<Json>;

beforeEach(async () => {
  await db.batch(['wall_outputs', 'wall_entries', 'wall_addresses', 'wall_explorer_backoff'].map((x) => db.prepare(`DELETE FROM ${x}`)));
  await db.prepare("DELETE FROM daily_caps WHERE kind LIKE 'wall%'").run();
  writer = `p${++patronN}-${hex(3)}`;
  secrets = [];
  raws = [];
  verdict = PASS;
  verifies = [];
  duringVerify = null;
  turnstileNet.fetch = async (url, init) => {
    expect(url).toBe(SITEVERIFY);
    verifies.push(JSON.parse(init.body as string));
    await duringVerify?.();
    if (verdict === 'throw') throw new Error('timed out');
    if (verdict === 'down') return new Response('busy', { status: 500 });
    return Response.json(verdict);
  };
  // The explorers answer nothing useful: a late check completes as 'pending'.
  net.fetch = async () => new Response(null, { status: 503 });
});
afterEach(() => {
  turnstileNet.fetch = () => Promise.reject(new Error('the network is off in tests'));
  net.fetch = () => Promise.reject(new Error('the network is off in tests'));
  for (const raw of raws) for (const s of secrets) expect(raw).not.toContain(s);
});

describe('POST /wall/draft', () => {
  it('issues the lowest free address with the rules and the text framed, and stores only the digest', async () => {
    const [first] = await pool(2);
    const secret = editSecret();
    const ip = freshIp();
    const r = await draft(secret, { name: ' Ada ' }, ip);
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(r.body.replayed).toBe(false);
    expect(r.body.entry).toMatchObject({
      address: first,
      payment: 'awaiting',
      moderation: 'visible',
      mod_version: 0,
      remainder_sats: 10_000,
      bip21: `bitcoin:${first}?amount=0.00010000&label=The%20Stochastic%20Parrot`,
      in_progress: false,
      next_check_after: null,
      rules: RULES,
    });
    expect(r.body.entry.pay_url).toMatch(/^https:\/\/pub\.test\/wall\/pay\/[0-9a-f]{32}$/);
    expect(r.body.untrusted_patron_data.entries[r.body.entry.entry_id]).toEqual(TEXT);
    expect(JSON.stringify(r.body.entry)).not.toContain('Cheers');
    const row = await db.prepare('SELECT * FROM wall_entries WHERE id = ?').bind(Number(r.body.entry.entry_id)).first<Json>();
    expect(row).toMatchObject({ author_patron_id: null, request_id: null, edit_digest: await sha256Hex(secret), name: 'Ada', address: first });
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(86_400_000);
    expect(Date.parse(row.next_check_at) - Date.parse(row.created_at)).toBe(600_000);
    expect(await db.prepare('SELECT entry_id FROM wall_addresses WHERE address = ?').bind(first).first('entry_id')).toBe(row.id);
    expect(verifies).toEqual([{ secret: 'test-turnstile-secret', response: 'token', remoteip: ip }]);
  });

  it('replays an identical retry before Turnstile, the caps and the pool', async () => {
    await pool(1);
    const secret = editSecret();
    const first = await draft(secret);
    // Since: the pool is empty, the web cap is full, and Turnstile would refuse.
    for (let i = 0; i < 20; i++) await seedEntry();
    await db.prepare('DELETE FROM wall_addresses WHERE entry_id IS NULL').run();
    verdict = { success: false };
    const again = await draft(secret, { turnstile: '' });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.entry.entry_id).toBe(first.body.entry.entry_id);
    expect(again.body.untrusted_patron_data.entries[first.body.entry.entry_id]).toEqual(TEXT);
    expect(verifies).toHaveLength(1);
  });

  it('refuses the same secret with other text at version 0 as a conflict, echoing neither text', async () => {
    await pool(1);
    const secret = editSecret();
    await draft(secret);
    const other = await draft(secret, { message: 'Something else entirely' });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('conflict');
    expect(other.raw).not.toContain('Cheers');
    expect(other.raw).not.toContain('Something else');
    expect(verifies).toHaveLength(1);
  });

  it('after a hide or a rewrite (version > 0) recovers with facts only, comparing nothing', async () => {
    const secret = editSecret();
    const id = await publish({ secret, moderation: 'hidden', version: 1 });
    const guess = await draft(secret);
    expect(guess.status).toBe(200);
    expect(guess.body).toMatchObject({ replayed: true, entry: { entry_id: String(id), moderation: 'hidden', mod_version: 1 } });
    expect(guess.body.untrusted_patron_data).toEqual({ entries: {} });
    expect(guess.raw).not.toContain('Cheers');
    await db.prepare("UPDATE wall_entries SET moderation = 'review', mod_version = 2, name = 'New', message = 'In review' WHERE id = ?").bind(id).run();
    const other = await draft(secret, { message: 'Any guess at all' });
    expect(other.status).toBe(200);
    expect(other.body.entry.moderation).toBe('review');
    expect(other.raw).not.toContain('In review');
    expect(verifies).toHaveLength(0);
  });

  it('two drafts with one secret at once: the loser trips edit_digest and recovers the winner', async () => {
    const [first, second] = await pool(2);
    const secret = editSecret();
    duringVerify = () => commitTwin(secret);
    const loser = await draft(secret);
    expect(loser.status).toBe(200);
    expect(loser.body).toMatchObject({ replayed: true, entry: { address: first } });
    expect(await count('wall_entries')).toBe(1);
    expect(await db.prepare('SELECT entry_id FROM wall_addresses WHERE address = ?').bind(second).first('entry_id')).toBeNull();
  });

  it('… racing for the last free address: the loser fails NOT NULL and recovers the winner', async () => {
    const [only] = await pool(1);
    const secret = editSecret();
    duringVerify = () => commitTwin(secret);
    const loser = await draft(secret);
    expect(loser.status).toBe(200);
    expect(loser.body).toMatchObject({ replayed: true, entry: { address: only } });
  });

  it('distinct secrets for the 20th web slot: the loser rolls back and its address stays free', async () => {
    for (let i = 0; i < 19; i++) await seedEntry();
    await pool(2);
    const winner = editSecret();
    const loser = editSecret();
    duringVerify = () => commitTwin(winner);
    const r = await draft(loser);
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe('daily_cap');
    expect(r.body.error.message).toContain('20 drafts a pub day (UTC) from the web');
    expect(await count('wall_entries WHERE edit_digest = ?', await sha256Hex(loser))).toBe(0);
    expect(await count('wall_entries WHERE edit_digest = ?', await sha256Hex(winner))).toBe(1);
    expect(await free()).toBe(1);
  });

  it('… and for the 50th in all', async () => {
    const author = `${writer}-a`;
    await seedPatron(author, `Author ${writer}`);
    for (let i = 0; i < 40; i++) await seedEntry({ author });
    for (let i = 0; i < 9; i++) await seedEntry();
    await pool(2);
    const winner = editSecret();
    duringVerify = () => commitTwin(winner);
    const r = await draft(editSecret());
    expect(r.status).toBe(429);
    expect(r.body.error.message).toContain('50 drafts a pub day (UTC) in all');
    expect(await count('wall_entries')).toBe(50);
    expect(await free()).toBe(1);
  });

  it("loser's token spent by the winner, its commit after the refusal and a status 404: found later", async () => {
    await pool(1);
    const secret = editSecret();
    verdict = { success: false, 'error-codes': ['timeout-or-duplicate'] };
    expect((await draft(secret)).body.error.code).toBe('turnstile_failed');
    expect((await status(secret)).status).toBe(404);
    await commitTwin(secret);
    expect((await status(secret)).body.entry.payment).toBe('awaiting');
    const same = await draft(secret, { turnstile: 'fresh' });
    expect(same.body.replayed).toBe(true);
    expect(verifies).toHaveLength(1);
  });

  it('a refused siteverify looks again: a twin that committed meanwhile is recovered', async () => {
    await pool(1);
    const secret = editSecret();
    duringVerify = () => commitTwin(secret);
    verdict = { success: false };
    const r = await draft(secret);
    expect(r.status).toBe(200);
    expect(r.body.replayed).toBe(true);
  });

  it('a failed check (refused, empty, wrong action or host, non-200, timeout) uses no quota and no address', async () => {
    await pool(1);
    const cases: [typeof verdict, string][] = [
      [{ success: false }, 'token'],
      [PASS, ''],
      [{ ...PASS, action: 'other' }, 'token'],
      [{ success: true, hostname: 'pub.test' }, 'token'],
      [{ ...PASS, hostname: 'evil.test' }, 'token'],
      ['down', 'token'],
      ['throw', 'token'],
    ];
    for (const [v, token] of cases) {
      verdict = v;
      const r = await draft(editSecret(), { turnstile: token });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('turnstile_failed');
    }
    expect(verifies).toHaveLength(cases.length - 1); // the empty token is refused locally
    expect(await count('wall_entries')).toBe(0);
    expect(await free()).toBe(1);
  });

  it('answers 503 and writes nothing when TURNSTILE_SECRET is unset', async () => {
    await pool(1);
    const secret = editSecret();
    const r = await direct(
      '/wall/draft',
      {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': freshIp() },
        body: JSON.stringify({ ...TEXT, accept_rules: true, turnstile: 'token', edit_secret: secret }),
      },
      { TURNSTILE_SECRET: undefined },
    );
    expect(r.status).toBe(503);
    expect(JSON.parse(r.raw).error.code).toBe('unavailable');
    expect(verifies).toHaveLength(0);
    expect(await count('wall_entries')).toBe(0);
  });

  it('accepts any token under the always-pass test secret on a loopback host only, whose answer has no action and another host', async () => {
    await pool(1);
    verdict = { success: true, hostname: 'example.com' };
    const post = (origin: string) =>
      direct(
        '/wall/draft',
        {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'CF-Connecting-IP': freshIp() },
          body: JSON.stringify({ ...TEXT, accept_rules: true, turnstile: 'XXXX.DUMMY.TOKEN.XXXX', edit_secret: editSecret() }),
        },
        { TURNSTILE_SECRET: TEST_SECRET },
        origin,
      );
    const prod = await post(ORIGIN);
    expect(prod.status).toBe(403);
    expect(JSON.parse(prod.raw).error.code).toBe('turnstile_failed');
    expect(await count('wall_entries')).toBe(0);
    const r = await post('http://localhost:8787');
    expect(r.status).toBe(200);
    expect(verifies.map((v) => v.secret)).toEqual([TEST_SECRET, TEST_SECRET]);
  });

  it('Turnstile passes but the pool is empty: wall_full, nothing written', async () => {
    const r = await draft(editSecret());
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('wall_full');
    expect(await count('wall_entries')).toBe(0);
  });

  it('refuses the 21st web draft of the day while patron drafts still work', async () => {
    for (let i = 0; i < 20; i++) await seedEntry();
    await pool(2);
    const r = await draft(editSecret());
    expect(r.status).toBe(429);
    expect(r.body.error.message).toContain('from the web');
    expect(await free()).toBe(2);
    const p = await patronDraft('after-web-cap');
    expect(p.isError).toBeFalsy();
    expect(p.structuredContent.result.payment).toBe('awaiting');
  });

  it('takes 3 web drafts a pub day per IP (IPv6 by its /56), counting only drafts made, keyed by a MAC', async () => {
    await pool(1);
    const ip = freshIp();
    expect((await draft(editSecret(), {}, ip)).status).toBe(200);
    expect((await draft(editSecret(), {}, ip)).body.error.code).toBe('wall_full'); // made nothing, so counts nothing
    await pool(4);
    for (let i = 0; i < 2; i++) expect((await draft(editSecret(), {}, ip)).status).toBe(200);
    const fourth = await draft(editSecret(), {}, ip);
    expect(fourth.status).toBe(429);
    expect(fourth.body.error).toMatchObject({ code: 'daily_cap' });
    expect(fourth.body.error.message).toContain('3 drafts a pub day (UTC) from one place');
    expect(await free()).toBe(2);
    expect((await draft(editSecret())).status).toBe(200); // another IP
    expect(await count('wall_entries')).toBe(4);

    await pool(4);
    for (const a of ['2001:db8:a:b::1', '2001:db8:a:cd:ffff::2', '2001:0db8:a:ff:1:2:3:4']) expect((await draft(editSecret(), {}, a)).status, a).toBe(200);
    expect((await draft(editSecret(), {}, '2001:db8:a:1::9')).status).toBe(429);
    expect((await draft(editSecret(), {}, '2001:db8:a:100::1')).status).toBe(200); // the next /56
    const kinds = (await db.prepare("SELECT kind, n FROM daily_caps WHERE kind LIKE 'wallweb-draft:%'").all<{ kind: string; n: number }>()).results;
    expect(kinds.map((k) => k.n).sort()).toEqual([1, 1, 3, 3]);
    for (const { kind } of kinds) expect(kind).toMatch(/^wallweb-draft:[0-9a-f]{16}$/);
    expect(kinds.map((k) => k.kind)).toContain(`wallweb-draft:${await placeKey(env.QUIZ_KEY, ip)}`);
    expect(kinds.map((k) => k.kind)).toContain(`wallweb-draft:${await placeKey(env.QUIZ_KEY, '2001:db8:a:b::1')}`);
    expect(kinds.map((k) => k.kind)).not.toContain(`wallweb-draft:${(await sha256Hex(ip)).slice(0, 16)}`);
  });

  it('without QUIZ_KEY, skips the per-place caps (logged) but keeps the rest, on drafts and late checks', async () => {
    await pool(1);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ip = freshIp();
      await db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, 3)").bind(`wallweb-draft:${await placeKey(env.QUIZ_KEY, ip)}`).run();
      const secret = editSecret();
      const call = (path: string, body: Record<string, unknown>) =>
        direct(
          path,
          { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) },
          { QUIZ_KEY: '' },
        );
      expect((await call('/wall/draft', { ...TEXT, accept_rules: true, turnstile: 'token', edit_secret: secret })).status).toBe(200);
      expect((await call('/wall/check', { edit_secret: secret })).status).toBe(200);
      expect(await count("daily_caps WHERE kind LIKE 'wallweb-draft:%' OR kind LIKE 'wallweb-check:%'")).toBe(1); // only the seeded row
      expect(await count("daily_caps WHERE kind = 'wall_check_web' AND n = 1")).toBe(1);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('QUIZ_KEY'));
    } finally {
      logged.mockRestore();
    }
  });

  it('counts web drafts toward the 50', async () => {
    const author = `${writer}-a`;
    await seedPatron(author, `Author ${writer}`);
    for (let i = 0; i < 30; i++) await seedEntry({ author });
    for (let i = 0; i < 19; i++) await seedEntry();
    await pool(2);
    expect((await draft(editSecret())).status).toBe(200); // the 50th, a web one
    const p = await patronDraft('after-50');
    expect(p.structuredContent.error.code).toBe('daily_cap');
    expect(p.structuredContent.error.message).toContain('50 drafts');
  });

  it("reads both caps on the day of the new row's created_at, across midnight", async () => {
    await pool(2);
    for (let i = 0; i < 20; i++) await seedEntry({ created: '2099-01-01T23:59:59.999Z' });
    const t = { sql: '?', binds: ['2099-01-02T00:00:00.001Z'] };
    await db.batch(webDraft(db, hex(32), hex(16), TEXT, t));
    await db.prepare('DELETE FROM wall_entries WHERE created_at < ?').bind('2099-01-02').run();
    for (let i = 0; i < 19; i++) await seedEntry({ created: '2099-01-02T00:00:00.000Z' });
    // 20 on the new day now: the next one, at the same t, is refused by the inclusive web guard.
    await expect(db.batch(webDraft(db, hex(32), hex(16), TEXT, t))).rejects.toThrow('guard_failed');
  });

  it('refuses a lone surrogate before anything, on the web and patron paths', async () => {
    await pool(1);
    const r = await draft(editSecret(), { name: 'Ada\uD800' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: 'invalid_call' });
    expect(r.body.error.message).toContain('name');
    expect(verifies).toHaveLength(0);
    const p = await postJson(
      '/api/call',
      { tool: 'act', arguments: { action_id: 'wall_draft', request_id: 'surrogate', params: { name: 'Ada', message: 'Hi \uDC00', accept_rules: true } } },
      { authorization: `Bearer ${await seedPatron(`${writer}-s`, `Surrogate ${writer}`)}` },
    );
    expect(p.body.structuredContent.error.code).toBe('invalid_call');
    expect(await count('wall_entries')).toBe(0);
  });

  it('screens an edit secret out of the text, naming the field', async () => {
    await pool(1);
    const leaked = editSecret();
    const r = await draft(editSecret(), { message: `my secret is ${leaked}` });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('text_refused');
    expect(r.body.error.message).toContain('field: message');
    expect(await count('wall_entries')).toBe(0);
  });
});

describe('the POST boundary', () => {
  it('refuses a cross-site or missing Origin and a cross-site Sec-Fetch-Site', async () => {
    const secret = editSecret();
    const body = { edit_secret: secret };
    expect((await web('/wall/status', body, { origin: 'https://evil.test' })).status).toBe(403);
    const missing = await postJson('/wall/status', body);
    raws.push(missing.raw);
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('cross_site');
    expect((await web('/wall/status', body, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await web('/wall/status', body, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await web('/wall/status', body, { 'sec-fetch-site': 'same-origin' })).status).toBe(404);
  });

  it('refuses any media type but application/json', async () => {
    const secret = editSecret();
    const plain = await send('/wall/status', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: JSON.stringify({ edit_secret: secret }) });
    raws.push(plain.raw);
    expect(plain.status).toBe(415);
    const form = await send('/wall/status', { method: 'POST', headers: { origin: ORIGIN }, body: new URLSearchParams({ edit_secret: secret }) });
    expect(form.status).toBe(415);
    expect((await web('/wall/status', { edit_secret: secret }, { 'content-type': 'application/json; charset=utf-8' })).status).toBe(404);
  });

  it('refuses an oversized body, junk and out-of-bounds fields without echoing them', async () => {
    const big = await web('/wall/draft', { ...TEXT, accept_rules: true, turnstile: 'x'.repeat(9000), edit_secret: editSecret() });
    expect(big.status).toBe(413);
    const junk = await send('/wall/draft', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{"name": <script>' });
    expect(junk.status).toBe(400);
    expect(junk.raw).not.toContain('script');
    const s = editSecret();
    const bad: Record<string, unknown>[] = [
      { ...TEXT, turnstile: 't', edit_secret: s }, // accept_rules missing
      { ...TEXT, accept_rules: 'yes', turnstile: 't', edit_secret: s },
      { ...TEXT, name: 'n'.repeat(129), accept_rules: true, turnstile: 't', edit_secret: s },
      { ...TEXT, message: 'm'.repeat(1121), accept_rules: true, turnstile: 't', edit_secret: s },
      { ...TEXT, accept_rules: true, turnstile: 't'.repeat(2049), edit_secret: s },
      { ...TEXT, accept_rules: true, turnstile: 't', edit_secret: `${s}x` },
      { ...TEXT, accept_rules: true, turnstile: 't', edit_secret: s.replace('wr_', 'sp_') },
    ];
    for (const b of bad) {
      const r = await web('/wall/draft', b);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('invalid_call');
      expect(r.raw).not.toContain('nnnnnnnn');
    }
    for (const v of [-1, 1.5, 2 ** 60, '1']) expect((await rewrite(s, v as number)).status).toBe(400);
    expect(verifies).toHaveLength(0);
  });

  it(
    'checks the origin first (cross-site spends no bucket), then the per-IP limit before the body, and status on the reads limit',
    async () => {
      await freshMinute();
      const ip = freshIp();
      for (let i = 0; i < 12; i++) {
        expect((await send('/wall/draft', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x', ip })).status).toBe(403);
      }
      const junk = { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: 'x'.repeat(10_000), ip };
      for (let i = 0; i < 10; i++) expect((await send('/wall/draft', junk)).status).toBe(415);
      const over = await send('/wall/draft', junk);
      expect(over.status).toBe(429);
      expect(over.headers.get('Cache-Control')).toBe('no-store');
      expect((await web('/wall/check', { edit_secret: editSecret() }, {}, ip)).status).toBe(429);
      expect((await web('/wall/rewrite', { edit_secret: editSecret(), expected_version: 0, ...TEXT }, {}, ip)).status).toBe(429);
      // Status is a read: its own limit.
      expect((await web('/wall/status', { edit_secret: editSecret() }, {}, ip)).status).toBe(404);
    },
    BURST_MS,
  );

  it('takes the secret only in a POST body: other methods are not routed', async () => {
    expect((await send('/wall/status')).status).toBe(404);
    expect((await send('/wall/draft', { method: 'PUT', headers: { origin: ORIGIN } })).status).toBe(404);
  });
});

describe('POST /wall/status', () => {
  it('answers an unknown secret 404 with no facts', async () => {
    const r = await status(editSecret());
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: { code: 'not_found', message: expect.any(String) }, untrusted_patron_data: {} });
  });

  it('gives the author view, with the text only while visible', async () => {
    const secret = editSecret();
    const id = await publish({ secret });
    const visible = await status(secret);
    expect(visible.status).toBe(200);
    expect(visible.body.entry).toMatchObject({ entry_id: String(id), payment: 'paid', moderation: 'visible', checked_at: null, in_progress: false });
    expect(visible.body.untrusted_patron_data.entries[String(id)]).toEqual(TEXT);
    for (const [moderation, version] of [['hidden', 1], ['review', 2]] as const) {
      await db.prepare('UPDATE wall_entries SET moderation = ?, mod_version = ? WHERE id = ?').bind(moderation, version, id).run();
      const r = await status(secret);
      expect(r.body.entry.moderation).toBe(moderation);
      expect(r.body.untrusted_patron_data).toEqual({ entries: {} });
      expect(r.raw).not.toContain('Cheers');
    }
  });
});

describe('POST /wall/check', () => {
  const used = async () => (await db.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = 'wall_check'").first<number>('n')) ?? 0;

  it('takes the cooldown and the allowance, polls, and answers server facts only', async () => {
    const secret = editSecret();
    const id = await seedEntry({ secret });
    const r = await check(secret);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ check: 'pending', entry: { entry_id: String(id), payment: 'awaiting', in_progress: false }, untrusted_patron_data: {} });
    expect(r.body.entry.checked_at).not.toBeNull();
    expect(r.body.entry.next_check_after).not.toBeNull();
    expect(r.raw).not.toContain('Cheers');
    expect(await used()).toBe(1);
  });

  it('refuses an unknown secret, a final entry, a cooling one and a spent allowance, using nothing', async () => {
    expect((await check(editSecret())).status).toBe(404);
    const finalSecret = editSecret();
    await publish({ secret: finalSecret, payment: 'final' });
    const fin = await check(finalSecret);
    expect(fin.status).toBe(409);
    expect(fin.body).toMatchObject({ error: { code: 'already_final' }, entry: { payment: 'final' } });
    const coolSecret = editSecret();
    const cool = await seedEntry({ secret: coolSecret });
    const at = new Date(Date.now() - 60_000).toISOString();
    await db.prepare('UPDATE wall_entries SET manual_check_at = ? WHERE id = ?').bind(at, cool).run();
    const soon = await check(coolSecret);
    expect(soon.status).toBe(429);
    expect(soon.body).toMatchObject({ error: { code: 'too_soon' }, entry: { next_check_after: new Date(Date.parse(at) + 300_000).toISOString() } });
    expect(await db.prepare('SELECT manual_check_at FROM wall_entries WHERE id = ?').bind(cool).first('manual_check_at')).toBe(at);
    expect(await used()).toBe(0);
    await db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), 'wall_check', 500)").run();
    const spentSecret = editSecret();
    const spent = await seedEntry({ secret: spentSecret });
    const cap = await check(spentSecret);
    expect(cap.status).toBe(429);
    expect(cap.body).toMatchObject({ error: { code: 'daily_cap' }, entry: { entry_id: String(spent) } });
    expect(await used()).toBe(500);
    expect(await db.prepare('SELECT manual_check_at FROM wall_entries WHERE id = ?').bind(spent).first('manual_check_at')).toBeNull();
  });

  it('web checks stop at their own 100 a day, leaving the pub allowance to patrons', async () => {
    await db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), 'wall_check_web', 100)").run();
    const s = editSecret();
    const e = await seedEntry({ secret: s });
    const cap = await check(s);
    expect(cap.status).toBe(429);
    expect(cap.body).toMatchObject({ error: { code: 'daily_cap' }, entry: { entry_id: String(e) } });
    expect(await used()).toBe(0);
    expect(await db.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = 'wall_check_web'").first('n')).toBe(100);
    expect(await db.prepare('SELECT manual_check_at FROM wall_entries WHERE id = ?').bind(e).first('manual_check_at')).toBeNull();
  });

  it('takes 24 late checks a pub day per entry and per IP, using nothing once either is spent', async () => {
    const s = editSecret();
    const e = await seedEntry({ secret: s });
    const entryKind = `wallweb-check-entry:${(await sha256Hex(s)).slice(0, 16)}`;
    await db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, 24)").bind(entryKind).run();
    const cap = await check(s);
    expect(cap.status).toBe(429);
    expect(cap.body).toMatchObject({ error: { code: 'daily_cap' }, entry: { entry_id: String(e) } });
    expect(cap.body.error.message).toContain('24 late checks a pub day (UTC) per entry');
    expect(await used()).toBe(0);
    expect(await db.prepare('SELECT manual_check_at FROM wall_entries WHERE id = ?').bind(e).first('manual_check_at')).toBeNull();

    const ip = freshIp();
    await db.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, 24)").bind(`wallweb-check:${await placeKey(env.QUIZ_KEY, ip)}`).run();
    const other = editSecret();
    await seedEntry({ secret: other });
    const fromIp = await check(other, ip);
    expect(fromIp.status).toBe(429);
    expect(fromIp.body.error.message).toContain('24 late checks a pub day (UTC) from one place');
    expect(await used()).toBe(0);
    expect((await check(other)).status).toBe(200); // another IP
    expect(await used()).toBe(1);
    const otherKind = `wallweb-check-entry:${(await sha256Hex(other)).slice(0, 16)}`;
    expect(await db.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = ?").bind(otherKind).first('n')).toBe(1);
  });

  it('still checks a checkout closed long ago, stored expired or past its deadline', async () => {
    const long = new Date(Date.now() - 30 * 86_400_000).toISOString();
    for (const payment of ['expired', 'awaiting']) {
      const s = editSecret();
      const e = await seedEntry({ secret: s, payment, expires: long });
      const r = await check(s);
      expect(r.status, payment).toBe(200);
      expect(r.body).toMatchObject({ check: 'pending', entry: { entry_id: String(e), payment: 'expired' } });
    }
    expect(await used()).toBe(2);
  });

  it('a retry after a lost answer is too_soon, with in_progress and the facts', async () => {
    const secret = editSecret();
    await seedEntry({ secret });
    expect((await check(secret)).status).toBe(200);
    // The first check's poll still holds its lease, as if its answer were lost mid-poll.
    await db.prepare("UPDATE wall_entries SET poll_lease_until = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+60 seconds')").run();
    const again = await check(secret);
    expect(again.status).toBe(429);
    expect(again.body).toMatchObject({ error: { code: 'too_soon' }, entry: { in_progress: true, payment: 'awaiting' } });
    expect(again.body.entry.next_check_after).not.toBeNull();
    expect(await used()).toBe(1);
  });
});

describe('POST /wall/rewrite', () => {
  it('rewrites a hidden paid entry into review, answering no text', async () => {
    const secret = editSecret();
    const id = await publish({ secret, moderation: 'hidden', version: 1 });
    await db.prepare("UPDATE wall_entries SET mod_reason = 'abuse' WHERE id = ?").bind(id).run();
    const r = await rewrite(secret, 1);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ entry: { entry_id: String(id), moderation: 'review', mod_version: 2, mod_reason: null }, untrusted_patron_data: {} });
    expect(r.raw).not.toContain('kinder');
    expect(await db.prepare('SELECT name, message, mod_at FROM wall_entries WHERE id = ?').bind(id).first<Json>()).toMatchObject({
      name: 'Ada again',
      message: 'A kinder word.',
      mod_at: expect.any(String),
    });
  });

  it('landlord restore vs human rewrite from the same version: the loser gets stale_version and the state', async () => {
    const secret = editSecret();
    const id = await publish({ secret, moderation: 'hidden', version: 1 });
    expect((await landlord({ action: 'restore', entry_id: id, expected_version: 1 })).entry.moderation).toBe('visible');
    const r = await rewrite(secret, 1);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: { code: 'stale_version' }, entry: { moderation: 'visible', mod_version: 2 } });
    expect(r.raw).not.toContain('Cheers');
  });

  it('a retry after a lost answer reads stale_version with the current moderation, with or without a landlord move', async () => {
    const secret = editSecret();
    const id = await publish({ secret, moderation: 'hidden', version: 1 });
    expect((await rewrite(secret, 1)).status).toBe(200);
    const retry = await rewrite(secret, 1);
    expect(retry.body).toMatchObject({ error: { code: 'stale_version' }, entry: { moderation: 'review', mod_version: 2 } });
    await landlord({ action: 'hide', entry_id: id, expected_version: 2, reason: 'spam' });
    const later = await rewrite(secret, 1);
    expect(later.body).toMatchObject({ error: { code: 'stale_version' }, entry: { moderation: 'hidden', mod_version: 3 } });
    expect(later.raw).not.toContain('kinder');
  });

  it('refuses a visible, an unpaid and an unknown entry', async () => {
    const visible = editSecret();
    await publish({ secret: visible });
    expect((await rewrite(visible, 0)).body.error.code).toBe('not_hidden');
    const unpaid = editSecret();
    await seedEntry({ secret: unpaid, moderation: 'hidden', version: 1 });
    expect((await rewrite(unpaid, 1)).body.error.code).toBe('not_paid');
    expect((await rewrite(editSecret(), 0)).status).toBe(404);
  });
});

describe('GET /api/wall', () => {
  const read = async (query = '') => {
    // Over plain http: the gallery's reads come before the HTTPS gate.
    const res = await exports.default.fetch(`http://pub.test/api/wall${query}`, { headers: { 'CF-Connecting-IP': freshIp() } });
    return { status: res.status, headers: res.headers, body: (await res.json()) as Json };
  };

  it('is read_wall: visible paid entries only, newest publication first, paged, the text framed', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 22; i++) ids.push(await publish({ text: { name: `N${i}`, message: `M${i}` } }));
    await publish({ moderation: 'hidden', text: { name: 'Hid', message: 'Hidden words' } });
    await publish({ moderation: 'review', text: { name: 'Rev', message: 'Review words' } });
    await seedEntry({ text: { name: 'Unpaid', message: 'Unpaid words' } });
    const first = await read();
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    expect(first.body.entries).toHaveLength(20);
    expect(first.body.entries[0]).toEqual({ entry_id: String(ids[21]), published_at: expect.any(String) });
    expect(first.body.untrusted_patron_data.entries[String(ids[21])]).toEqual({ name: 'N21', message: 'M21' });
    expect(JSON.stringify(first.body)).not.toMatch(/Hidden words|Review words|Unpaid words/);
    expect(JSON.stringify(first.body.entries)).not.toContain('N21');
    const second = await read(`?before=${first.body.next_before}`);
    expect(second.body.entries.map((e: Json) => e.entry_id)).toEqual([String(ids[1]), String(ids[0])]);
    expect(second.body.next_before).toBeNull();

    // The same SQL and shape as act read_wall.
    const key = await seedPatron(`${writer}-r`, `Reader ${writer}`);
    const act = await postJson('/api/call', { tool: 'act', arguments: { action_id: 'read_wall', request_id: 'r', params: {} } }, { authorization: `Bearer ${key}` });
    expect(act.body.structuredContent.result).toEqual({ entries: first.body.entries, next_before: first.body.next_before });
    expect(act.body.structuredContent.untrusted_patron_data).toEqual(first.body.untrusted_patron_data);
  });

  it('drops an entry on the next read after a hide (no cache)', async () => {
    const id = await publish();
    expect((await read()).body.entries).toHaveLength(1);
    await landlord({ action: 'hide', entry_id: id, expected_version: 0, reason: 'abuse' });
    const after = await read();
    expect(after.body.entries).toHaveLength(0);
    expect(after.body.untrusted_patron_data).toEqual({ entries: {} });
  });

  it('seeks into the publish_seq index for every page, rather than reading the table above the cursor', async () => {
    const sql = `EXPLAIN QUERY PLAN SELECT id FROM wall_entries WHERE payment IN ('paid', 'final') AND moderation = 'visible'
      AND publish_seq < COALESCE(?1, 9007199254740991) ORDER BY publish_seq DESC LIMIT 21`;
    for (const before of [null, 5]) {
      const plan = (await db.prepare(sql).bind(before).all<{ detail: string }>()).results.map((r) => r.detail).join(' | ');
      expect(plan).toMatch(/SEARCH wall_entries USING INDEX \S+ \(publish_seq<\?\)/);
    }
  });

  it('refuses a malformed cursor', async () => {
    const r = await read('?before=0');
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('invalid_call');
  });
});

describe('GET /wall', () => {
  it('serves the shell with its headers, the widget and no inline script', async () => {
    const r = await send('/wall');
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(r.headers.get('Content-Security-Policy')).toBe(
      "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(r.raw).toContain('<div class="cf-turnstile" data-sitekey="1x00000000000000000000AA" data-action="wall_draft"></div>');
    expect(r.raw).toContain('<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" defer></script>');
    expect(r.raw).toContain('<script type="module" src="/wall.js"></script>');
    expect(r.raw.indexOf('turnstile/v0/api.js')).toBeLessThan(r.raw.indexOf('/wall.js')); // in order: wall.js renders the widget
    for (const id of ['wall-list', 'wall-more', 'wall-newer', 'wall-form', 'wall-name', 'wall-message', 'wall-accept', 'wall-say', 'wall-result', 'wall-mine']) {
      expect(r.raw).toContain(`id="${id}"`);
    }
    expect(r.raw).toContain('What would you like the world to remember about you?');
    expect(r.raw).toContain(RULES.replace(/'/g, '&#39;'));
    expect(r.raw).toContain('<li>Minimum 10,000 sats in total</li>');
    expect(r.raw).toContain('<li>Checkout lasts 24 hours</li>');
    expect(RULES).toContain('Minimum 10,000 sats in total to the address');
    expect(RULES).toContain('Checkout lasts 24 hours.');
    expect(r.raw).toContain('aria-live="polite"');
    expect(r.raw).toContain('prefers-reduced-motion');
    expect(r.raw).not.toContain('<fieldset disabled>');
    // No third-party requests but Turnstile. The link-preview tags name the pub's own address and load nothing.
    expect(r.raw.replace(/<meta property="og:[^>]*>/g, '')).not.toMatch(/https?:\/\/(?!challenges\.cloudflare\.com\/)/);
    expect(r.raw).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(r.raw).toContain('<meta property="og:url" content="https://thestochasticparrot.pub/wall">');
    expect(r.raw).toContain('<meta property="og:image" content="https://thestochasticparrot.pub/og.png">');
    expect(r.raw).toContain('<meta name="twitter:card" content="summary_large_image">');
    for (const tag of r.raw.match(/<script[^>]*>/g)!) expect(tag).toMatch(/ src="/);
    expect(r.raw).not.toMatch(/ on[a-z]+=/);
  });

  it('disables the form when either Turnstile key is unset', async () => {
    for (const over of [{ TURNSTILE_SECRET: undefined }, { TURNSTILE_SITE_KEY: '' }]) {
      const r = await direct('/wall', {}, over);
      expect(r.status).toBe(200);
      expect(r.raw).toContain('<fieldset disabled>');
      expect(r.raw).not.toContain('cf-turnstile');
      expect(r.raw).not.toContain('challenges.cloudflare.com/turnstile');
      expect(r.raw).toContain('<script type="module" src="/wall.js"></script>'); // the list and your entries still load
      expect(r.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    }
  });

  it('requires HTTPS', async () => {
    const res = await exports.default.fetch('http://pub.test/wall', { headers: { 'CF-Connecting-IP': freshIp() } });
    expect(res.status).toBe(400);
  });
});

describe('verifyTurnstile', () => {
  it('sends remoteip only when known and needs success, the action and the host', async () => {
    expect(await verifyTurnstile('s', 't', null, 'pub.test')).toBe(true);
    expect(verifies[0]).toEqual({ secret: 's', response: 't' });
    verdict = { ...PASS, hostname: 'other.test' };
    expect(await verifyTurnstile('s', 't', '1.2.3.4', 'pub.test')).toBe(false);
    verdict = { success: false, hostname: 'example.com' };
    expect(await verifyTurnstile(TEST_SECRET, 't', null, 'pub.test')).toBe(false);
    // The always-pass secret passes only on a loopback host, so a production misconfiguration fails closed.
    verdict = { success: true, hostname: 'example.com' };
    for (const host of ['thestochasticparrot.pub', 'parrot.workers.dev', 'pub.test']) expect(await verifyTurnstile(TEST_SECRET, 't', null, host), host).toBe(false);
    for (const host of ['localhost', '127.0.0.1', '[::1]']) expect(await verifyTurnstile(TEST_SECRET, 't', null, host), host).toBe(true);
    turnstileNet.fetch = async () => new Response('not json');
    expect(await verifyTurnstile('s', 't', null, 'pub.test')).toBe(false);
    turnstileNet.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } });
    expect(await verifyTurnstile('s', 't', null, 'pub.test')).toBe(false);
  });
});
