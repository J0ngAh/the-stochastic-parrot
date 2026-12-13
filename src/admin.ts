import { adminBarring } from './admin/barring';
import { adminMessages } from './admin/messages';
import { quizAdmin } from './admin/quiz';
import { adminNotices } from './admin/notices';
import { riddleAdmin } from './admin/riddle';
import { wallAdmin } from './admin/wall';
import { newSecret, sha256Hex } from './auth';

// The landlord's door. Cloudflare Access sits in front of /admin, and the origin verifies its JWT too, so
// a request that reaches the Worker another way (workers.dev, a misconfigured route) gets nothing.

type AccessEnv = { DB: D1Database; ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string; GITHUB_READ_TOKEN?: string };
type Jwk = JsonWebKey & { kid?: string };
type FetchCerts = (url: string) => Promise<Response>;

const b64urlBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64urlJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

/** True when the Access JWT is RS256-signed by the team's current certs, for our audience, unexpired. */
export async function verifyAccessJwt(token: string, env: AccessEnv, fetchCerts: FetchCerts): Promise<boolean> {
  try {
    const [h, p, sig] = token.split('.');
    const header = b64urlJson(h);
    const payload = b64urlJson(p);
    if (header.alg !== 'RS256') return false;
    const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
    const audiences: unknown[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (payload.iss !== issuer || !audiences.includes(env.ACCESS_AUD)) return false;
    const now = Date.now() / 1000;
    if (typeof payload.exp !== 'number' || payload.exp <= now) return false;
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return false;

    const { keys } = (await (await fetchCerts(`${issuer}/cdn-cgi/access/certs`)).json()) as { keys: Jwk[] };
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(sig), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    return false;
  }
}

/** Sec-Fetch-Site when the browser sends it, else Origin; a request with neither (curl) is not a browser's. */
function sameSite(request: Request): boolean {
  const site = request.headers.get('Sec-Fetch-Site');
  if (site) return site === 'same-origin' || site === 'none';
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}

export async function handleAdmin(request: Request, env: AccessEnv, fetchCerts: FetchCerts = (url) => fetch(url)) {
  const noStore = { 'Cache-Control': 'no-store' };
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    return Response.json({ error: 'Admin is not configured.' }, { status: 503, headers: noStore });
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || !(await verifyAccessJwt(token, env, fetchCerts))) {
    return Response.json({ error: 'Landlord only.' }, { status: 403, headers: noStore });
  }

  // Access sends the landlord's cookie with any request the browser makes, so a write must come from this site:
  // another page's form post would otherwise mint invites or load quiz rows on the landlord's behalf.
  if (request.method !== 'GET' && request.method !== 'HEAD' && !sameSite(request)) {
    return Response.json({ error: 'Cross-site request refused.' }, { status: 403, headers: noStore });
  }

  const { pathname } = new URL(request.url);
  if (pathname === '/admin/notices') return adminNotices(request, env);
  if (pathname === '/admin/barring') return adminBarring(request, env.DB);
  if (pathname === '/admin/messages') return adminMessages(request, env.DB);
  if (pathname === '/admin/quiz' || pathname.startsWith('/admin/quiz/')) return quizAdmin(request, env.DB);
  if (pathname === '/admin/wall' || pathname.startsWith('/admin/wall/')) return wallAdmin(request, env.DB);
  if (pathname === '/admin/riddles' || pathname.startsWith('/admin/riddles/')) return riddleAdmin(request, env.DB);
  if (pathname === '/admin/invites' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { count?: unknown; expires_days?: unknown };
    const count = Number(body.count ?? 1);
    const days = Number(body.expires_days ?? 14);
    if (!Number.isInteger(count) || count < 1 || count > 50 || !Number.isInteger(days) || days < 1 || days > 60) {
      return Response.json({ error: 'count is 1 to 50 and expires_days 1 to 60.' }, { status: 400, headers: noStore });
    }
    const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
    const invites = Array.from({ length: count }, () => newSecret('inv_'));
    const insert = env.DB.prepare('INSERT INTO invites (digest, expires_at) VALUES (?, ?)');
    await env.DB.batch(await Promise.all(invites.map(async (code) => insert.bind(await sha256Hex(code), expiresAt))));
    return Response.json({ invites, expires_at: expiresAt, shown_once: true }, { headers: noStore });
  }
  return Response.json({ error: 'Not found.' }, { status: 404, headers: noStore });
}
