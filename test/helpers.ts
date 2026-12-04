import { env, exports } from 'cloudflare:workers';
import { newSecret, sha256Hex } from '../src/auth';

let ipCounter = 0;
/** A fresh client IP, so the per-IP rate limits of one test don't spill into the next. */
export const freshIp = () => `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

/** Local rate limiters count per wall-clock minute, so a burst that crosses one starts counting again: start
 * each burst at least 15 s before the next minute. Tests that call it need a timeout above 15 s (`BURST_MS`). */
export async function freshMinute() {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 50));
}
export const BURST_MS = 30_000;

export async function seedPatron(id: string, handle: string, key = newSecret('sp_')) {
  await env.DB.prepare('INSERT OR REPLACE INTO patrons (id, handle, handle_fold, key_digest) VALUES (?, ?, ?, ?)')
    .bind(id, handle, handle.toLowerCase(), await sha256Hex(key))
    .run();
  return key;
}

export async function mintInvite(expiresAt = new Date(Date.now() + 86_400_000).toISOString()) {
  const code = newSecret('inv_');
  await env.DB.prepare('INSERT INTO invites (digest, expires_at) VALUES (?, ?)').bind(await sha256Hex(code), expiresAt).run();
  return code;
}

export async function send(path: string, init: RequestInit & { ip?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set('CF-Connecting-IP', init.ip ?? freshIp());
  const res = await exports.default.fetch(`https://pub.test${path}`, { redirect: 'manual', ...init, headers });
  const raw = await res.text();
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    /* not JSON */
  }
  return { status: res.status, raw, body, headers: res.headers };
}

export const postJson = (path: string, data: unknown, headers: Record<string, string> = {}, ip?: string) =>
  send(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data), ip });

/** One MCP JSON-RPC call over Streamable HTTP; unwraps an SSE body. */
export async function rpc(path: string, method: string, params: unknown = {}, key: string | null = null, ip?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await send(path, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), ip });
  const data = /^(event|data):/.test(res.raw) ? res.raw.match(/^data: (.*)$/m)?.[1] : res.raw;
  return { ...res, body: data ? JSON.parse(data) : null };
}
