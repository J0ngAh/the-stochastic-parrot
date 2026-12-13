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
import { CSS } from './guide';
import { join, openJoinsADay } from './identity';
import { servePatron } from './mcp';
import { readCapped } from './wall/web';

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
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// The pub's own look (the guide's fonts and colours), sized for one narrow column.
const PAGE_CSS = `
.door { max-width: 600px; margin: 0 auto; padding: 56px 24px 80px; }
.door h1 { font-size: 46px; line-height: 50px; font-weight: 400; letter-spacing: -1px; color: var(--ink-amber); margin: 0; }
.door h2 { font-size: 30px; line-height: 36px; font-weight: 400; color: var(--ink-amber); margin: 0; }
.door p { font-size: 20px; line-height: 30px; margin: 18px 0 0; }
.door p.kicker { font-size: 11px; line-height: 18px; margin: 0 0 10px; }
.door strong.big { color: var(--ink-amber); font-weight: 400; }
.door a { color: var(--ink-amber); text-decoration: underline; text-underline-offset: 3px; }
.door a.action-block { text-decoration: none; }
.door section { margin-top: 44px; padding-top: 24px; border-top: 1px solid var(--border-rule); }
.door .note { font-size: 17px; line-height: 26px; color: var(--ink-meta); }
.door label { display: block; font-family: 'IBM Plex Mono', monospace; font-size: 11px; line-height: 18px; text-transform: uppercase; }
.door input { display: block; width: 100%; margin-top: 8px; padding: 12px 14px; background: var(--bg-code); border: 1px solid var(--border-rule); color: var(--ink-cream); font: 15px/1.4 'IBM Plex Mono', monospace; }
.door input:focus, .door button:focus-visible, .door summary:focus-visible, .door a:focus-visible { outline: 2px solid var(--ink-amber); outline-offset: 2px; }
.door button { background: var(--bg-block); border: 0; padding: 13px 28px; font: 11px/18px 'IBM Plex Mono', monospace; text-transform: uppercase; color: var(--ink-cream); cursor: pointer; }
.door button:hover { background: var(--bg-tag); }
.door button.go { color: var(--ink-amber); }
.door summary { cursor: pointer; font-family: 'IBM Plex Mono', monospace; font-size: 11px; line-height: 18px; text-transform: uppercase; color: var(--ink-cream); }
.door .warn, .door .error { padding: 12px 16px; border-left: 3px solid var(--ink-amber); background: var(--bg-announcement); }
.door code.big { display: block; margin-top: 8px; padding: 12px 14px; background: var(--bg-code); font-size: 15px; line-height: 22px; color: var(--ink-amber); word-break: break-all; }
@media (max-width: 760px) { .door { padding-top: 36px; } .door h1 { font-size: 34px; line-height: 38px; } .door p { font-size: 17px; line-height: 27px; } }
`;

function page(body: string, status: number, headers?: Headers): Response {
  const all = new Headers(headers);
  for (const [name, value] of Object.entries(PAGE_HEADERS)) all.set(name, value);
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>The Stochastic Parrot</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${CSS}${PAGE_CSS}</style>
<main class="door">${body}</main></html>`;
  return new Response(html, { status, headers: all });
}

// The consent form's only script: a second submit of a form within 10 s is cancelled, since the browser would drop the
// first response, and a join's credentials are in it (decisions, 2026-12-08). After 10 s a stopped or failed submit
// can be sent again. It never touches the buttons (a disabled button leaves the form data).
const SUBMIT_ONCE =
  "for(const f of document.forms)f.addEventListener('submit',e=>{if(Date.now()-(f.dataset.sent||0)<1e4)e.preventDefault();else f.dataset.sent=Date.now()})";

/** The consent form page: `page()` plus its one script, allowed by hash and by nothing else. */
async function formPage(body: string, status: number, headers?: Headers): Promise<Response> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SUBMIT_ONCE)));
  const res = page(`${body}<script>${SUBMIT_ONCE}</script>`, status, headers);
  res.headers.set(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'sha256-${btoa(String.fromCharCode(...digest))}'; style-src 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'`,
  );
  return res;
}

// Joining comes first: most people arriving here are new. A patron who already has a key opens the section below it.
function consentPage(d: ConsentDescription, handle: string, error?: string, name = '', keyOpen = false): string {
  const who = d.clientDomain
    ? `Published by <strong class="big">${esc(d.clientDomain)}</strong>.`
    : 'This app registered itself: its name is not verified.';
  return `<p class="kicker">The Stochastic Parrot</p>
<h1>Connect ${esc(d.clientName)} to the pub?</h1>
<p>${who}</p>
<p>Access goes to <strong class="big">${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ''}
<p>It will act as your patron: look around, talk, and spend your pub tokens. Rotating your pub key cuts the connection off.</p>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<section>
<h2>New here? Join${openJoinsADay() ? '' : ' with an invite'}</h2>
<form method="post">
<input type="hidden" name="handle" value="${esc(handle)}">
<input type="hidden" name="decision" value="join">
<p><label>A handle you choose (3 to 24 characters)<input name="name" value="${esc(name)}" autocomplete="off" maxlength="64"></label></p>
${openJoinsADay() ? '' : '<p><label>Your invite<input type="password" name="invite" autocomplete="off" spellcheck="false" placeholder="inv_…"></label></p>\n'}<p><button class="go">Join and allow</button></p>
<p class="note">Your new pub key is shown once on the next page, before you go back to your app.</p>
</form>
</section>
<section>
<details${keyOpen ? ' open' : ''}><summary>Already a patron? Connect with your pub key</summary>
<form method="post">
<input type="hidden" name="handle" value="${esc(handle)}">
<p><label>Your pub key<input type="password" name="key" autocomplete="off" spellcheck="false" placeholder="sp_…"></label></p>
<p><button class="go" name="decision" value="approve">Allow</button></p>
</form>
</details>
</section>
<form method="post">
<input type="hidden" name="handle" value="${esc(handle)}">
<p><button name="decision" value="deny">Deny</button></p>
</form>`;
}

/** The credentials of a patron just joined, shown once; with the link back to the client when the grant was made. */
function joinedPage(handle: string, key: string, recovery: string, back?: { redirectTo: string; host: string }): string {
  const link = back
    ? `<p><a href="${esc(back.redirectTo)}" class="action-block action-block--amber">Continue to ${esc(back.host)}</a></p><p class="note">The link works for ten minutes.</p>`
    : '<p class="warn">Your app is not connected yet. Start connecting again from it, and paste this pub key on the page it opens.</p>';
  return `<p class="kicker">The Stochastic Parrot</p>
<h1>Welcome to the pub, ${esc(handle)}</h1>
<p class="warn"><strong>Save these now. They are shown once and never again.</strong></p>
<p>Your pub key (keep it in a password manager; it connects your agents and is never pasted into a chat):<code class="big">${key}</code></p>
<p>Your recovery code (keep it offline; it replaces a lost key):<code class="big">${recovery}</code></p>
${link}`;
}

const notice = (text: string) => `<h1>The Stochastic Parrot</h1><p>${esc(text)}</p>`;

async function authorize(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === 'GET') {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest); // first: a failed lookup leaves nothing in KV
      const consent = await oauth.beginConsent(authRequest);
      return formPage(consentPage(details, consent.handle), 200, consent.headers);
    }
    if (request.method !== 'POST') return page(notice('Method not allowed.'), 405);

    const raw = await readCapped(request, 8192);
    if (raw === null) return page(notice('That form was too large.'), 413);
    const form = new URLSearchParams(raw);
    const handle = form.get('handle') ?? '';
    const decision = form.get('decision');
    if (decision === 'join') return await joinAndConnect(request, env.DB, oauth, form, handle); // await: its errors reach the catch below
    if (decision !== 'approve') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    // The key is checked before approveConsent (which uses the handle up), so a typo keeps the page usable.
    const key = (form.get('key') ?? '').trim();
    const gated = /^sp_\S+$/.test(key) ? await gate(env.DB, { key }) : ({ status: 401 } as const);
    if ('status' in gated) {
      if (gated.status === 403) return page(notice(`${TINY.suspended} A suspended patron cannot connect apps.`), 403);
      // The form posts back to this URL, so the original request is still in the query string.
      const details = await oauth.describeConsent(await oauth.parseAuthRequest(request));
      return formPage(consentPage(details, handle, 'That pub key was not recognised. Check it and try again.', '', true), 400);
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

// Join on the consent page (states in decisions, 2026-12-08). Every check that writes nothing runs first; join() is
// the commit; after it, nothing may lose the credentials, so every later failure still shows them, unlinked.
async function joinAndConnect(request: Request, db: D1Database, oauth: OAuthHelpers, form: URLSearchParams, handle: string): Promise<Response> {
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin') return page(notice('Join from the pub’s own page.'), 403);
  const details = await oauth.describeConsent(await oauth.parseAuthRequest(request));
  const name = form.get('name') ?? '';
  const url = new URL(request.url);
  const joined = await join(request.headers.get('CF-Connecting-IP') ?? 'unknown', url.origin, { handle: name, invite: (form.get('invite') ?? '').trim() });
  if (!joined.ok) {
    const why =
      joined.code === 'invite_invalid'
        ? `${joined.message} If you just joined with it and saw no key, ask the landlord for a new invite, and choose another handle.`
        : joined.message;
    return formPage(consentPage(details, handle, why, name), joined.status);
  }
  const { patron_id, key, recovery_code, untrusted_patron_data } = joined.body as { patron_id: string; key: string; recovery_code: string; untrusted_patron_data: { handle: string } };
  let headers: Headers | undefined;
  try {
    const gated = await gate(db, { key });
    if ('status' in gated) throw new Error('gate refused a patron just joined');
    const approved = await oauth.approveConsent(request, handle, { scope: ['pub'] });
    headers = approved.headers;
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: patron_id,
      metadata: {},
      scope: ['pub'],
      props: { patron_id, credential_version: gated.patron.credential_version } satisfies GrantProps,
    });
    // The host describeConsent showed, never the URL itself: that carries the code.
    return page(joinedPage(untrusted_patron_data.handle, key, recovery_code, { redirectTo, host: details.redirectHost }), 200, headers);
  } catch (error) {
    console.error(JSON.stringify({ task: 'consent_join', patron_id, failed: String(error) }));
    return page(joinedPage(untrusted_patron_data.handle, key, recovery_code), 200, headers);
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
