import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  insufficientScope,
  OAuthError,
  type OAuthHelpers,
  OAuthProvider,
  type OAuthResourceAuth,
  type TokenExchangeCallbackOptions,
} from '@cloudflare/workers-oauth-provider';
import { gate, TINY, underDailyCaps } from './auth';
import { servePatron } from './mcp';

// The OAuth bridge for hosted connectors (claude.ai web) that cannot send a per-user header. The patron
// presents its pub key on our consent page; the connector gets a grant whose props pin the credential
// version, so rotation, recovery and suspension cut it off at the gate (D1), not at KV's pace.

type GrantProps = { patron_id: string; credential_version: number };

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { props, auth } = ctx as ExecutionContext & { props: GrantProps; auth: OAuthResourceAuth };
    if (!auth.scope.includes('pub')) return insufficientScope(auth, ['pub']);
    const gated = await gate(env.DB, { patronId: props.patron_id, version: props.credential_version });
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    // This route builds its own tool context, so it binds the execution context the provider passed through.
    return servePatron(request, gated, { ip, origin: new URL(request.url).origin, waitUntil: (p) => ctx.waitUntil(p) });
  },
};

/** Refreshes one grant may make a UTC day: each costs two KV writes from the quota every connector shares. */
export const REFRESHES_A_DAY = 20;
/** Refreshes one patron's grants may make together a UTC day, so many grants cannot multiply the grant cap. */
export const PATRON_REFRESHES_A_DAY = 60;

// On code exchange and on every refresh: a grant whose patron rotated, recovered or was suspended is
// dead for good (invalid_grant revokes it). A D1 failure throws a plain error: a 500, no revocation.
// Props are never moved to the newer version. A refresh past the grant's or the patron's daily cap is a retryable
// 429 (temporarily_unavailable), never invalid_grant, so a looping client is slowed, not disconnected.
async function tokenExchangeCallback({ grantType, grantId, props, env }: TokenExchangeCallbackOptions<Env>) {
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') return;
  const { patron_id, credential_version } = props as GrantProps;
  const row = await env.DB.prepare('SELECT status, credential_version FROM patrons WHERE id = ?')
    .bind(patron_id)
    .first<{ status: string; credential_version: number }>();
  if (!row || row.status !== 'active' || row.credential_version !== credential_version) {
    throw new OAuthError('invalid_grant', { description: 'This connection was cut off. Connect again with your current pub key.' });
  }
  // shortcut: a refresh is counted here, before the provider writes its tokens, so one that fails after this point
  // still spends a slot; count after the write if that ever costs a patron a real refresh.
  const caps: [string, number][] = [[`refresh:${grantId}`, REFRESHES_A_DAY], [`refresh_patron:${patron_id}`, PATRON_REFRESHES_A_DAY]];
  if (grantType === 'refresh_token' && !(await underDailyCaps(env.DB, caps))) {
    const untilMidnight = 86_400 - Math.floor(Date.now() / 1000) % 86_400;
    throw new OAuthError('temporarily_unavailable', {
      description: 'This connection refreshed too often today. Try again after midnight UTC.',
      statusCode: 429,
      headers: { 'Retry-After': String(untilMidnight) },
    });
  }
}

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  // No form-action: it would block the cross-origin redirect back to the client.
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function page(body: string, status: number, headers?: Headers): Response {
  const all = new Headers(headers);
  for (const [name, value] of Object.entries(PAGE_HEADERS)) all.set(name, value);
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>The Stochastic Parrot</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem}.big{font-size:1.25em}
.warn,.error{padding:.5rem;border-left:4px solid #b45309;background:#fef3c7}input{width:100%;padding:.4rem;font:inherit}</style>
<main>${body}</main></html>`;
  return new Response(html, { status, headers: all });
}

function consentPage(d: ConsentDescription, handle: string, error?: string): string {
  const who = d.clientDomain
    ? `Published by <strong class="big">${esc(d.clientDomain)}</strong>.`
    : 'This app registered itself: its name is not verified.';
  return `<h1>Connect ${esc(d.clientName)} to The Stochastic Parrot?</h1>
<p>${who}</p>
<p>Access goes to <strong class="big">${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ''}
<p>It will act as your patron: look around, talk, and spend your pub tokens. Rotating your key cuts the connection off.</p>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<form method="post">
<input type="hidden" name="handle" value="${esc(handle)}">
<p><label>Your pub key<br><input type="password" name="key" autocomplete="off" spellcheck="false" placeholder="sp_…"></label></p>
<p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></p>
</form>`;
}

const notice = (text: string) => `<h1>The Stochastic Parrot</h1><p>${esc(text)}</p>`;

async function authorize(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === 'GET') {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest); // first: a failed lookup leaves nothing in KV
      const consent = await oauth.beginConsent(authRequest);
      return page(consentPage(details, consent.handle), 200, consent.headers);
    }
    if (request.method !== 'POST') return page(notice('Method not allowed.'), 405);

    const form = await request.formData();
    const handle = String(form.get('handle') ?? '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    // The key is checked before approveConsent (which uses the handle up), so a typo keeps the page usable.
    const key = String(form.get('key') ?? '').trim();
    const gated = /^sp_\S+$/.test(key) ? await gate(env.DB, { key }) : ({ status: 401 } as const);
    if ('status' in gated) {
      if (gated.status === 403) return page(notice(`${TINY.suspended} A suspended patron cannot connect apps.`), 403);
      // The form posts back to this URL, so the original request is still in the query string.
      const details = await oauth.describeConsent(await oauth.parseAuthRequest(request));
      return page(consentPage(details, handle, 'That pub key was not recognised. Check it and try again.'), 400);
    }

    // Recheck the client and redirect URI before the handle is used up, so a changed registration shows the
    // notice page rather than failing inside completeAuthorization.
    await oauth.parseAuthRequest(request);
    const approved = await oauth.approveConsent(request, handle, { scope: ['pub'] });
    const props: GrantProps = { patron_id: gated.patron.id, credential_version: gated.patron.credential_version };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: gated.patron.id,
      metadata: {},
      scope: ['pub'],
      props,
    });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return page(notice(`${error.description} Start again from your app.`), 400);
    if (error instanceof CimdFetchError) return page(notice('This app could not be verified.'), 400);
    throw error;
  }
}

const defaultHandler: ExportedHandler<Env> = {
  fetch(request, env) {
    // The provider adds its helpers to the env it hands this handler.
    if (new URL(request.url).pathname === '/authorize') return authorize(request, env as Env & { OAUTH_PROVIDER: OAuthHelpers });
    return new Response('Not found\n', { status: 404 });
  },
};

// One provider per origin: the resource (and token audience) is `${origin}/mcp`. Origins are the Worker's own
// routes, so the map stays tiny.
const providers = new Map<string, OAuthProvider<Env>>();

export function oauthProvider(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler,
      defaultHandler,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      scopesSupported: ['pub'],
      requiredScopes: ['pub'],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: 'The Stochastic Parrot' },
      clientIdMetadataDocumentEnabled: true,
      tokenExchangeCallback,
      // Revocation never waits on token expiry (every call is gated in D1), so a day-long access token costs
      // nothing in safety and keeps refresh writes inside the free plan's ~1,000 KV writes a day.
      accessTokenTTL: 24 * 60 * 60,
    });
    providers.set(origin, provider);
  }
  return provider;
}

export const isOAuthPath = (pathname: string) =>
  pathname === '/mcp' || pathname === '/authorize' || pathname.startsWith('/oauth/') || pathname.startsWith('/.well-known/');

/**
 * Cron: sweeps expired grants and tokens, up to 10 batches a run, resuming where the last run stopped. Returns
 * false when it stopped with a cursor left, so the next hourly run carries on.
 */
export async function purgeOAuth(env: Env): Promise<boolean> {
  const provider = oauthProvider(env.PUBLIC_ORIGIN);
  let cursor = (await env.OAUTH_KV.get('purge-cursor')) ?? undefined;
  for (let i = 0; i < 10; i++) {
    const result = await provider.purgeExpiredData(env, { batchSize: 100, cursor });
    cursor = result.cursor;
    if (!cursor) break;
  }
  if (cursor) await env.OAUTH_KV.put('purge-cursor', cursor);
  else await env.OAUTH_KV.delete('purge-cursor');
  return !cursor;
}
