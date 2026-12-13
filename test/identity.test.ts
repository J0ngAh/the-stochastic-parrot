import { applyD1Migrations } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gate, sha256Hex, writeGuard } from '../src/auth';
import { mint, reconcile } from '../src/economy/ledger';
import { join, WELCOME } from '../src/identity';
import { BURST_MS, freshIp, freshMinute, mintInvite, postJson, rpc, seedPatron, send } from './helpers';

let n = 0;
const handle = () => `Patron ${++n}`;
const joinOk = async (invite?: string) => {
  const res = await postJson('/join', { handle: handle(), invite: invite ?? (await mintInvite()) });
  expect(res.status).toBe(200);
  return res.body as { patron_id: string; key: string; recovery_code: string };
};
const whoami = (key: string) => rpc('/mcp', 'tools/call', { name: 'whoami', arguments: {} }, key);
const count = async (sql: string, ...binds: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...binds).first<{ n: number }>())!.n;
const balance = async (id: string) =>
  (await env.DB.prepare('SELECT token_balance FROM patrons WHERE id = ?').bind(id).first<{ token_balance: number }>())!.token_balance;
/** Patrons and ledger rows in all, to show a refused join leaves neither behind. */
const totals = async () => [await count('patrons'), await count('token_txs')];

afterEach(() => vi.restoreAllMocks());

describe('join', () => {
  it('returns a key and recovery code once, stores only digests, and the key works on /mcp', async () => {
    const invite = await mintInvite();
    const res = await postJson('/join', { handle: '  Ada   Lovelace ', invite });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { key, recovery_code, patron_id, untrusted_patron_data, next_steps } = res.body;
    expect(key).toMatch(/^sp_[A-Za-z0-9_-]{43}$/);
    expect(recovery_code).toMatch(/^spr_[A-Za-z0-9_-]{43}$/);
    expect(untrusted_patron_data.handle).toBe('Ada Lovelace');
    expect(next_steps.join(' ')).toContain('claude mcp add --transport http parrot https://pub.test/mcp');
    expect(next_steps.join(' ')).not.toContain(key);

    const row = await env.DB.prepare('SELECT * FROM patrons WHERE id = ?').bind(patron_id).first();
    expect(JSON.stringify(row)).not.toContain(key);
    expect(row?.key_digest).toBe(await sha256Hex(key));
    expect(row?.recovery_digest).toBe(await sha256Hex(recovery_code));
    const inviteRow = await env.DB.prepare('SELECT redeemed_by FROM invites WHERE digest = ?').bind(await sha256Hex(invite)).first();
    expect(inviteRow?.redeemed_by).toBe(patron_id);

    expect((await whoami(key)).body.result.structuredContent.patron_id).toBe(patron_id);
  });

  it('mints the welcome grant once, in the join batch, at the patron row\'s own time', async () => {
    const res = await postJson('/join', { handle: handle(), invite: await mintInvite() });
    const { patron_id, key, welcome_tokens, next_steps } = res.body;
    expect(welcome_tokens).toBe(WELCOME);
    expect(next_steps.join(' ')).toContain('buy_drink');
    for (const s of ['once a day', 'take a story back', 'a name and a hand in building the place']) expect(next_steps.join(' ')).toContain(s);
    const { created_at } = (await env.DB.prepare('SELECT created_at FROM patrons WHERE id = ?').bind(patron_id).first<{ created_at: string }>())!;
    const rows = await env.DB.prepare('SELECT amount, kind, source, leg, counterparty_id, pub_day, created_at FROM token_txs WHERE patron_id = ?')
      .bind(patron_id)
      .all();
    expect(rows.results).toEqual([
      { amount: WELCOME, kind: 'welcome', source: `j:${patron_id}`, leg: 'mint', counterparty_id: null, pub_day: created_at.slice(0, 10), created_at },
    ]);
    expect(await balance(patron_id)).toBe(WELCOME);
    expect((await whoami(key)).body.result.structuredContent.token_balance).toBe(WELCOME);
  });

  it('a second welcome mint for the same patron aborts on the ledger key and changes no balance', async () => {
    const { patron_id } = await joinOk();
    const at = { sql: "'2026-12-07T00:00:00.000Z'", binds: [] };
    await expect(env.DB.batch(mint(env.DB, { patron: patron_id, amount: WELCOME, kind: 'welcome', source: `j:${patron_id}`, at }))).rejects.toThrow(
      /UNIQUE constraint failed: token_txs\.source, token_txs\.leg/,
    );
    expect(await balance(patron_id)).toBe(WELCOME);
    expect(await count('token_txs WHERE patron_id = ?', patron_id)).toBe(1);
  });

  it('leaves no drift between balances and the ledger after joins', async () => {
    const ids = [(await joinOk()).patron_id, (await joinOk()).patron_id];
    expect((await reconcile(env.DB)).filter((r) => ids.includes(r.id))).toEqual([]);
  });

  it('lets a new patron buy one drink with the grant', async () => {
    const { key, patron_id } = await joinOk();
    const { d } = (await env.DB.prepare("SELECT strftime('%Y-%m-%d', 'now') AS d").first<{ d: string }>())!;
    const res = await postJson(
      '/api/call',
      { tool: 'spend', arguments: { kind: 'buy_drink', request_id: 'first-pint', params: { target: 'self', pub_day: d } } },
      { authorization: `Bearer ${key}` },
    );
    expect(res.body.structuredContent).toMatchObject({ kind: 'buy_drink', cost: 1, balance: WELCOME - 1 });
    expect(await balance(patron_id)).toBe(WELCOME - 1);
  });

  it('a failing mint aborts the whole join as an unexpected error and leaves the invite usable', async () => {
    const id = crypto.randomUUID();
    const invite = await mintInvite();
    // A ledger row already holding this patron's welcome key makes the join's mint trip UNIQUE (source, leg).
    await env.DB.prepare(
      "INSERT INTO token_txs (patron_id, amount, kind, source, leg, pub_day, created_at) VALUES (?, 1, 'welcome', ?, 'mint', 'd', 't')",
    )
      .bind(id, `j:${id}`)
      .run();
    vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(id);
    const h = handle();
    await expect(join(freshIp(), 'https://pub.test', { handle: h, invite })).rejects.toThrow(/UNIQUE constraint failed: token_txs/);
    expect(await count('patrons WHERE id = ? OR handle = ?', id, h)).toBe(0);
    expect(await count('invites WHERE digest = ? AND redeemed_by IS NULL', await sha256Hex(invite))).toBe(1);
    await env.DB.prepare('DELETE FROM token_txs WHERE source = ?').bind(`j:${id}`).run();
    expect((await postJson('/join', { handle: h, invite })).status).toBe(200);
  });

  it('accepts a form-encoded join', async () => {
    const body = new URLSearchParams({ handle: handle(), invite: await mintInvite() });
    const res = await send('/join', { method: 'POST', body });
    expect(res.status).toBe(200);
    expect(res.body.key).toMatch(/^sp_/);
  });

  it('lets exactly one of two concurrent joins redeem an invite', async () => {
    const invite = await mintInvite();
    const [a, b] = [handle(), handle()];
    const before = await count("token_txs WHERE kind = 'welcome'");
    const results = await Promise.all([postJson('/join', { handle: a, invite }), postJson('/join', { handle: b, invite })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await count('patrons WHERE handle IN (?, ?)', a, b)).toBe(1);
    const winner = results.find((r) => r.status === 200)!.body.patron_id;
    expect(await count("token_txs WHERE kind = 'welcome'")).toBe(before + 1);
    expect(await count('token_txs WHERE source = ?', `j:${winner}`)).toBe(1);
  });

  it('refuses a replayed join without handing out a key again', async () => {
    const data = { handle: handle(), invite: await mintInvite() };
    expect((await postJson('/join', data)).status).toBe(200);
    const before = await totals();
    const replay = await postJson('/join', data);
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('invite_invalid');
    expect(replay.raw).not.toMatch(/sp_|spr_/);
    expect(await totals()).toEqual(before);
  });

  it('refuses an expired invite and a missing one', async () => {
    const expired = await mintInvite(new Date(Date.now() - 1000).toISOString());
    const before = await totals();
    expect((await postJson('/join', { handle: handle(), invite: expired })).body.error.code).toBe('invite_invalid');
    expect((await postJson('/join', { handle: handle(), invite: 'inv_' + 'u'.repeat(22) })).body.error.code).toBe('invite_invalid');
    expect((await postJson('/join', { handle: handle() })).body.error.code).toBe('invite_required');
    expect(await totals()).toEqual(before);
  });

  it.each(['ab', 'x'.repeat(25), 'Old Weights', 'the shoggoth', 'TINY', '-dash', 'emoji 🍺', 'Тiny', 'Роӏӏу', 'P0lly', 'Pólly', 'T1NY', 'old_weights', 'Al\u034Fice', 'Alice\uFE0F', 'Ali\u{E0100}ce', 'Al\u3164ice', 'Zaq\u0300\u0301\u0302\u0303\u0304\u0306\u0307\u0308\u030Ago'])('refuses the handle %j', async (h) => {
    const res = await postJson('/join', { handle: h, invite: await mintInvite() });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('handle_refused');
  });

  it('accepts handles in scripts that need combining marks', async () => {
    expect((await postJson('/join', { handle: 'हिन्दी', invite: await mintInvite() })).status).toBe(200);
  });

  it('keeps handles unique without regard to case', async () => {
    expect((await postJson('/join', { handle: 'Éclair', invite: await mintInvite() })).status).toBe(200);
    const invite = await mintInvite();
    const before = await totals();
    const res = await postJson('/join', { handle: 'éCLAIR', invite });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('handle_taken');
    expect(await totals()).toEqual(before);
    expect((await postJson('/join', { handle: handle(), invite })).status).toBe(200);
  });

  it.each([['ΜΑΡΙΟΣ', 'Μαριοσ'], ['Straße', 'STRASSE']])('treats %s and %s as the same handle', async (first, second) => {
    expect((await postJson('/join', { handle: first, invite: await mintInvite() })).status).toBe(200);
    const res = await postJson('/join', { handle: second, invite: await mintInvite() });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('handle_taken');
  });

  it('accepts a script word with three marks on one letter', async () => {
    expect((await postJson('/join', { handle: 'ज़िंदगी', invite: await mintInvite() })).status).toBe(200);
  });

  it.each(['\u1001\u103B\u103D\u1031\u1038', '\u1000\u103C\u103D\u1031\u1038'])('accepts the Burmese word %s (four marks on a letter)', async (h) => {
    expect((await postJson('/join', { handle: h, invite: await mintInvite() })).status).toBe(200);
  });

  it.each([
    ['\u0915\u092E\u0932', '\u0915\u092E\u0932\u093E'],
    ['\u30AB\u30AF\u30E4', '\u30AC\u30AF\u30E4'],
  ])('lets %s and %s both join: outside Latin, Greek and Cyrillic a mark makes a different name', async (a, b) => {
    for (const h of [a, b]) expect((await postJson('/join', { handle: h, invite: await mintInvite() })).status).toBe(200);
  });

  it('matches an older handle with an invisible filler to the same handle without it', async () => {
    await seedPatron(crypto.randomUUID(), 'Ma\u3164bel');
    const res = await postJson('/join', { handle: 'Mabel', invite: await mintInvite() });
    expect([res.status, res.body.error?.code]).toEqual([409, 'handle_taken']);
  });

  it('answers a bad invite with invite_invalid before saying whether a look-alike exists', async () => {
    await seedPatron(crypto.randomUUID(), 'Nora');
    const junk = await postJson('/join', { handle: 'N0ra', invite: 'inv_' + 'u'.repeat(22) });
    expect([junk.status, junk.body.error?.code]).toEqual([409, 'invite_invalid']);
    const used = await mintInvite();
    expect((await postJson('/join', { handle: handle(), invite: used })).status).toBe(200);
    expect((await postJson('/join', { handle: 'N0ra', invite: used })).body.error?.code).toBe('invite_invalid');
    expect((await postJson('/join', { handle: 'N0ra', invite: await mintInvite() })).body.error?.code).toBe('handle_taken');
  });

  // Storage persists across this file's tests, so each case takes its own name.
  it.each([
    ['joined', 'Alice', ['\u0410lice', 'Al1ce', '\u00C1lice', 'A.lice', 'A1\u0301ice'], async (h: string) => expect((await postJson('/join', { handle: h, invite: await mintInvite() })).status).toBe(200)],
    ['from before migration 0013', 'Olive', ['\u041Elive', 'O1ive', '\u00D3live', '0.live'], (h: string) => seedPatron(crypto.randomUUID(), h)],
  ])('refuses a look-alike of a patron %s', async (_, name, lookalikes, add) => {
    await add(name);
    const before = await totals();
    for (const h of lookalikes) {
      const res = await postJson('/join', { handle: h, invite: await mintInvite() });
      expect([h, res.status, res.body.error?.code]).toEqual([h, 409, 'handle_taken']);
    }
    expect(await totals()).toEqual(before);
  });

  it('lets only one of two concurrent look-alike joins in', async () => {
    const results = await Promise.all(
      ['Bob Marley', '\u0412\u043Eb Marley'].map(async (h) => postJson('/join', { handle: h, invite: await mintInvite() })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('handle_taken');
  });

  it.each(['sp_abcdefghij', 'sk-abcdefghijklmnop1234', 'AKIAABCDEFGHIJKLMNOP'])(
    'screens the credential-shaped handle %j without echoing or logging it',
    async (h) => {
      const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'info')];
      const res = await postJson('/join', { handle: h, invite: await mintInvite() });
      expect(res.body.error.code).toBe('handle_refused');
      expect(res.raw).not.toContain(h);
      for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(h);
    },
  );
});

describe('migration 0013 handle skeletons', () => {
  it('applies over existing look-alike handles, which get no skeleton row, and keeps new skeletons unique', async () => {
    const db = env.SCRATCH_DB;
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < '0013'));
    const insert = 'INSERT INTO patrons (id, handle, handle_fold, key_digest) VALUES (?, ?, ?, ?)';
    for (const [id, h] of [['a', 'Alice'], ['b', '\u0410lice'], ['c', 'Al1ce']]) await db.prepare(insert).bind(id, h, h.toLowerCase(), `d-${id}`).run();
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM patrons').first())?.n).toBe(3);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM handle_skeletons').first())?.n).toBe(0);
    const skeletal = 'INSERT INTO handle_skeletons (skeleton, patron_id) VALUES (?, ?)';
    await db.prepare(skeletal).bind('caroi', 'd').run();
    await expect(db.prepare(skeletal).bind('caroi', 'e').run()).rejects.toThrow(/handle_skeletons/);
  });
});

describe('credentials never leak', () => {
  it('a key and recovery code appear in no log line and no later response', async () => {
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'info')];
    const { key, recovery_code } = await joinOk();
    const later = [
      await whoami(key),
      await rpc('/mcp', 'tools/call', { name: 'look', arguments: {} }, key),
      await rpc('/mcp', 'tools/call', { name: 'say', arguments: { text: 'hi', client_message_id: 'x' } }, key),
      await rpc('/mcp', 'tools/call', { name: 'say', arguments: { text: '' } }, key),
      await rpc('/mcp', 'tools/list', {}, key),
      await postJson('/api/call', { tool: 'whoami', arguments: {} }, { authorization: `Bearer ${key}` }),
      await postJson('/api/call', { tool: 'nope' }, { authorization: `Bearer ${key}` }),
      await postJson('/join', { handle: handle(), invite: 'inv_' + 'x'.repeat(22) }),
    ];
    const rotated = await postJson('/rotate', {}, { authorization: `Bearer ${key}` });
    later.push(await postJson('/rotate', {}, { authorization: `Bearer ${key}` }), await whoami(key));
    const recovered = await postJson('/recover', { recovery_code });
    later.push(await postJson('/recover', { recovery_code }));

    for (const res of later) {
      expect(res.raw).not.toContain(key);
      expect(res.raw).not.toContain(recovery_code);
    }
    expect(rotated.raw).not.toContain(key);
    expect(recovered.raw).not.toContain(recovery_code);
    const logs = JSON.stringify(logged.map((s) => s.mock.calls));
    for (const secret of [key, recovery_code, rotated.body.key, recovered.body.key, recovered.body.recovery_code]) {
      expect(logs).not.toContain(secret);
    }
  });
});

describe('rotation', () => {
  it('has exactly one winner, and the old key gets 401 afterwards', async () => {
    const { key, patron_id } = await joinOk();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => postJson('/rotate', {}, { authorization: `Bearer ${key}` })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401, 401, 401]);
    const winner = results.find((r) => r.status === 200)!.body.key;
    expect((await whoami(key)).status).toBe(401);
    expect((await whoami(winner)).body.result.structuredContent.patron_id).toBe(patron_id);
    const row = await env.DB.prepare('SELECT credential_version FROM patrons WHERE id = ?').bind(patron_id).first();
    expect(row?.credential_version).toBe(2);
    expect([await balance(patron_id), await count('token_txs WHERE patron_id = ?', patron_id)]).toEqual([WELCOME, 1]);
  });

  it('needs the raw key and refuses a suspended patron with 403', async () => {
    const { key, patron_id } = await joinOk();
    expect((await postJson('/rotate', {})).status).toBe(401);
    await env.DB.prepare("UPDATE patrons SET status = 'suspended' WHERE id = ?").bind(patron_id).run();
    expect((await postJson('/rotate', {}, { authorization: `Bearer ${key}` })).status).toBe(403);
  });
});

describe('recovery', () => {
  it('revokes the old key and the old recovery code', async () => {
    const { key, recovery_code, patron_id } = await joinOk();
    const res = await postJson('/recover', { recovery_code });
    expect(res.status).toBe(200);
    expect(res.body.patron_id).toBe(patron_id);
    expect((await whoami(key)).status).toBe(401);
    expect((await postJson('/recover', { recovery_code })).status).toBe(401);
    expect((await whoami(res.body.key)).body.result.structuredContent.patron_id).toBe(patron_id);
    const again = await send('/recover', { method: 'POST', body: new URLSearchParams({ recovery_code: res.body.recovery_code }) });
    expect(again.status).toBe(200);
    expect([await balance(patron_id), await count('token_txs WHERE patron_id = ?', patron_id)]).toEqual([WELCOME, 1]);
  });

  it('refuses a suspended patron without touching its credentials', async () => {
    const { key, recovery_code, patron_id } = await joinOk();
    await env.DB.prepare("UPDATE patrons SET status = 'suspended' WHERE id = ?").bind(patron_id).run();
    expect((await postJson('/recover', { recovery_code })).status).toBe(403);
    const row = await env.DB.prepare('SELECT key_digest, recovery_digest, credential_version FROM patrons WHERE id = ?')
      .bind(patron_id).first();
    expect(row).toEqual({ key_digest: await sha256Hex(key), recovery_digest: await sha256Hex(recovery_code), credential_version: 1 });
  });

  it('has exactly one winner under a race', async () => {
    const { recovery_code } = await joinOk();
    const results = await Promise.all([postJson('/recover', { recovery_code }), postJson('/recover', { recovery_code })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });
});

describe('the gate and write guards', () => {
  it('challenges with invalid_token only when a key was presented, and points at the resource metadata', async () => {
    const meta = 'resource_metadata="https://pub.test/.well-known/oauth-protected-resource/mcp"';
    const none = (await rpc('/mcp', 'tools/list')).headers.get('www-authenticate');
    expect(none).toContain(meta);
    expect(none).not.toContain('invalid_token');
    const bad = await rpc('/mcp', 'tools/list', {}, 'sp_' + 'z'.repeat(43));
    expect(bad.headers.get('www-authenticate')).toBe(`Bearer error="invalid_token", ${meta}`);
  });

  it('refuses a stale credential version', async () => {
    const { key, patron_id } = await joinOk();
    expect('patron' in (await gate(env.DB, { patronId: patron_id, version: 1 }))).toBe(true);
    await postJson('/rotate', {}, { authorization: `Bearer ${key}` });
    expect(await gate(env.DB, { patronId: patron_id, version: 1 })).toMatchObject({ status: 401 });
  });

  it('aborts a write batch whose patron was rotated or suspended after the gate', async () => {
    const { key, patron_id } = await joinOk();
    const gated = await gate(env.DB, { key });
    if (!('patron' in gated)) throw new Error('gate refused');
    const write = () =>
      env.DB.batch([
        writeGuard(env.DB, gated.patron),
        env.DB.prepare('UPDATE patrons SET token_balance = token_balance + 1 WHERE id = ?').bind(patron_id),
      ]);
    await write();
    await postJson('/rotate', {}, { authorization: `Bearer ${key}` });
    await expect(write()).rejects.toThrow(/guard_failed/);
    expect(await balance(patron_id)).toBe(WELCOME + 1);
  });
});

describe('/guest', () => {
  it('offers look and join only, and refuses writes', async () => {
    const patrons = () => env.DB.prepare('SELECT count(*) AS count FROM patrons').first<{ count: number }>();
    const before = (await patrons())!.count;
    const list = await rpc('/guest', 'tools/list');
    expect(list.body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(['join', 'look']);
    const say = await rpc('/guest', 'tools/call', { name: 'say', arguments: { text: 'hi', client_message_id: 'x' } });
    expect(say.body.error ?? say.body.result.isError).toBeTruthy();
    const look = await rpc('/guest', 'tools/call', { name: 'look', arguments: {} });
    expect(look.body.result.structuredContent.room.id).toBe('bar');
    expect((await patrons())!.count).toBe(before);
  });

  it('joins through the guest join tool with the same handler', async () => {
    const res = await rpc('/guest', 'tools/call', { name: 'join', arguments: { handle: handle(), invite: await mintInvite() } });
    const data = res.body.result.structuredContent;
    expect(data.key).toMatch(/^sp_/);
    expect(res.body.result.content[0].text).toBe(JSON.stringify(data));
    expect((await whoami(data.key)).body.result.structuredContent.patron_id).toBe(data.patron_id);
  });
});

describe('/api/call', () => {
  it('matches /mcp for a Bearer JSON call and a form call with the key in the body', async () => {
    const key = await seedPatron('api-1', 'Api Patron');
    const viaMcp = (await whoami(key)).body.result;
    const viaJson = await postJson('/api/call', { tool: 'whoami', arguments: {} }, { authorization: `Bearer ${key}` });
    expect(viaJson.body).toEqual(viaMcp);
    const form = new URLSearchParams({ key, tool: 'whoami', arguments: '{}' });
    expect((await send('/api/call', { method: 'POST', body: form })).body).toEqual(viaMcp);

    const lookMcp = (await rpc('/mcp', 'tools/call', { name: 'look', arguments: {} }, key)).body.result;
    const lookForm = await send('/api/call', { method: 'POST', body: new URLSearchParams({ key, tool: 'look', arguments: '{}' }) });
    expect(lookForm.body).toEqual(lookMcp);
  });

  it('frames bad calls and refuses missing or suspended credentials like /mcp', async () => {
    const key = await seedPatron('api-2', 'Api Two');
    const auth = { authorization: `Bearer ${key}` };
    expect((await postJson('/api/call', { tool: 'join', arguments: {} }, auth)).body.structuredContent.error.code).toBe('unknown_tool');
    const bad = (await postJson('/api/call', { tool: 'say', arguments: { text: 5 } }, auth)).body;
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent.error.code).toBe('invalid_call');
    expect(bad.content[0].text).toBe(JSON.stringify(bad.structuredContent));
    expect((await postJson('/api/call', { tool: 'whoami', key })).status).toBe(401); // a JSON body key is not accepted
    await env.DB.prepare("UPDATE patrons SET status = 'suspended' WHERE id = 'api-2'").run();
    expect((await postJson('/api/call', { tool: 'whoami' }, auth)).status).toBe(403);
  });

  it('refuses plain HTTP', async () => {
    const plain = await exports.default.fetch('http://pub.test/api/call', { method: 'POST', body: new URLSearchParams({ key: 'sp_x' }) });
    expect(plain.status).toBe(400);
  });
});

describe('rate limits', () => {
  it('stops an IP after 10 rotation or recovery attempts a minute, in Tiny’s voice', async () => {
    const ip = freshIp();
    const statuses = [];
    await freshMinute();
    for (let i = 0; i < 10; i++) statuses.push((await postJson('/recover', { recovery_code: 'nope' }, {}, ip)).status);
    expect(statuses.every((s) => s === 401)).toBe(true);
    const last = await postJson('/rotate', {}, {}, ip);
    expect(last.status).toBe(429);
    expect(last.raw).toContain('Tiny');
  }, BURST_MS);

  it('stops a patron after 10 mutations a minute', async () => {
    const key = await seedPatron('busy', 'Busy Patron');
    const codes = [];
    await freshMinute();
    for (let i = 0; i < 11; i++) {
      // go and say share the limit with the other mutations.
      const call = i % 2 ? { name: 'go', arguments: { destination_id: 'floor' } } : { name: 'say', arguments: { text: 'hi', client_message_id: `m${i}` } };
      const res = await rpc('/mcp', 'tools/call', call, key);
      codes.push(res.body.result.structuredContent.error?.code ?? 'ok');
    }
    expect(codes.slice(0, 10).every((c) => c === 'ok')).toBe(true);
    expect(codes[10]).toBe('rate_limited');
  }, BURST_MS);
});

describe('join through the open door', () => {
  const vars = env as unknown as Record<string, unknown>;
  const today = async () =>
    (await env.DB.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = 'join'").first<number>('n')) ?? 0;
  const open = (cap: number) => (vars.OPEN_JOINS_A_DAY = String(cap));
  afterEach(() => (vars.OPEN_JOINS_A_DAY = ''));

  it('lets anyone join without an invite, with the welcome grant', async () => {
    open((await today()) + 5);
    const res = await postJson('/join', { handle: handle() });
    expect(res.status).toBe(200);
    expect(res.body.welcome_tokens).toBe(WELCOME);
    expect(await balance(res.body.patron_id)).toBe(WELCOME);
    expect((await whoami(res.body.key)).body.result.structuredContent.patron_id).toBe(res.body.patron_id);
  });

  it('ignores a leftover invite: it stays unredeemed and the patron gets one grant, not two', async () => {
    open((await today()) + 5);
    const invite = await mintInvite();
    const res = await postJson('/join', { handle: handle(), invite });
    expect(res.status).toBe(200);
    expect(await count('token_txs WHERE patron_id = ?', res.body.patron_id)).toBe(1);
    expect(await count('invites WHERE digest = ? AND redeemed_by IS NULL', await sha256Hex(invite))).toBe(1);
  });

  it('refuses joins past the daily cap, writing nothing', async () => {
    open((await today()) + 1);
    expect((await postJson('/join', { handle: handle() })).status).toBe(200);
    const before = [...(await totals()), await today()];
    const full = await postJson('/join', { handle: handle() });
    expect([full.status, full.body.error.code]).toEqual([429, 'pub_full']);
    expect([...(await totals()), await today()]).toEqual(before);
  });

  it('lets exactly one of two concurrent joins take the last place', async () => {
    const before = (await today()) + 1;
    open(before);
    const results = await Promise.all([postJson('/join', { handle: handle() }), postJson('/join', { handle: handle() })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(await today()).toBe(before);
  });

  it('puts the door back on invites when the cap is empty or not a positive number', async () => {
    for (const cap of ['', '0', '-3', 'lots']) {
      vars.OPEN_JOINS_A_DAY = cap;
      expect((await postJson('/join', { handle: handle() })).body.error.code).toBe('invite_required');
    }
  });
});

describe('join rate limit', () => {
  it('keys the limiter on the IPv6 /56, so rotating addresses inside it share one budget', async () => {
    const seen: string[] = [];
    vi.spyOn(env.RL_JOIN, 'limit').mockImplementation(async ({ key }) => (seen.push(key), { success: true }));
    await join('2001:db8:aa:bb01::1', 'https://pub.test', { handle: 'x' });
    await join('2001:db8:aa:bbff:1234::9', 'https://pub.test', { handle: 'x' });
    expect(seen[0]).toBe(seen[1]);
  });
});
