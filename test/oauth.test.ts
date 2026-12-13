import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { registerAction } from '../src/economy/registry';
import worker from '../src/index';
import { placeKey } from '../src/auth';
import { PATRON_REFRESHES_A_DAY, REFRESHES_A_DAY } from '../src/oauth';
import { useSpeak } from '../src/regulars/replies';
import { ok } from '../src/respond';
import { BURST_MS, freshIp, freshMinute, mintInvite, postJson, rpc, seedPatron, send } from './helpers';
import { sha256Hex } from '../src/auth';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const RESOURCE = 'https://pub.test/mcp';
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let n = 0;
async function patron() {
  const id = `oauth-${++n}`;
  return { id, key: await seedPatron(id, `OAuth Patron ${n}`) };
}

async function register(ip = freshIp(), clientName = 'Claude') {
  const res = await postJson(
    '/oauth/register',
    {
      client_name: clientName,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    {},
    ip,
  );
  expect(res.status).toBe(201);
  return res.body.client_id as string;
}

/** GET /authorize: the consent page, its handle and the browser binding cookie. */
async function openConsent(clientId: string) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: 'pub',
    state: 'st',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  });
  const path = `/authorize?${query}`;
  const res = await send(path);
  expect(res.status).toBe(200);
  const handle = res.raw.match(/name="handle" value="([^"]+)"/)![1];
  const cookie = res.headers.get('set-cookie')!.split(';')[0];
  return { path, handle, cookie, verifier, page: res };
}

function submit(consent: Awaited<ReturnType<typeof openConsent>>, fields: Record<string, string>) {
  return send(consent.path, {
    method: 'POST',
    headers: { cookie: consent.cookie },
    body: new URLSearchParams({ handle: consent.handle, ...fields }),
  });
}

async function exchange(clientId: string, consent: Awaited<ReturnType<typeof openConsent>>, code: string) {
  return send('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: consent.verifier,
      resource: RESOURCE,
    }),
  });
}

const refresh = (clientId: string, token: string) =>
  send('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId, resource: RESOURCE }),
  });

/** Register → consent with the key → code (not yet exchanged). */
async function approve(key: string) {
  const clientId = await register();
  const consent = await openConsent(clientId);
  const res = await submit(consent, { decision: 'approve', key });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
  expect(location.searchParams.get('state')).toBe('st');
  return { clientId, consent, code: location.searchParams.get('code')! };
}

async function connect(key: string) {
  const { clientId, consent, code } = await approve(key);
  const tokens = await exchange(clientId, consent, code);
  expect(tokens.status).toBe(200);
  return { clientId, access: tokens.body.access_token as string, refreshToken: tokens.body.refresh_token as string };
}

/** The CSP the consent form must send: its one inline script allowed by hash, computed from the script served. */
async function formCsp(html: string) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  expect(scripts).toHaveLength(1);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scripts[0])));
  return `default-src 'none'; script-src 'sha256-${btoa(String.fromCharCode(...digest))}'; style-src 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'`;
}

const inviteLive = async (invite: string) =>
  !!(await env.DB.prepare('SELECT 1 FROM invites WHERE digest = ? AND redeemed_by IS NULL').bind(await sha256Hex(invite)).first());
const patronNamed = (name: string) => env.DB.prepare('SELECT id FROM patrons WHERE handle = ?').bind(name).first<string>('id');
const KEY = /sp_[A-Za-z0-9_-]{43}/;
const RECOVERY = /spr_[A-Za-z0-9_-]{43}/;
const unescape = (s: string) => s.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));

const ipKind = async (path: string, ip: string) => `${path}:${await placeKey(env.QUIZ_KEY, ip)}`;
let nets = 0;
/** The i-th address of one fresh IPv6 /56: every one of them counts as the same network. */
const inNet = () => {
  const net = ++nets;
  return (i: number) => `2001:db8:${net}:${(i % 256).toString(16)}::${(i + 1).toString(16)}`;
};
const capCount = async (kind: string) =>
  (await env.DB.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = ?").bind(kind).first<number>('n')) ?? 0;
const whoami = (token: string) => rpc('/mcp', 'tools/call', { name: 'whoami', arguments: {} }, token);
const rotate = (key: string) => postJson('/rotate', {}, { authorization: `Bearer ${key}` });
const suspend = (id: string) => env.DB.prepare("UPDATE patrons SET status = 'suspended' WHERE id = ?").bind(id).run();

describe('OAuth bridge', () => {
  it('runs the whole flow: register, consent with the pub key, code, token, /mcp whoami', async () => {
    const { id, key } = await patron();
    const { clientId, access, refreshToken } = await connect(key);
    expect(access).not.toMatch(/^sp_/);
    expect((await whoami(access)).body.result.structuredContent.patron_id).toBe(id);
    const refreshed = await refresh(clientId, refreshToken);
    expect(refreshed.status).toBe(200);
    expect((await whoami(refreshed.body.access_token)).body.result.structuredContent.patron_id).toBe(id);
  });

  it('serves the resource metadata the 401 points at', async () => {
    const challenge = (await rpc('/mcp', 'tools/list')).headers.get('www-authenticate')!;
    expect(challenge).toContain('resource_metadata="https://pub.test/.well-known/oauth-protected-resource/mcp"');
    expect(challenge).toContain('scope="pub"');
    const meta = await send('/.well-known/oauth-protected-resource/mcp');
    expect(meta.body.resource).toBe(RESOURCE);
    expect(meta.body.authorization_servers).toEqual(['https://pub.test']);
    const as = await send('/.well-known/oauth-authorization-server');
    expect(as.body.authorization_endpoint).toBe('https://pub.test/authorize');
    expect(as.body.client_id_metadata_document_supported).toBe(true);
  });

  it('sends the hardened headers and escapes client metadata on the consent page', async () => {
    const consent = await openConsent(await register(freshIp(), '<script>alert(1)</script> "Claude"'));
    const h = consent.page.headers;
    expect(h.get('content-security-policy')).toBe(await formCsp(consent.page.raw));
    expect(h.get('x-frame-options')).toBe('DENY');
    expect(h.get('referrer-policy')).toBe('no-referrer');
    expect(h.get('cache-control')).toBe('no-store');
    expect(consent.page.raw).not.toContain('<script>alert');
    expect(consent.page.raw).toContain('&#60;script&#62;');
    expect(consent.page.raw).toContain('<strong class="big">claude.ai</strong>');
    expect(consent.page.raw).toContain('type="password"');
    expect(consent.page.raw.toLowerCase()).not.toContain('recovery');
  });

  it('re-renders on a wrong key without echoing it, and the same handle still works', async () => {
    const { id, key } = await patron();
    const clientId = await register();
    const consent = await openConsent(clientId);
    const wrong = 'sp_' + 'w'.repeat(43);
    const retry = await submit(consent, { decision: 'approve', key: wrong });
    expect(retry.status).toBe(400);
    expect(retry.raw).not.toContain(wrong);
    expect(retry.raw).toContain('<details open>');
    expect(retry.raw).toContain(`value="${consent.handle}"`);
    expect(retry.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const ok = await submit(consent, { decision: 'approve', key });
    expect(ok.status).toBe(302);
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const tokens = await exchange(clientId, consent, code);
    expect((await whoami(tokens.body.access_token)).body.result.structuredContent.patron_id).toBe(id);
  });

  it('offers joining with an invite on the consent page, in a form of its own', async () => {
    const consent = await openConsent(await register());
    const forms = consent.page.raw.match(/<form[\s\S]*?<\/form>/g)!;
    expect(forms).toHaveLength(3); // join, key, deny
    expect(consent.page.raw.indexOf('name="name"')).toBeLessThan(consent.page.raw.indexOf('name="key"'));
    expect(consent.page.raw).toContain('<details><summary>Already a patron?');
    const joinForm = forms.find((f) => f.includes('name="invite"'))!;
    expect(joinForm).toContain('<input type="hidden" name="decision" value="join">');
    expect(joinForm).toContain(`name="handle" value="${consent.handle}"`);
    expect(joinForm).toContain('name="name"');
    expect(joinForm).not.toContain('name="key"');
  });

  it('through the open door, the consent page asks for no invite and a join with a handle alone connects', async () => {
    const vars = env as unknown as Record<string, unknown>;
    vars.OPEN_JOINS_A_DAY = '100000';
    try {
      const clientId = await register();
      const consent = await openConsent(clientId);
      expect(consent.page.raw).not.toContain('name="invite"');
      expect(consent.page.raw).toContain('<h2>New here? Join</h2>');
      const name = `Open Joiner ${++n}`;
      const res = await submit(consent, { decision: 'join', name });
      expect(res.status).toBe(200);
      const href = new URL(unescape(res.raw.match(/<a href="([^"]+)"/)![1]));
      const tokens = await exchange(clientId, consent, href.searchParams.get('code')!);
      expect((await whoami(tokens.body.access_token)).body.result.structuredContent.patron_id).toBe(await patronNamed(name));
    } finally {
      vars.OPEN_JOINS_A_DAY = '';
    }
  });

  it('joins and connects in one step: credentials shown once, Continue carries a code that works', async () => {
    const clientId = await register();
    const consent = await openConsent(clientId);
    const name = `O'Joiner ${++n}`;
    const res = await submit(consent, { decision: 'join', name, invite: await mintInvite() });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.raw).not.toContain('<script');
    expect(res.raw).toContain('O&#39;Joiner');
    const key = res.raw.match(KEY)![0];
    expect(res.raw).toMatch(RECOVERY);
    const id = await patronNamed(name);
    const balance = await env.DB.prepare("SELECT SUM(amount) AS n FROM token_txs WHERE patron_id = ? AND kind = 'welcome'").bind(id).first<number>('n');
    expect(balance).toBe(3);
    const href = new URL(unescape(res.raw.match(/<a href="([^"]+)"/)![1]));
    expect(`${href.origin}${href.pathname}`).toBe(REDIRECT);
    expect(res.raw).toContain('Continue to claude.ai</a>');
    const tokens = await exchange(clientId, consent, href.searchParams.get('code')!);
    expect(tokens.status).toBe(200);
    expect((await whoami(tokens.body.access_token)).body.result.structuredContent.patron_id).toBe(id);
    expect((await rpc('/mcp', 'tools/call', { name: 'whoami', arguments: {} }, key)).body.result.structuredContent.patron_id).toBe(id);
  });

  it('a refused join writes nothing, does not echo the invite, and keeps the handle usable', async () => {
    const taken = await patron();
    const clientId = await register();
    const consent = await openConsent(clientId);
    const invite = await mintInvite();
    const refused = await submit(consent, { decision: 'join', name: `OAuth Patron ${taken.id.split('-')[1]}`, invite });
    expect(refused.status).toBe(409);
    expect(refused.raw).toContain('taken');
    expect(refused.raw).not.toContain(invite);
    expect(refused.raw).toContain(`value="${consent.handle}"`);
    expect(refused.headers.get('content-security-policy')).toBe(await formCsp(refused.raw));
    expect(await inviteLive(invite)).toBe(true);
    const name = `Second Try ${++n}`;
    const ok = await submit(consent, { decision: 'join', name, invite });
    expect(ok.status).toBe(200);
    expect(ok.raw).toMatch(KEY);
  });

  it('the join form posts a join from its hidden field alone, never a Deny, and trims the pasted invite', async () => {
    const consent = await openConsent(await register());
    const joinForm = consent.page.raw.match(/<form[\s\S]*?<\/form>/g)!.find((f) => f.includes('name="invite"'))!;
    // What the browser sends: the hidden inputs plus the two fields; the button has no name or value.
    const hidden = Object.fromEntries([...joinForm.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], unescape(m[2])]));
    const name = `Hidden ${++n}`;
    const res = await send(consent.path, {
      method: 'POST',
      headers: { cookie: consent.cookie },
      body: new URLSearchParams({ ...hidden, name, invite: ` ${await mintInvite()} ` }),
    });
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
    expect(res.raw).toMatch(KEY);
  });

  it('a join whose grant fails still shows the credentials, with no link back', async () => {
    const consent = await openConsent(await register());
    const name = `Unbound ${++n}`;
    // No binding cookie: approveConsent refuses after join() has committed.
    const res = await send(consent.path, {
      method: 'POST',
      body: new URLSearchParams({ handle: consent.handle, decision: 'join', name, invite: await mintInvite() }),
    });
    expect(res.status).toBe(200);
    expect(res.raw).toMatch(KEY);
    expect(res.raw).toMatch(RECOVERY);
    expect(res.raw).toContain('not connected');
    expect(res.raw).not.toContain('<a href');
    expect(await patronNamed(name)).not.toBeNull();
  });

  it('a resubmitted join shows no credentials the second time', async () => {
    const consent = await openConsent(await register());
    const fields = { decision: 'join', name: `Twice ${++n}`, invite: await mintInvite() };
    expect((await submit(consent, fields)).status).toBe(200);
    const again = await submit(consent, fields);
    expect(again.status).toBe(409);
    expect(again.raw).not.toMatch(KEY);
    expect(again.raw).toContain('landlord');
  });

  it('refuses a cross-site join before the invite is spent', async () => {
    const consent = await openConsent(await register());
    const invite = await mintInvite();
    const res = await send(consent.path, {
      method: 'POST',
      headers: { cookie: consent.cookie, 'sec-fetch-site': 'cross-site' },
      body: new URLSearchParams({ handle: consent.handle, decision: 'join', name: `Cross ${++n}`, invite }),
    });
    expect(res.status).toBe(403);
    expect(await inviteLive(invite)).toBe(true);
  });

  it('a join whose client registration went away spends nothing', async () => {
    const clientId = await register();
    const consent = await openConsent(clientId);
    await env.OAUTH_KV.delete(`client:${clientId}`);
    const invite = await mintInvite();
    const res = await submit(consent, { decision: 'join', name: `Orphan ${++n}`, invite });
    expect(res.status).toBe(400);
    expect(await inviteLive(invite)).toBe(true);
  });

  it('refuses an oversized consent POST with 413 and the handle still works', async () => {
    const { key } = await patron();
    const consent = await openConsent(await register());
    const big = await submit(consent, { decision: 'join', name: 'x'.repeat(9000), invite: 'inv_x' });
    expect(big.status).toBe(413);
    expect((await submit(consent, { decision: 'approve', key })).status).toBe(302);
  });

  it('sends Deny back to the client as access_denied', async () => {
    const consent = await openConsent(await register());
    const res = await submit(consent, { decision: 'deny' });
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
  });

  it('refuses the code exchange when the key rotated between consent and exchange', async () => {
    const { key } = await patron();
    const { clientId, consent, code } = await approve(key);
    expect((await rotate(key)).status).toBe(200);
    const res = await exchange(clientId, consent, code);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('cuts a connection off at rotation: /mcp 401 with the challenge, refresh invalid_grant', async () => {
    const { key } = await patron();
    const { clientId, access, refreshToken } = await connect(key);
    expect((await rotate(key)).status).toBe(200);
    const res = await whoami(access);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect((await refresh(clientId, refreshToken)).body.error).toBe('invalid_grant');
  });

  it('refuses a suspended patron: /mcp 403, refresh invalid_grant, consent refused', async () => {
    const { id, key } = await patron();
    const { clientId, access, refreshToken } = await connect(key);
    await suspend(id);
    const res = await whoami(access);
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect((await refresh(clientId, refreshToken)).body.error).toBe('invalid_grant');
    const consent = await openConsent(await register());
    const refused = await submit(consent, { decision: 'approve', key });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('location')).toBeNull();
  });

  it('keeps the grant when D1 fails during a refresh (a 500, not a revocation)', async () => {
    const { id, key } = await patron();
    const { clientId, refreshToken } = await connect(key);
    await env.DB.exec('ALTER TABLE patrons RENAME TO patrons_away');
    try {
      // The error escapes the Worker (Cloudflare answers 500); either way nothing is revoked.
      expect(await refresh(clientId, refreshToken).then((r) => r.status, () => 500)).toBe(500);
    } finally {
      await env.DB.exec('ALTER TABLE patrons_away RENAME TO patrons');
    }
    const again = await refresh(clientId, refreshToken);
    expect(again.status).toBe(200);
    expect((await whoami(again.body.access_token)).body.result.structuredContent.patron_id).toBe(id);
  });

  it('keeps OAuth tokens away from /api/call and /rotate', async () => {
    const { key } = await patron();
    const { access } = await connect(key);
    const auth = { authorization: `Bearer ${access}` };
    expect((await postJson('/api/call', { tool: 'whoami', arguments: {} }, auth)).status).toBe(401);
    expect((await postJson('/rotate', {}, auth)).status).toBe(401);
    expect((await whoami(key)).status).toBe(200); // the key itself still works: nothing rotated
  });

  it('rate limits registration and authorization per network, a new address in the same /56 each time', async () => {
    const ip = inNet();
    const statuses = [];
    await freshMinute();
    // Clears the daily counts each time, so only the per-minute limiter can refuse.
    const clearDaily = () => env.DB.prepare("DELETE FROM daily_caps WHERE kind LIKE '/authorize:%'").run();
    for (let i = 0; i < 31; i++) statuses.push((await clearDaily(), await send('/authorize', { ip: ip(i) })).status);
    expect(statuses.slice(0, 30)).not.toContain(429);
    expect(statuses[30]).toBe(429);
    const regIp = inNet();
    const regs = [];
    await freshMinute();
    for (let i = 0; i < 11; i++) regs.push((await postJson('/oauth/register', {}, {}, regIp(i))).status);
    expect(regs.slice(0, 10)).not.toContain(429);
    expect(regs[10]).toBe(429);
  }, BURST_MS);

  it('caps registrations and consent pages per day across all IPs (they spend KV writes)', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO daily_caps (day, kind, n) VALUES (date('now'), '/oauth/register', 200)").run();
    const ip = freshIp();
    expect((await postJson('/oauth/register', {}, {}, ip)).status).toBe(429);
    // A full pub cap writes no per-network row, so fresh networks cannot pile rows into D1 once it is reached.
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM daily_caps WHERE kind = ?').bind(await ipKind('/oauth/register', ip)).first('n')).toBe(0);
    await env.DB.prepare("DELETE FROM daily_caps WHERE kind = '/oauth/register'").run();
  });

  it('caps each network (an IPv4 address, an IPv6 /56) a day under the pub-wide caps, so one network cannot use them up', async () => {
    for (const [path, request] of [
      ['/oauth/register', (ip: string) => postJson('/oauth/register', {}, {}, ip)],
      ['/authorize', (ip: string) => send('/authorize', { ip })],
    ] as const) {
      const ip = freshIp();
      await env.DB.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, 1000)").bind(await ipKind(path, ip)).run();
      const before = await capCount(path);
      expect((await request(ip)).status).toBe(429);
      expect(await capCount(path)).toBe(before); // the refused network spent nothing of the pub's cap
      expect((await request(freshIp())).status).not.toBe(429);
    }
    await register();
  });

  it('counts registrations on POST only', async () => {
    const before = await capCount('/oauth/register');
    expect((await send('/oauth/register')).status).not.toBe(429);
    expect(await capCount('/oauth/register')).toBe(before);
  });

  it('counts an IPv6 client by its /56, and IPv4-mapped IPv6 as the IPv4 address', async () => {
    await send('/authorize', { ip: '2001:db8:7:100::5' });
    await send('/authorize', { ip: '2001:0DB8:0007:01ff:ffff:0:0:9' });
    await send('/authorize', { ip: '2001:db8:7:200::5' });
    expect(await capCount(await ipKind('/authorize', '2001:db8:7:100::'))).toBe(2);
    expect(await capCount(await ipKind('/authorize', '2001:db8:7:200::'))).toBe(1);
    const v4 = freshIp();
    await send('/authorize', { ip: `::ffff:${v4}` });
    expect(await capCount(await ipKind('/authorize', v4))).toBe(1);
  });

  it('without QUIZ_KEY, skips the per-network cap but keeps the pub-wide one and logs it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const before = await capCount('/oauth/register');
      const ctx = createExecutionContext();
      const request = new Request('https://pub.test/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'CF-Connecting-IP': freshIp() },
        body: JSON.stringify({ client_name: 'Keyless', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
      });
      const res = await worker.fetch(request as never, { ...env, QUIZ_KEY: '' }, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(201);
      expect(await capCount('/oauth/register')).toBe(before + 1);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('QUIZ_KEY'));
    } finally {
      logged.mockRestore();
    }
  });

  it('caps refreshes per grant a day, retryably: the grant survives, other grants carry on', async () => {
    const { id, key } = await patron();
    const a = await connect(key);
    const b = await connect(key);
    let token = a.refreshToken;
    for (let i = 0; i < REFRESHES_A_DAY; i++) {
      const res = await refresh(a.clientId, token);
      expect(res.status).toBe(200);
      token = res.body.refresh_token;
    }
    const refused = await refresh(a.clientId, token);
    expect(refused.status).toBe(429);
    expect(refused.body.error).toBe('temporarily_unavailable');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await refresh(b.clientId, b.refreshToken)).status).toBe(200);

    // A new day: the same token still refreshes (the refusal revoked nothing).
    await env.DB.prepare("UPDATE daily_caps SET day = date('now', '-1 day') WHERE kind = ?").bind(`refresh:${token.split(':')[1]}`).run();
    const again = await refresh(a.clientId, token);
    expect(again.status).toBe(200);
    expect((await whoami(again.body.access_token)).body.result.structuredContent.patron_id).toBe(id);
  });

  it("caps one patron's refreshes a day across all its grants, retryably", async () => {
    const { id, key } = await patron();
    const grants = [await connect(key), await connect(key), await connect(key)];
    const kind = `refresh_patron:${id}`;
    await env.DB.prepare("INSERT INTO daily_caps (day, kind, n) VALUES (date('now'), ?, ?)").bind(kind, PATRON_REFRESHES_A_DAY - 2).run();
    expect((await refresh(grants[0].clientId, grants[0].refreshToken)).status).toBe(200);
    expect((await refresh(grants[1].clientId, grants[1].refreshToken)).status).toBe(200);
    const refused = await refresh(grants[2].clientId, grants[2].refreshToken);
    expect([refused.status, refused.body.error]).toEqual([429, 'temporarily_unavailable']);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await capCount(`refresh:${grants[2].refreshToken.split(':')[1]}`)).toBe(0); // the refusal spent no grant slot
    await env.DB.prepare("UPDATE daily_caps SET day = date('now', '-1 day') WHERE kind = ?").bind(kind).run();
    expect((await refresh(grants[2].clientId, grants[2].refreshToken)).status).toBe(200); // nothing was revoked
  });

  it('tells a header-less /mcp caller how to get a key, keeping the OAuth challenge', async () => {
    const res = await rpc('/mcp', 'tools/list');
    expect(res.status).toBe(401);
    expect(res.body.error).toContain('/join');
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('binds each origin to its own resource, whichever origin an isolate saw first', async () => {
    await openConsent(await register()); // pub.test first
    const other = 'https://other.test';
    const fetchOther = (path: string, init: RequestInit = {}) =>
      exports.default.fetch(`${other}${path}`, { redirect: 'manual', ...init, headers: { 'CF-Connecting-IP': freshIp(), ...init.headers } });
    const reg = await fetchOther('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Other', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: 'code', client_id, redirect_uri: REDIRECT, scope: 'pub', state: 's',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', resource: `${other}/mcp`,
    });
    const page = await fetchOther(`/authorize?${query}`);
    expect(page.status).toBe(200);
  });
});

// A test-only action that hands work to waitUntil and answers at once: the work is done only if the route passed
// the request's real execution context (waitOnExecutionContext waits for what was handed to it, and no longer).
const waited = new Set<string>();
registerAction('test_wait', {
  params: z.object({ tag: z.string() }),
  run: async ({ params, waitUntil, requestId }) => {
    waitUntil(new Promise((resolve) => setTimeout(resolve, 100)).then(() => waited.add(params.tag)));
    return ok({ receipt_id: requestId, replayed: false, action_id: 'test_wait', result: {}, untrusted_patron_data: {} });
  },
});

describe('waitUntil reaches the tools on every authenticated route', () => {
  const call = (tag: string) => ({ name: 'act', arguments: { action_id: 'test_wait', request_id: tag, params: { tag } } });
  async function direct(path: string, token: string, body: unknown, tag: string) {
    const ctx = createExecutionContext();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'CF-Connecting-IP': freshIp() };
    const res = await worker.fetch(new Request(`https://pub.test${path}`, { method: 'POST', headers, body: JSON.stringify(body) }) as never, env, ctx);
    const raw = await res.text();
    await waitOnExecutionContext(ctx);
    return { status: res.status, raw, done: waited.has(tag) };
  }
  const mcp = (tag: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: call(tag) });

  it('raw-key /mcp, /api/call and OAuth /mcp each pass a working one', async () => {
    const { key } = await patron();
    const { access } = await connect(key);
    const routes = [
      ['raw-key /mcp', await direct('/mcp', key, mcp('raw'), 'raw')],
      ['/api/call', await direct('/api/call', key, { tool: 'act', arguments: call('api').arguments }, 'api')],
      ['OAuth /mcp', await direct('/mcp', access, mcp('oauth'), 'oauth')],
    ] as const;
    for (const [route, res] of routes) {
      expect([route, res.status, res.raw.includes('"action_id":"test_wait"'), res.done]).toEqual([route, 200, true, true]);
    }
  });

  it("say on each of them schedules a regular's reply (replies row 26)", async () => {
    const vars = env as unknown as Record<string, unknown>;
    vars.REPLY_MODEL = 'test-model';
    useSpeak(async () => 'Evening yourself.');
    try {
      // One patron per route: a patron's share is 2 reply slots an hour.
      const [a, b, c] = [await patron(), await patron(), await patron()];
      const { access } = await connect(c.key);
      const say = (cid: string) => ({ name: 'say', arguments: { text: 'Evening, Polly.', client_message_id: cid } });
      const replied = async (id: string) =>
        (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages m JOIN messages src ON src.id = m.reply_to_message_id WHERE m.patron_id = 'house:polly' AND src.patron_id = ?").bind(id).first<{ n: number }>())!.n;
      await direct('/mcp', a.key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: say('raw') }, 'say-raw');
      await direct('/api/call', b.key, { tool: 'say', arguments: say('api').arguments }, 'say-api');
      await direct('/mcp', access, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: say('oauth') }, 'say-oauth');
      expect([await replied(a.id), await replied(b.id), await replied(c.id)]).toEqual([1, 1, 1]);
    } finally {
      delete vars.REPLY_MODEL;
      useSpeak(null);
    }
  });
});
