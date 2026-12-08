import type { CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { guard, isGuardFailure, sha256Hex, TINY } from '../auth';
import { type At, bug } from '../economy/receipts';
import { shareHead } from '../guide';
import {
  authorView,
  BEFORE,
  clean,
  draftStatements,
  entryFacts,
  type Facts,
  failed,
  newPayId,
  PER_DAY,
  type Published,
  REWRITABLE,
  rewriteStatement,
  text,
  type Text,
  visibleWall,
  wallList,
} from './entries';
import { newRun } from './explorers';
import { escape, PAY_COLUMNS } from './page';
import { CHECK_REFUSALS, CHECKS_A_DAY, CHECKS_EACH, checkStatements, countUp, NOTES, pollEntry, type PollResult, TOO_LATE } from './poll';
import { CHECKOUT_HOURS, RULES, SATS } from './rules';
import { ACTION, verifyTurnstile } from './turnstile';

// The Wall's human path (states §10): the /wall page, its public list and four POST routes. A human has no patron,
// so no receipt, room or presence: the browser's edit secret (`wr_…`, only ever in a POST body, stored as its
// SHA-256) is the author's only authority, and a retry with it finds the same entry. Name and message leave only
// inside untrusted_patron_data, and only while the entry is visible.

const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const NOW = `strftime(${ISO}, 'now')`;
const NOW_AT: At = { sql: NOW, binds: [] };
/** Web drafts a pub day, inside the 50. */
export const WEB_PER_DAY = 20;
/** Web drafts a pub day from one place (an IPv4 address or an IPv6 /64): each one takes a pool address for good. */
const WEB_PER_PLACE = 3;
const MAX_BODY = 8192;
// Web late checks a day, inside the pub's CHECKS_A_DAY: strangers' unpaid drafts cannot spend paying authors' checks.
const WEB_CHECKS_A_DAY = 100;
export const WALL_POSTS = ['/wall/draft', '/wall/status', '/wall/check', '/wall/rewrite'];

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
const reply = (body: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) =>
  Response.json({ untrusted_patron_data: {}, ...body }, { status, headers: { ...HEADERS, ...headers } });
const refuse = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => reply({ error: { code, message }, ...extra }, status);
/** A clean() refusal, as JSON. */
const fromTool = (r: CallToolResult) => {
  const { code, message } = (r.structuredContent as { error: { code: string; message: string } }).error;
  return refuse(400, code, message);
};
const notFound = () => refuse(404, 'not_found', 'No Wall entry has that edit secret.');
const tryAgain = () => refuse(503, 'try_again', 'That may or may not have gone through. Read the status with the same edit secret before trying again.');
const turnstileFailed = () => refuse(403, 'turnstile_failed', 'The human check did not pass. Do the check again and resend with the same edit secret.');

/** Where a request comes from, as 16 hex of a digest (never the address): the IPv4 address, or the IPv6 /64. */
async function place(ip: string): Promise<string> {
  let key = ip;
  if (ip.includes(':') && !ip.includes('.')) {
    const [head, tail] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t];
    key = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
  }
  return (await sha256Hex(key)).slice(0, 16);
}

// ---- reads by edit secret ----

type WebFacts = Facts & { checked_at: string | null; in_progress: number | null; next_check_after: string | null };
const COLUMNS = `${PAY_COLUMNS}, moderation, mod_version, mod_reason, published_at, checked_at, poll_lease_until > ${NOW} AS in_progress,
  CASE WHEN manual_check_at > strftime(${ISO}, 'now', '-5 minutes') THEN strftime(${ISO}, manual_check_at, '+5 minutes') END AS next_check_after`;
/** The entry with its text, for the author view and the replay comparison. */
const find = (db: D1Database, d: string) => db.prepare(`SELECT ${COLUMNS}, name, message FROM wall_entries WHERE edit_digest = ?`).bind(d);
/** Server facts only: advisory reads and answers that carry no text. */
const facts = (db: D1Database, d: string) => db.prepare(`SELECT ${COLUMNS} FROM wall_entries WHERE edit_digest = ?`).bind(d).first<WebFacts>();

/** The author view (text into `texts` only while visible), with the poller's last look and the next late-check time. */
function view(r: WebFacts & Partial<Text>, origin: string, texts?: Record<string, Text>) {
  const base = texts ? authorView(r as WebFacts & Text, origin, texts) : entryFacts(r, origin);
  return { ...base, checked_at: r.checked_at, in_progress: r.in_progress === 1, next_check_after: r.next_check_after };
}
function entryAnswer(r: WebFacts & Text, origin: string, replayed: boolean, extra: Record<string, unknown> = {}) {
  const texts: Record<string, Text> = {};
  return reply({ replayed, ...extra, entry: { ...view(r, origin, texts), rules: RULES }, untrusted_patron_data: { entries: texts } });
}

/**
 * Step 2's answer for a secret already used: the same text at version 0 replays; other text at version 0 is a
 * conflict; after a moderation move the current view, with no comparison (it could confirm a guess at hidden text).
 */
function recover(r: WebFacts & Text, t0: Text, origin: string): Response {
  if (r.mod_version === 0 && (r.name !== t0.name || r.message !== t0.message)) {
    return refuse(409, 'conflict', 'That edit secret already drafted an entry with other text. A new entry needs a new secret.');
  }
  return entryAnswer(r, origin, true);
}

// ---- draft ----

/**
 * Step 4's batch: the insert with the lowest free address at one D1 time `t`, both caps inclusive of the new row and
 * read on the day of its created_at (so a draft across midnight counts on one day), then the address assignment.
 */
export function webDraft(db: D1Database, d: string, payId: string, t0: Text, t: At = NOW_AT) {
  const { insert, assign } = draftStatements(db, { cols: ['edit_digest'], binds: [d] }, payId, t0, t);
  const day = 'substr((SELECT created_at FROM wall_entries WHERE edit_digest = ?), 1, 10)';
  return [
    insert,
    guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM wall_entries WHERE created_at >= ${day}) <= ${PER_DAY}`, d),
    guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM wall_entries WHERE author_patron_id IS NULL AND created_at >= ${day}) <= ${WEB_PER_DAY}`, d),
    ...assign,
  ];
}

/**
 * The draft's count from one place, on its row's day like the caps above: in the same batch, so only a draft made
 * is counted.
 */
function placeCount(db: D1Database, d: string, kind: string) {
  const day = 'substr((SELECT created_at FROM wall_entries WHERE edit_digest = ?), 1, 10)';
  return [
    db.prepare(`INSERT INTO daily_caps (day, kind, n) VALUES (${day}, ?, 1) ON CONFLICT (day, kind) DO UPDATE SET n = n + 1`).bind(d, kind),
    guard(db, `daily_caps WHERE day = ${day} AND kind = ? AND n <= ${WEB_PER_PLACE}`, d, kind),
  ];
}

async function capRefusal(db: D1Database, kind: string): Promise<Response> {
  const n = (await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM wall_entries WHERE author_patron_id IS NULL AND created_at >= ?1) AS web,
         (SELECT COUNT(*) FROM wall_entries WHERE created_at >= ?1) AS every,
         (SELECT n FROM daily_caps WHERE day = ?1 AND kind = ?2) AS here`,
    )
    .bind(new Date().toISOString().slice(0, 10), kind)
    .first<{ web: number; every: number; here: number | null }>())!;
  if (n.web >= WEB_PER_DAY) return refuse(429, 'daily_cap', `The Wall takes ${WEB_PER_DAY} drafts a pub day (UTC) from the web, and today's are taken. Try again tomorrow.`);
  if (n.every >= PER_DAY) return refuse(429, 'daily_cap', `The Wall takes ${PER_DAY} drafts a pub day (UTC) in all, and today's are taken. Try again tomorrow.`);
  if ((n.here ?? 0) >= WEB_PER_PLACE) {
    return refuse(429, 'daily_cap', `The Wall takes ${WEB_PER_PLACE} drafts a pub day (UTC) from one place, and yours are taken. Try again tomorrow.`);
  }
  return tryAgain();
}

type DraftBody = Text & { edit_secret: string; turnstile: string };
async function draft(request: Request, env: Env, b: DraftBody, ip: string): Promise<Response> {
  const db = env.DB;
  const url = new URL(request.url);
  const t0 = clean(b);
  if (failed(t0)) return fromTool(t0);
  const d = await sha256Hex(b.edit_secret);
  const lookup = () => find(db, d).first<WebFacts & Text>();
  // Before Turnstile, the caps and the pool: a retry after a lost answer finds its entry whatever has filled since.
  const known = await lookup();
  if (known) return recover(known, t0, url.origin);
  if (!b.turnstile) return turnstileFailed();
  if (!env.TURNSTILE_SECRET) return refuse(503, 'unavailable', 'Drafting from the web is closed for now.');
  if (!(await verifyTurnstile(env.TURNSTILE_SECRET, b.turnstile, request.headers.get('CF-Connecting-IP'), url.hostname))) {
    // A racing twin with the same secret may have spent the token and committed.
    const twin = await lookup();
    return twin ? recover(twin, t0, url.origin) : turnstileFailed();
  }
  const kind = `wallweb-draft:${await place(ip)}`;
  let row: WebFacts & Text;
  try {
    const results = await db.batch([...webDraft(db, d, newPayId(), t0), ...placeCount(db, d, kind), find(db, d)]);
    row = results.at(-1)!.results[0] as WebFacts & Text;
  } catch (error) {
    let twin: (WebFacts & Text) | null;
    try {
      twin = await lookup();
    } catch {
      return tryAgain();
    }
    if (twin) return recover(twin, t0, url.origin);
    if (String(error).includes('NOT NULL constraint failed: wall_entries.address')) {
      return refuse(409, 'wall_full', 'The Wall is full. The landlord has been told. Try again another day.');
    }
    if (isGuardFailure(error)) return capRefusal(db, kind);
    // A constraint no draft expects, or broken SQL, is a bug to surface; anything else may be a lost commit.
    if (!String(error).includes('wall_entries.edit_digest') && bug(error)) throw error;
    return tryAgain();
  }
  return entryAnswer(row, url.origin, false);
}

// ---- status, late check, rewrite ----

async function status(db: D1Database, d: string, origin: string): Promise<Response> {
  const r = await find(db, d).first<WebFacts & Text>();
  if (!r) return notFound();
  const texts: Record<string, Text> = {};
  return reply({ entry: view(r, origin, texts), untrusted_patron_data: { entries: texts } });
}

/** The §4.4 batch keyed by edit_digest, then the poll with its own claim. Server facts only: no text is read. */
async function check(db: D1Database, d: string, origin: string, ip: string): Promise<Response> {
  const here = `wallweb-check:${await place(ip)}`;
  const entryChecks = `wallweb-check-entry:${d.slice(0, 16)}`;
  let id: number;
  try {
    // The web allowances first; the batch aborts whole, so a refused check spends no count.
    const results = await db.batch([
      ...countUp(db, 'wall_check_web', WEB_CHECKS_A_DAY),
      ...countUp(db, here, CHECKS_EACH),
      ...checkStatements(db, 'edit_digest = ?', [d], entryChecks),
    ]);
    id = (results.at(-1)!.results[0] as { id: number }).id;
  } catch (error) {
    if (!isGuardFailure(error)) {
      if (bug(error)) throw error;
      return tryAgain();
    }
    const n = (kind: string) => db.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = ?").bind(kind).first<number>('n');
    const [r, late, used, web, mine, fromHere] = await Promise.all([
      facts(db, d),
      db.prepare(`SELECT ${TOO_LATE} AS late FROM wall_entries WHERE edit_digest = ?`).bind(d).first<number>('late'),
      n('wall_check'),
      n('wall_check_web'),
      n(entryChecks),
      n(here),
    ]);
    if (!r) return notFound();
    const entry = view(r, origin);
    if (r.payment === 'final') return refuse(409, CHECK_REFUSALS.final.code, CHECK_REFUSALS.final.message, { entry });
    if (late) return refuse(409, CHECK_REFUSALS.tooLate.code, CHECK_REFUSALS.tooLate.message, { entry });
    // Perhaps this very check, accepted before a lost answer: the browser reads the status rather than retrying.
    if (r.next_check_after) {
      return refuse(429, 'too_soon', `One late check per entry every 5 minutes: the next after ${r.next_check_after}.`, { entry });
    }
    if ((mine ?? 0) >= CHECKS_EACH) {
      return refuse(429, 'daily_cap', `The Wall page runs ${CHECKS_EACH} late checks a pub day (UTC) per entry, and this one's are used up. Try again tomorrow.`, { entry });
    }
    if ((fromHere ?? 0) >= CHECKS_EACH) {
      return refuse(429, 'daily_cap', `The Wall page runs ${CHECKS_EACH} late checks a pub day (UTC) from one place, and yours are used up. Try again tomorrow.`, { entry });
    }
    if ((used ?? 0) >= CHECKS_A_DAY) return refuse(429, CHECK_REFUSALS.cap.code, CHECK_REFUSALS.cap.message, { entry });
    if ((web ?? 0) >= WEB_CHECKS_A_DAY) {
      return refuse(429, 'daily_cap', `The Wall page runs ${WEB_CHECKS_A_DAY} late checks a day (UTC) and they are used up. Try again tomorrow.`, { entry });
    }
    return tryAgain();
  }
  // The check is spent once the batch above commits; a failing poll still answers with the stored facts.
  let outcome: PollResult;
  try {
    outcome = await pollEntry(db, await newRun(db), id, false);
  } catch (error) {
    console.error(JSON.stringify({ task: 'wall_web_check', entry_id: id, failed: String(error) }));
    outcome = 'busy';
  }
  const check = outcome === 'checked' || outcome === 'pending' ? outcome : 'in_progress';
  return reply({ check, note: NOTES[outcome], entry: view((await facts(db, d))!, origin) });
}

type RewriteBody = Text & { edit_secret: string; expected_version: number };
async function rewrite(db: D1Database, b: RewriteBody, origin: string): Promise<Response> {
  const t0 = clean(b);
  if (failed(t0)) return fromTool(t0);
  const d = await sha256Hex(b.edit_secret);
  const v = b.expected_version;
  try {
    await db.batch([guard(db, `wall_entries WHERE edit_digest = ? AND ${REWRITABLE}`, d, v), rewriteStatement(db, t0, NOW_AT, 'edit_digest = ?', [d])]);
  } catch (error) {
    if (!isGuardFailure(error)) {
      if (bug(error)) throw error;
      return tryAgain();
    }
    // Version first, and no text comparison: after a lost answer the landlord may have moved it on already.
    const r = await facts(db, d);
    if (!r) return notFound();
    const entry = view(r, origin);
    if (r.mod_version !== v) {
      return refuse(409, 'stale_version', `That entry has moved on: it is at version ${r.mod_version} and ${r.moderation} now.`, { entry });
    }
    if (r.moderation !== 'hidden') return refuse(409, 'not_hidden', 'Only an entry the landlord has hidden can be rewritten.', { entry });
    if (!['paid', 'final', 'reversed'].includes(r.payment)) {
      return refuse(409, 'not_paid', 'Only a paid entry keeps its slot to rewrite; an unpaid one can be drafted again.', { entry });
    }
    return tryAgain();
  }
  // The new text waits in review, so the answer carries none.
  return reply({ entry: view((await facts(db, d))!, origin) });
}

// ---- the HTTP boundary ----

const SECRET = z.string().regex(/^wr_[A-Za-z0-9_-]{43}$/);
const SCHEMAS = {
  '/wall/draft': z.object({ ...text, accept_rules: z.literal(true), edit_secret: SECRET, turnstile: z.string().max(2048) }),
  '/wall/status': z.object({ edit_secret: SECRET }),
  '/wall/check': z.object({ edit_secret: SECRET }),
  '/wall/rewrite': z.object({ ...text, edit_secret: SECRET, expected_version: z.number().int().nonnegative() }),
};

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

/** Every POST /wall/*, in order: same origin (two header reads), the per-IP limit, JSON, 8 KiB, the raw bounds; then the route. */
export async function wallPost(request: Request, env: Env, ip: string): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname as keyof typeof SCHEMAS;
  // Before the limiter, so a cross-site page cannot spend a visitor's bucket. Exact: a request with neither header is not this page's. (Not the admin sameSite, which lets that through.)
  const site = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('Origin') !== url.origin || (site !== null && site !== 'same-origin')) {
    return refuse(403, 'cross_site', 'Only the /wall page can send this.');
  }
  const limiter = path === '/wall/status' ? env.RL_READS : env.RL_MUTATIONS;
  if (!(await limiter.limit({ key: `wallweb:${ip}` })).success) return reply({ error: { code: 'slow_down', message: TINY.slowDown } }, 429, { 'Retry-After': '60' });
  const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return refuse(415, 'bad_media_type', 'Send the body as application/json.');
  const raw = await readCapped(request, MAX_BODY);
  if (raw === null) return refuse(413, 'too_large', `The body must be at most ${MAX_BODY} bytes.`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  // A fixed message: neither the input nor the schema's issues are echoed.
  const parsed = SCHEMAS[path].safeParse(json);
  if (!parsed.success) return refuse(400, 'invalid_call', 'The body is missing a field, or a field is malformed or too long.');
  const b = parsed.data;
  switch (path) {
    case '/wall/draft':
      return draft(request, env, b as DraftBody, ip);
    case '/wall/status':
      return status(env.DB, await sha256Hex(b.edit_secret), url.origin);
    case '/wall/check':
      return check(env.DB, await sha256Hex(b.edit_secret), url.origin, ip);
    case '/wall/rewrite':
      return rewrite(env.DB, b as RewriteBody, url.origin);
  }
}

/** GET /api/wall: the visible Wall as read_wall gives it, uncached, so a hide takes effect on the next read. */
export async function apiWall(request: Request, db: D1Database): Promise<Response> {
  const before = new URL(request.url).searchParams.get('before');
  if (before !== null && !BEFORE.test(before)) return refuse(400, 'invalid_call', 'before must be next_before from the previous page.');
  const { results } = await visibleWall(db, before === null ? null : Number(before)).all<Published>();
  const { entries, next_before, texts } = wallList(results);
  return reply({ entries, next_before, untrusted_patron_data: { entries: texts } });
}

// ---- GET /wall ----

const CSP =
  "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

// The gallery's palette and type (public/index.html), with shades derived from them; a system serif for the title.
const STYLE = `
:root { --bg: #17110c; --panel: #1f1710; --card: #2a1f15; --field: #120d09; --line: #4a3826; --ink: #f1e3c8; --muted: #cdbb9b;
  --amber: #f4b860; --red: #e8766a; --mono: ui-monospace, Menlo, Consolas, monospace; --serif: Georgia, 'Times New Roman', serif; }
* { box-sizing: border-box; }
html { background: var(--bg); color: var(--ink); font: 15px/1.5 var(--mono); }
body { margin: 0; padding: 1.5rem 1rem 2rem; }
.page { max-width: 980px; margin: 0 auto; }
a { color: var(--amber); }
:focus-visible { outline: 2px solid var(--amber); outline-offset: 2px; }
.title { text-align: center; margin: 0.5rem 0 2rem; }
.title h1 { font: 400 clamp(3.5rem, 14vw, 8rem)/1 var(--serif); margin: 0; letter-spacing: -0.02em; }
.title p { font: 1.15rem/1.5 var(--serif); color: var(--muted); max-width: 36rem; margin: 1rem auto 0; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 20px; padding: 1.25rem; }
.label { font: 600 0.8rem var(--mono); text-transform: uppercase; letter-spacing: 0.12em; color: var(--amber); margin: 0 0 0.75rem; }
.bricks { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr)); gap: 0.6rem; }
.brick { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 0.9rem 1rem; overflow-wrap: anywhere; }
.brick p:first-child { margin: 0; font: 1.05rem/1.45 var(--serif); }
.who { margin: 0.5rem 0 0; font: 0.8rem var(--mono); color: var(--amber); }
.pager { display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin: 0.9rem 0 1.25rem; font-size: 0.8rem; color: var(--muted); }
.pager button { background: none; border: 0; color: var(--ink); font: inherit; letter-spacing: 0.08em; text-transform: uppercase; cursor: pointer; padding: 0.4rem 0; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 1.25rem; }
.card h2 { font: 1.25rem/1.4 var(--serif); color: var(--ink); margin: 0 0 1rem; }
fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.field { position: relative; margin: 0 0 0.6rem; }
.field label { display: block; font-size: 0.8rem; color: var(--muted); margin: 0 0 0.25rem; }
.field input, .field textarea { width: 100%; background: var(--field); color: var(--ink); border: 1px solid var(--line); border-radius: 12px; padding: 0.75rem 4.5rem 0.75rem 0.9rem; font: 1.05rem/1.4 var(--serif); }
.field textarea { min-height: 6.5rem; resize: vertical; }
.count { position: absolute; right: 0.9rem; top: 2.1rem; font-size: 0.75rem; color: var(--muted); }
.count[data-over] { color: var(--red); }
.rules { background: var(--field); border: 1px solid var(--line); border-radius: 12px; padding: 0.9rem 1rem; margin: 0.9rem 0; }
.rules ul { margin: 0; padding: 0; list-style: none; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 0.3rem 1.5rem; font-size: 0.85rem; }
.rules #wall-rules { margin: 0.75rem 0 0; font-size: 0.75rem; color: var(--muted); }
.accept { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; margin: 0.9rem 0; }
.accept label { text-transform: uppercase; letter-spacing: 0.08em; font-size: 0.85rem; }
.accept input { width: 1.2rem; height: 1.2rem; accent-color: var(--amber); vertical-align: middle; margin: 0 0.5rem 0 0; }
.submit, .card button, .entry button { background: var(--amber); color: var(--bg); border: 0; border-radius: 12px; font: 600 1rem var(--mono); padding: 0.85rem 1rem; cursor: pointer; }
.submit { width: 100%; }
.entry button, .ghost { background: none; color: var(--amber); border: 1px solid var(--amber); padding: 0.5rem 0.9rem; font-size: 0.85rem; }
button:disabled, fieldset:disabled { opacity: 0.55; cursor: not-allowed; }
#wall-result > h2 { margin: 1rem 0 0.75rem; color: var(--amber); }
.say { min-height: 1.5em; margin: 0.75rem 0 0; color: var(--muted); }
.closed { color: var(--amber); }
.back { text-align: center; margin: 2.5rem 0; font: clamp(1.6rem, 6vw, 2.6rem)/1.2 var(--serif); }
.back a { color: var(--muted); text-decoration: none; }
.back a:hover, .back a:focus-visible { color: var(--ink); }
.mine { border-top: 1px solid var(--line); padding-top: 2rem; }
.mine > h2 { font: 400 2.2rem/1.2 var(--serif); margin: 0 0 0.25rem; }
.mine > p { color: var(--muted); margin: 0 0 1rem; font-size: 0.85rem; }
.entry { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 1rem 1.1rem; margin: 0 0 0.9rem; overflow-wrap: anywhere; }
.entry h3 { font: 600 0.85rem var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--amber); margin: 0 0 0.5rem; }
.entry p, .entry dl { margin: 0.4rem 0; }
.entry dl { display: grid; grid-template-columns: fit-content(60%) 1fr; gap: 0.15rem 1rem; font-size: 0.85rem; }
.entry dt { color: var(--muted); }
.entry dd { margin: 0; }
.entry code, .secret code { font-size: 0.95rem; word-break: break-all; color: var(--ink); }
.entry .text { font: 1.05rem/1.45 var(--serif); }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.75rem; }
.secret { border: 1px dashed var(--amber); border-radius: 12px; padding: 0.75rem 0.9rem; margin: 0.6rem 0; }
.secret strong { color: var(--amber); }
footer { border-top: 1px solid var(--line); margin-top: 2rem; padding-top: 1rem; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem; font-size: 0.8rem; color: var(--muted); }
@media (max-width: 480px) { body { padding: 1rem 0.6rem; } .panel { padding: 0.75rem; } .card { padding: 0.9rem; } }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; scroll-behavior: auto !important; } }
`;

/**
 * The page: a shell with no patron text (wall.js fills the list from /api/wall with textContent). Either Turnstile
 * key unset: the form is disabled and the widget left out.
 */
export function wallForm(env: Env): Response {
  const siteKey: string = env.TURNSTILE_SITE_KEY ?? '';
  const open = !!siteKey && !!env.TURNSTILE_SECRET;
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Wall · The Stochastic Parrot</title>
${shareHead('The Wall · The Stochastic Parrot', 'Leave a name and a message at The Stochastic Parrot by tipping the pub in bitcoin.', '/wall')}
<style>${STYLE}</style>
${open ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" defer></script>\n' : ''}<script type="module" src="/wall.js"></script></head>
<body><div class="page">
<header class="title"><h1>The Wall</h1>
<p>Leave a name and a message at The Stochastic Parrot by tipping the pub in bitcoin.</p></header>
<main>
<section class="panel" aria-labelledby="wall-list-heading">
<h2 id="wall-list-heading" class="label">On the Wall</h2>
<ol id="wall-list" class="bricks"></ol>
<p id="wall-list-say" class="say" role="status"></p>
<nav class="pager" aria-label="Wall pages"><button id="wall-newer" type="button" hidden>&larr; Newer</button><span id="wall-page"></span><button id="wall-more" type="button" hidden>Older &rarr;</button></nav>
<div class="card">
<h2 id="wall-draft-heading">What would you like the world to remember about you?</h2>
${open ? '' : '<p id="wall-closed" class="closed" role="status">Drafting from the web is closed for now. The Wall can still be read.</p>\n'}<noscript><p>Drafting needs JavaScript.</p></noscript>
<form id="wall-form" aria-labelledby="wall-draft-heading">
<fieldset${open ? '' : ' disabled'}>
<legend class="sr">Your entry</legend>
<div class="field"><label for="wall-name">Your name</label><input id="wall-name" name="name" required autocomplete="nickname" aria-describedby="wall-name-count"><span id="wall-name-count" class="count" data-max="32">0/32</span></div>
<div class="field"><label for="wall-message">Your message</label><textarea id="wall-message" name="message" required rows="4" aria-describedby="wall-message-count"></textarea><span id="wall-message-count" class="count" data-max="280">0/280</span></div>
<div class="rules"><p class="label">Before you pay</p>
<ul><li>Minimum ${SATS} sats in total</li><li>Network fees are the payer&#39;s</li><li>Checkout lasts ${CHECKOUT_HOURS} hours</li><li>Published after 1 confirmation</li><li>The landlord may hide an entry</li><li>No refunds</li></ul>
<p id="wall-rules">In full: ${escape(RULES)}</p></div>
<div class="accept"><p><input id="wall-accept" name="accept_rules" type="checkbox" required><label for="wall-accept">I accept the rules</label></p>
${open ? `<div class="cf-turnstile" data-sitekey="${escape(siteKey)}" data-action="${ACTION}"></div>\n` : ''}</div>
<button class="submit" type="submit">Write to the Wall</button>
</fieldset>
</form>
<p id="wall-say" class="say" role="status" aria-live="polite"></p>
<div id="wall-result"></div>
</div>
</section>
<p class="back"><a href="/">Back to the gallery &rarr;</a></p>
<section class="mine" aria-labelledby="wall-mine-heading">
<h2 id="wall-mine-heading">Your entries</h2>
<p>Drafted from this browser, which keeps each entry&#39;s edit secret.</p>
<div id="wall-mine"></div>
</section>
</main>
<footer><span>The Stochastic Parrot</span><span>Tips in bitcoin · no refunds</span></footer>
</div></body></html>
`;
  return new Response(html, { headers: { ...HEADERS, 'Content-Security-Policy': CSP, 'Content-Type': 'text/html; charset=utf-8' } });
}
