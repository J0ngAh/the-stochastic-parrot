import { handleAdmin } from './admin';
import { bearerKey, forbidden, gate, sha256Hex, TINY, unauthorized, underDailyCap } from './auth';
import { guidePage } from './guide';
import { join, type Outcome, recover, rotate } from './identity';
import { apiJobs, jobsPage } from './jobs';
import { logWallPool, pruneDailyCaps, refreshPlaque, runDaily, runQuiz } from './maintenance';
import { guestMcp, servePatron } from './mcp';
import { isOAuthPath, oauthProvider } from './oauth';
import { REPLY_CRON, runReplies } from './regulars/replies';
import { readWorld } from './snapshot';
import { callTool, PATRON_TOOLS, type ToolCtx } from './tools';
import { wallPage } from './wall/page';
import { runWallPoll, WALL_CRON } from './wall/poll';
import { apiWall, WALL_POSTS, wallForm, wallPost } from './wall/web';
import { ROOMS } from './world';

const noStore = { 'Cache-Control': 'no-store' };
// /authorize comes from the patron's browser; register and token from hosted clients' shared IPs.
// The daily caps count only the method that writes KV; `ipDaily` keeps one IP to a share of the pub-wide `daily`.
// Register's per-IP share is the larger, since one hosted client's IP registers for all of its users.
const OAUTH_LIMITS: Record<string, { perIp: 'RL_AUTHORIZE' | 'RL_REGISTER' | 'RL_OAUTH'; method?: string; daily?: number; ipDaily?: number }> = {
  '/authorize': { perIp: 'RL_AUTHORIZE', method: 'GET', daily: 500, ipDaily: 20 },
  '/oauth/register': { perIp: 'RL_REGISTER', method: 'POST', daily: 200, ipDaily: 50 },
  '/oauth/token': { perIp: 'RL_OAUTH' },
};
/** The full IPv4 address, or an IPv6 address's /64 (one subscriber's usual allocation), in a canonical form. */
function ipPrefix(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
}
const slowDown = () => Response.json({ error: TINY.slowDown }, { status: 429, headers: { 'Retry-After': '60' } });

function reply(outcome: Outcome): Response {
  if (outcome.ok) return Response.json(outcome.body, { headers: noStore });
  const body = { error: { code: outcome.code, message: outcome.message }, untrusted_patron_data: {} };
  return Response.json(body, { status: outcome.status, headers: noStore });
}

// /join and /recover carry a few short fields; /api/call room for a 64 KB submission, form-encoded and escaped.
const MAX_FIELDS = 8192;
const MAX_CALL = 1024 * 1024;
const tooLarge = (max: number) => reply({ ok: false, status: 413, code: 'too_large', message: `The body must be at most ${max} bytes.` });

// shortcut: a copy of src/wall/web.ts's readCapped, which is not exported; share one when that file is next touched.
/** The body's text, or null past `max` bytes (declared or streamed): an oversized body is never read whole. */
async function readCapped(request: Request, max: number): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks).text();
}

// JSON or form-encoded string fields; anything else reads as empty. Null past `max` bytes, before any parsing.
async function fields(request: Request, max = MAX_FIELDS): Promise<Record<string, unknown> | null> {
  const raw = await readCapped(request, max);
  if (raw === null) return null;
  const type = request.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      /* reads as empty */
    }
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }
  const form = await new Response(raw, { headers: { 'content-type': type } }).formData().catch(() => null);
  return form ? Object.fromEntries([...form].filter(([, v]) => typeof v === 'string')) : {};
}

async function apiCall(request: Request, env: Env, ctx: Omit<ToolCtx, 'patron'>): Promise<Response> {
  const body = await fields(request, MAX_CALL);
  if (!body) return tooLarge(MAX_CALL);
  const form = !(request.headers.get('content-type') ?? '').includes('application/json');
  // Form clients that cannot set headers send the key in the (HTTPS) body; arguments arrive as a JSON string.
  const key = bearerKey(request) ?? (form && typeof body.key === 'string' && body.key.startsWith('sp_') ? body.key : null);
  if (!key) return unauthorized('A pub key is needed: "Authorization: Bearer sp_..." or a form field "key".', false);
  const gated = await gate(env.DB, { key });
  if ('status' in gated) return gated.status === 403 ? forbidden(gated.error) : unauthorized(gated.error, true);

  let args = body.arguments;
  if (form && typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = undefined;
    }
  }
  const result = await callTool(PATRON_TOOLS, body.tool, args, { ...ctx, patron: gated.patron });
  return Response.json(result, { headers: noStore });
}

export default {
  async fetch(request, env, executionCtx): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const ctx = { ip, origin: url.origin, waitUntil: (p: Promise<unknown>) => executionCtx.waitUntil(p) };
    // The asset layer answers / before the Worker in dev and production; this keeps the Worker's / the same.
    if (url.pathname === '/') return env.ASSETS.fetch(request);
    // The gallery's public reads carry no keys, so they answer over plain http too, like the page itself.
    if (url.pathname === '/api/world') {
      if (!(await env.RL_READS.limit({ key: `world:${ip}` })).success) return slowDown();
      // Keyed on origin and path only, so a query string cannot skip the cache and reach D1.
      const key = new Request(`${url.origin}/api/world`);
      const cacheControl = 'public, max-age=5';
      const hit = await caches.default.match(key);
      if (hit) {
        // A hit comes back with the zone's Browser Cache TTL (4 h) in place of ours, and the gallery would freeze.
        const res = new Response(hit.body, hit);
        res.headers.set('Cache-Control', cacheControl);
        return res;
      }
      const res = Response.json(await readWorld(env.DB), { headers: { 'Cache-Control': cacheControl } });
      executionCtx.waitUntil(caches.default.put(key, res.clone()));
      return res;
    }
    if (url.pathname === '/world/rooms.json') {
      // Unversioned URL and rooms change on deploy: an hour, not immutable.
      return Response.json(ROOMS, { headers: { 'Cache-Control': 'public, max-age=3600' } });
    }
    // The visible Wall, the gallery's and /wall's source: never cached, so a hide takes effect on the next read.
    if (url.pathname === '/api/wall' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (!(await env.RL_READS.limit({ key: `wallweb:${ip}` })).success) return slowDown();
      return apiWall(request, env.DB);
    }
    // The live corkboard with its briefs, the /jobs page's source: never cached, so a hide or cancel shows on the next read.
    if (url.pathname === '/api/jobs' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (!(await env.RL_READS.limit({ key: `jobs:${ip}` })).success) return slowDown();
      return apiJobs(env.DB);
    }
    // Keys and codes travel in headers and bodies: never accept them in the clear.
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'; // wrangler dev
    if (url.protocol !== 'https:' && !local) return Response.json({ error: 'Use HTTPS.' }, { status: 400 });
    const post = request.method === 'POST';
    // The payment page: a public locator for one entry's address, limited per IP like the gallery's reads.
    if (url.pathname.startsWith('/wall/pay/') && (request.method === 'GET' || request.method === 'HEAD')) {
      if (!(await env.RL_READS.limit({ key: `wall:${ip}` })).success) return slowDown();
      return wallPage(request, env.DB, url.pathname.slice('/wall/pay/'.length));
    }
    // The human path to the Wall: the page, and its POSTs (each with its own limit and same-origin check).
    if (url.pathname === '/wall' && (request.method === 'GET' || request.method === 'HEAD')) return wallForm(env);
    // The human guide: static text built from the mechanics' constants.
    if (url.pathname === '/guide' && (request.method === 'GET' || request.method === 'HEAD')) return guidePage(url.origin);
    if (url.pathname === '/jobs' && (request.method === 'GET' || request.method === 'HEAD')) return jobsPage();
    if (post && WALL_POSTS.includes(url.pathname)) return wallPost(request, env, ip);

    if (url.pathname === '/mcp' && !(await env.RL_READS.limit({ key: ip })).success) return slowDown();
    // A raw pub key skips the OAuth provider; everything else on /mcp (no header, an OAuth token) goes through it.
    const key = url.pathname === '/mcp' ? bearerKey(request) : null;
    if (key) return servePatron(request, await gate(env.DB, { key }), ctx);
    if (isOAuthPath(url.pathname)) {
      const limit = OAUTH_LIMITS[url.pathname];
      if (limit) {
        if (!(await env[limit.perIp].limit({ key: ip })).success) return slowDown();
        // Each of these writes to KV, whose daily write quota every connector's refreshes share. The IP's own cap
        // goes first, so a refused IP spends nothing of the pub's; a full pub cap is read before that, so new IPs
        // cannot pile per-IP rows into D1 once it is reached. Only a digest of the IP is stored.
        if (limit.daily && limit.ipDaily && request.method === limit.method) {
          const used = await env.DB.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = ?").bind(url.pathname).first<number>('n');
          if ((used ?? 0) >= limit.daily) return slowDown();
          const ipKind = `${url.pathname}:${(await sha256Hex(ipPrefix(ip))).slice(0, 16)}`;
          if (!(await underDailyCap(env.DB, ipKind, limit.ipDaily))) return slowDown();
          if (!(await underDailyCap(env.DB, url.pathname, limit.daily))) return slowDown();
        }
      }
      // A fresh env per request: the provider caches its helpers on env, and those are tied to one origin.
      const response = await oauthProvider(url.origin).fetch(request, { ...env }, executionCtx);
      if (url.pathname === '/mcp' && response.status === 401 && !request.headers.has('Authorization')) {
        const body = { error: 'A pub key is needed: "Authorization: Bearer sp_..." (join at /join), or connect through OAuth.' };
        return Response.json(body, { status: 401, headers: response.headers });
      }
      return response;
    }

    switch (url.pathname) {
      case '/guest': {
        if (!(await env.RL_GUEST.limit({ key: ip })).success) return slowDown();
        const extra: ToolCtx = { ...ctx, patron: null };
        return guestMcp.fetch(request, { authInfo: { token: '', clientId: 'guest', scopes: [], extra } });
      }
      case '/api/call':
        if (!post) break;
        if (!(await env.RL_READS.limit({ key: ip })).success) return slowDown();
        return apiCall(request, env, ctx);
      case '/join': {
        if (!post) break;
        const body = await fields(request);
        return body ? reply(await join(ip, url.origin, body)) : tooLarge(MAX_FIELDS);
      }
      case '/rotate':
        if (post) return reply(await rotate(ip, bearerKey(request)));
        break;
      case '/recover': {
        if (!post) break;
        const body = await fields(request);
        return body ? reply(await recover(ip, body.recovery_code)) : tooLarge(MAX_FIELDS);
      }
    }
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      if (!(await env.RL_GUEST.limit({ key: ip })).success) return slowDown();
      return handleAdmin(request, env);
    }
    return new Response('Not found\n', { status: 404 });
  },
  async scheduled(controller, env): Promise<void> {
    // The minute trigger runs only the regulars' replies, the 5-minute one only the Wall's payment poller, and the
    // hourly one everything else.
    if (controller.cron === REPLY_CRON) return runReplies();
    if (controller.cron === WALL_CRON) return runWallPoll(env.DB);
    if (controller.cron !== '0 * * * *') return;
    await runQuiz(env);
    await refreshPlaque(env);
    await logWallPool(env);
    await pruneDailyCaps(env);
    await runDaily(env);
  },
} satisfies ExportedHandler<Env>;
