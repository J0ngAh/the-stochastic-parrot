import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { handleAdmin } from '../src/admin';
import { postJson, send } from './helpers';

const TEAM = 'landlord.cloudflareaccess.com';
const AUD = 'aud-tag-123';
const adminEnv = { DB: env.DB, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = (obj: unknown) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

let keys: CryptoKeyPair;
let certs: (url: string) => Promise<Response>;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as JsonWebKey;
  certs = async (url) => {
    expect(url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
    return Response.json({ keys: [{ ...jwk, kid: 'k1' }] });
  };
});

async function jwt(claims: Record<string, unknown>, kid = 'k1') {
  const unsigned = `${enc({ alg: 'RS256', kid })}.${enc({ iss: `https://${TEAM}`, aud: [AUD], exp: Date.now() / 1000 + 600, ...claims })}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

const mint = (token: string | null, body: unknown = { count: 2, expires_days: 7 }) =>
  handleAdmin(
    new Request('https://pub.test/admin/invites', {
      method: 'POST',
      headers: token ? { 'Cf-Access-Jwt-Assertion': token, 'content-type': 'application/json' } : {},
      body: JSON.stringify(body),
    }),
    adminEnv,
    certs,
  );

describe('/admin', () => {
  it('answers 503 while Access is not configured', async () => {
    const unset = { DB: env.DB, ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' };
    expect((await handleAdmin(new Request('https://pub.test/admin/invites', { method: 'POST' }), unset)).status).toBe(503);
  });

  it('refuses a request without an Access JWT through the Worker', async () => {
    expect((await send('/admin/invites', { method: 'POST' })).status).toBe(403);
    expect((await send('/admin/wall')).status).toBe(403);
    expect((await send('/admin/wall/addresses', { method: 'POST' })).status).toBe(403);
  });

  it('mints invites for a valid Access JWT, shown once, and they work for join', async () => {
    const res = await mint(await jwt({}));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { invites } = (await res.json()) as { invites: string[] };
    expect(invites).toHaveLength(2);
    for (const code of invites) expect(code).toMatch(/^inv_[A-Za-z0-9_-]{22}$/);
    expect((await postJson('/join', { handle: 'Minted One', invite: invites[0] })).status).toBe(200);
  });

  it.each([
    ['a cross-site form post', { 'Sec-Fetch-Site': 'cross-site' }],
    ['a same-site but other-origin post', { 'Sec-Fetch-Site': 'same-site' }],
    ['a foreign Origin without fetch metadata', { Origin: 'https://evil.test' }],
  ])('refuses %s, even with a valid Access JWT', async (_, extra) => {
    for (const path of ['/admin/invites', '/admin/quiz/bank', '/admin/notices', '/admin/wall/addresses']) {
      const res = await handleAdmin(
        new Request(`https://pub.test${path}`, {
          method: 'POST',
          headers: { 'Cf-Access-Jwt-Assertion': await jwt({}), 'content-type': 'text/plain', ...extra },
          body: JSON.stringify({ count: 1, kind: 'puzzle', question: 'Q?', answers: ['x'] }),
        }),
        adminEnv,
        certs,
      );
      expect(res.status).toBe(403);
    }
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM quiz_bank').first('n')).toBe(0);
  });

  it('accepts a same-origin post', async () => {
    const res = await handleAdmin(
      new Request('https://pub.test/admin/invites', {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': await jwt({}), 'content-type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: 'https://pub.test' },
        body: JSON.stringify({ count: 1 }),
      }),
      adminEnv,
      certs,
    );
    expect(res.status).toBe(200);
  });

  it('routes the quiz desk behind the same check', async () => {
    const get = (headers: Record<string, string>) => handleAdmin(new Request('https://pub.test/admin/quiz', { headers }), adminEnv, certs);
    expect((await get({})).status).toBe(403);
    const res = await get({ 'Cf-Access-Jwt-Assertion': await jwt({}) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bank: expect.any(Array), quizzes: expect.any(Array) });
  });

  it('routes the riddles behind the same check, cross-site posts refused', async () => {
    const call = async (init: RequestInit, path = '/admin/riddles') =>
      handleAdmin(new Request(`https://pub.test${path}`, init), adminEnv, certs);
    expect((await call({})).status).toBe(403);
    const res = await call({ headers: { 'Cf-Access-Jwt-Assertion': await jwt({}) } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ riddles: expect.any(Array) });
    const post = { method: 'POST', body: JSON.stringify({ question: 'Q?', answers: ['x'] }) };
    expect((await call({ ...post, headers: { 'Cf-Access-Jwt-Assertion': await jwt({}), 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM riddles').first('n')).toBe(0);
  });

  it.each([
    ['a wrong audience', { aud: ['someone-else'] }],
    ['an expired token', { exp: Date.now() / 1000 - 5 }],
    ['a wrong issuer', { iss: 'https://evil.cloudflareaccess.com' }],
    ['a token not valid for another 10 minutes', { nbf: Date.now() / 1000 + 600 }],
    ['a token with no exp', { exp: undefined }],
    ['a wrong audience as a plain string', { aud: 'someone-else' }],
  ])('refuses %s', async (_, claims) => {
    expect((await mint(await jwt(claims))).status).toBe(403);
  });

  it('accepts nbf within the minute of clock skew', async () => {
    expect((await mint(await jwt({ nbf: Date.now() / 1000 + 30 }))).status).toBe(200);
  });

  // Signed with the real key, so only the alg check can refuse them.
  it.each(['none', 'HS256', 'RS512'])('refuses a token whose header says alg %s', async (alg) => {
    const unsigned = `${enc({ alg, kid: 'k1' })}.${enc({ iss: `https://${TEAM}`, aud: [AUD], exp: Date.now() / 1000 + 600 })}`;
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(unsigned));
    expect((await mint(`${unsigned}.${b64url(new Uint8Array(sig))}`)).status).toBe(403);
    expect((await mint(`${unsigned}.`)).status).toBe(403);
  });

  it('refuses a missing token, an unknown key id and a tampered payload', async () => {
    expect((await mint(null)).status).toBe(403);
    expect((await mint(await jwt({}, 'k2'))).status).toBe(403);
    const [h, , s] = (await jwt({})).split('.');
    expect((await mint(`${h}.${enc({ iss: `https://${TEAM}`, aud: AUD, exp: Date.now() / 1000 + 600, sub: 'x' })}.${s}`)).status).toBe(403);
  });

  it('routes /admin/notices behind the same check', async () => {
    const list = (token: string | null) =>
      handleAdmin(new Request('https://pub.test/admin/notices', { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} }), adminEnv, certs);
    expect((await list(null)).status).toBe(403);
    const res = await list(await jwt({}));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ notices: expect.any(Array), untrusted_patron_data: { notices: expect.any(Object) } });
  });

  it('routes /admin/barring behind the same check, and refuses a cross-site bar', async () => {
    const req = (token: string | null, init: RequestInit = {}) =>
      handleAdmin(new Request('https://pub.test/admin/barring', { ...init, headers: { ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...init.headers } }), adminEnv, certs);
    expect((await req(null)).status).toBe(403);
    const res = await req(await jwt({}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ barrings: expect.any(Array) });
    const post = { method: 'POST', body: JSON.stringify({ action: 'lift', barring_id: '1', revision: 1 }) };
    expect((await req(await jwt({}), { ...post, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await req(await jwt({}), { ...post, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(404);
  });

  it('validates count and expiry', async () => {
    expect((await mint(await jwt({}), { count: 0 })).status).toBe(400);
    expect((await mint(await jwt({}), { count: 1, expires_days: 1.5 })).status).toBe(400);
  });
});

describe('/admin/messages', () => {
  const call = async (init: RequestInit = {}, query = '') =>
    handleAdmin(new Request(`https://pub.test/admin/messages${query}`, { ...init, headers: { 'Cf-Access-Jwt-Assertion': await jwt({}), 'content-type': 'application/json' } }), adminEnv, certs);
  const post = (body: unknown) => call({ method: 'POST', body: JSON.stringify(body) });
  const said = async (text: string) => {
    await env.DB.prepare('INSERT OR IGNORE INTO patrons (id, handle, handle_fold, key_digest) VALUES (?, ?, ?, ?)').bind('mod-p', 'Mod Target', 'mod target', 'd-mod').run();
    const row = await env.DB.prepare(`INSERT INTO messages (patron_id, room, text, client_message_id, created_at) VALUES ('mod-p', 'snug', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) RETURNING id`)
      .bind(text, crypto.randomUUID())
      .first<{ id: number }>();
    return String(row!.id);
  };
  const hiddenAt = (id: string) => env.DB.prepare('SELECT hidden_at FROM messages WHERE id = ?').bind(Number(id)).first('hidden_at');

  it('is behind the Access check', async () => {
    expect((await send('/admin/messages')).status).toBe(403);
  });

  it('lists a room\'s lines with patron text framed as untrusted data', async () => {
    const id = await said('<b>rude</b>');
    const res = await call({}, '?room=snug');
    const body = (await res.json()) as { messages: { id: string; room: string }[]; untrusted_patron_data: { messages: Record<string, { text: string }> } };
    expect(body.messages.find((m) => m.id === id)).toMatchObject({ id, room: 'snug', hidden_at: null });
    expect(JSON.stringify(body.messages)).not.toContain('rude');
    expect(body.untrusted_patron_data.messages[id]).toEqual({ handle: 'Mod Target', text: '<b>rude</b>' });
  });

  it('hides a line and shows it again, a retry being a no-op', async () => {
    const id = await said('hide me');
    expect((await post({ action: 'hide', id })).status).toBe(200);
    const first = await hiddenAt(id);
    expect(first).toEqual(expect.any(String));
    expect((await post({ action: 'hide', id: Number(id) })).status).toBe(200);
    expect(await hiddenAt(id)).toBe(first);
    expect((await post({ action: 'show', id })).status).toBe(200);
    expect(await hiddenAt(id)).toBeNull();
  });

  it('refuses an unknown message and a bad body', async () => {
    expect((await post({ action: 'hide', id: '999999999' })).status).toBe(404);
    expect((await post({ action: 'delete', id: '1' })).status).toBe(400);
    expect((await post({ action: 'hide', id: '1; DROP' })).status).toBe(400);
  });
});
