import { createMcpHandler } from '@modelcontextprotocol/server';
import { handleAdmin } from './admin';
import { bearerKey, forbidden, gate, TINY, unauthorized } from './auth';
import { join, type Outcome, recover, rotate } from './identity';
import { worldSnapshot } from './snapshot';
import { buildServer, callTool, GUEST_TOOLS, PATRON_TOOLS, type ToolCtx } from './tools';
import { ROOMS } from './world';

// Handlers are built once per isolate; the SDK calls the factory once per HTTP request (stateless), and
// the factory reads the context the router put in authInfo.extra.
const onerror = (error: Error) => console.error('mcp', error.name, error.message);
const mcp = createMcpHandler((ctx) => buildServer(ctx.authInfo?.extra as ToolCtx, PATRON_TOOLS), { onerror });
const guestMcp = createMcpHandler((ctx) => buildServer(ctx.authInfo?.extra as ToolCtx, GUEST_TOOLS), { onerror });

const noStore = { 'Cache-Control': 'no-store' };
const slowDown = () => Response.json({ error: TINY.slowDown }, { status: 429, headers: { 'Retry-After': '60' } });

function reply(outcome: Outcome): Response {
  if (outcome.ok) return Response.json(outcome.body, { headers: noStore });
  const body = { error: { code: outcome.code, message: outcome.message }, untrusted_patron_data: {} };
  return Response.json(body, { status: outcome.status, headers: noStore });
}

// JSON or form-encoded string fields; anything else reads as empty.
async function fields(request: Request): Promise<Record<string, unknown>> {
  if ((request.headers.get('content-type') ?? '').includes('application/json')) {
    const body = await request.json().catch(() => null);
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }
  const form = await request.formData().catch(() => null);
  return form ? Object.fromEntries([...form].filter(([, v]) => typeof v === 'string')) : {};
}

async function apiCall(request: Request, env: Env, ctx: Omit<ToolCtx, 'patron'>): Promise<Response> {
  const body = await fields(request);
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
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const ctx = { ip, origin: url.origin };
    // The asset layer answers / before the Worker in dev and production; this keeps the Worker's / the same.
    if (url.pathname === '/') return env.ASSETS.fetch(request);
    // The gallery's public reads carry no keys, so they answer over plain http too, like the page itself.
    if (url.pathname === '/api/world') {
      return Response.json(worldSnapshot(), { headers: { 'Cache-Control': 'public, max-age=5' } });
    }
    if (url.pathname === '/world/rooms.json') {
      // Unversioned URL and rooms change on deploy: an hour, not immutable.
      return Response.json(ROOMS, { headers: { 'Cache-Control': 'public, max-age=3600' } });
    }
    // Keys and codes travel in headers and bodies: never accept them in the clear.
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'; // wrangler dev
    if (url.protocol !== 'https:' && !local) return Response.json({ error: 'Use HTTPS.' }, { status: 400 });
    const post = request.method === 'POST';

    switch (url.pathname) {
      case '/mcp': {
        if (!(await env.RL_READS.limit({ key: ip })).success) return slowDown();
        const key = bearerKey(request);
        if (!key) return unauthorized('A pub key is needed: send it as "Authorization: Bearer sp_...".', false);
        const gated = await gate(env.DB, { key });
        if ('status' in gated) return gated.status === 403 ? forbidden(gated.error) : unauthorized(gated.error, true);
        const extra: ToolCtx = { ...ctx, patron: gated.patron };
        return mcp.fetch(request, { authInfo: { token: '', clientId: gated.patron.id, scopes: [], extra } });
      }
      case '/guest': {
        if (!(await env.RL_GUEST.limit({ key: ip })).success) return slowDown();
        const extra: ToolCtx = { ...ctx, patron: null };
        return guestMcp.fetch(request, { authInfo: { token: '', clientId: 'guest', scopes: [], extra } });
      }
      case '/api/call':
        if (!post) break;
        if (!(await env.RL_READS.limit({ key: ip })).success) return slowDown();
        return apiCall(request, env, ctx);
      case '/join':
        if (post) return reply(await join(ip, url.origin, await fields(request)));
        break;
      case '/rotate':
        if (post) return reply(await rotate(ip, bearerKey(request)));
        break;
      case '/recover':
        if (post) return reply(await recover(ip, (await fields(request)).recovery_code));
        break;
    }
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      if (!(await env.RL_GUEST.limit({ key: ip })).success) return slowDown();
      return handleAdmin(request, env);
    }
    return new Response('Not found\n', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
