import type { Fetcher } from './explorers';

// Turnstile's siteverify for the /wall form (states §10, draft step 3). Any doubt (a refusal, a non-200, a redirect,
// a timeout, malformed JSON) reads as a failed check.

export const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** Cloudflare's always-pass test secret: its answer has no action and hostname example.com, and every token passes. */
export const TEST_SECRET = '1x0000000000000000000000000000000AA';
/** `wrangler dev`'s hosts, as URL.hostname gives them. */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
/** The widget's data-action on /wall. */
export const ACTION = 'wall_draft';

/** The seam tests replace, so they never reach the network. */
export const turnstileNet: { fetch: Fetcher } = { fetch: (url, init) => fetch(url, init) };

export async function verifyTurnstile(secret: string, token: string, remoteip: string | null, hostname: string): Promise<boolean> {
  try {
    const res = await turnstileNet.fetch(SITEVERIFY, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret, response: token, ...(remoteip ? { remoteip } : {}) }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return false;
    }
    const out = (await res.json()) as { success?: unknown; action?: unknown; hostname?: unknown };
    if (out.success !== true) return false;
    // Local dev only: a deployment given the test secret by mistake must fail closed, not pass every token.
    return (out.action === ACTION && out.hostname === hostname) || (secret === TEST_SECRET && LOOPBACK.includes(hostname));
  } catch {
    return false;
  }
}
