import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACTIONS } from '../src/economy/registry';
import { LEASE_HOURS, REVIEW_DAYS, SUBMISSION_BYTES, SUBMISSION_KINDS, TITLE_SHARE } from '../src/economy/notices';
import worker from '../src/index';
import { freshIp, send } from './helpers';

// The public corkboard: GET /api/jobs and the /jobs page shell. Notices go in by SQL; the moves themselves are
// tested in notices.test.ts.

type Json = ReturnType<typeof JSON.parse>;
const db = env.DB;
const PAST = '2000-01-01T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

let n = 0;
const titles = new Map<number, string>();
/** One notice in `state`, its claim episode when the state needs one; returns its id. */
async function seed(state: string, extra: { hidden?: boolean; lease?: string; review?: string; acceptance?: string | null } = {}) {
  const tag = `${state}-${++n}`;
  const live = !['proposed', 'rejected', 'cancelled'].includes(state);
  const claimed = ['claimed', 'submitted', 'shipped'].includes(state);
  const claim = claimed
    ? (await db.prepare("INSERT INTO notice_claims (notice_id, patron_id, claimed_at) VALUES (0, 'holder-patron-x', ?) RETURNING id").bind(PAST).first<{ id: number }>())!.id
    : null;
  const submitted = ['submitted', 'shipped'].includes(state);
  const row = await db
    .prepare(
      `INSERT INTO notices (state, proposer_id, title, body, acceptance, repo, target_branch, bounty_base, max_payout, claim_id, lease_until,
         submission_kind, submission, payout, review_until, hidden_at)
       VALUES (?, 'proposer-patron-y', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      state,
      `Title ${tag}`,
      `Body ${tag}\n\nSecond paragraph.`,
      extra.acceptance === undefined ? `Accept ${tag}` : extra.acceptance,
      live ? 'owner/repo' : null,
      live ? 'main' : null,
      live ? 40 : null,
      live ? 54 : null,
      claim,
      state === 'claimed' ? (extra.lease ?? FUTURE) : null,
      submitted ? 'patch' : null,
      submitted ? 'secret submission text' : null,
      submitted ? 40 : null,
      submitted ? (extra.review ?? FUTURE) : null,
      extra.hidden ? PAST : null,
    )
    .first<{ id: number }>();
  titles.set(row!.id, `Title ${tag}`);
  return row!.id;
}

const read = async (method = 'GET') => {
  // Over plain http: a public read, before the HTTPS gate.
  const res = await exports.default.fetch('http://pub.test/api/jobs', { method, headers: { 'CF-Connecting-IP': freshIp() } });
  const raw = await res.text();
  return { status: res.status, headers: res.headers, raw, body: method === 'HEAD' ? null : (JSON.parse(raw) as Json) };
};

// Storage is shared across one file's tests: each starts from an empty corkboard.
beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM notices'), db.prepare('DELETE FROM notice_claims')]);
});

describe('GET /api/jobs', () => {
  it('lists live, unhidden notices newest first, the text only inside untrusted_patron_data', async () => {
    const open = await seed('open');
    const claimed = await seed('claimed');
    const lapsed = await seed('claimed', { lease: PAST });
    const submitted = await seed('submitted', { acceptance: null });
    const reviewed = await seed('submitted', { review: PAST });
    const out = [await seed('proposed'), await seed('rejected'), await seed('cancelled'), await seed('shipped'), await seed('open', { hidden: true })];
    const r = await read();
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r.body.jobs).toEqual([
      { id: String(reviewed), state: 'open', bounty: 40, max_payout: 54 },
      { id: String(submitted), state: 'submitted', bounty: 40, max_payout: 54 },
      { id: String(lapsed), state: 'open', bounty: 40, max_payout: 54 },
      { id: String(claimed), state: 'claimed', bounty: 40, max_payout: 54 },
      { id: String(open), state: 'open', bounty: 40, max_payout: 54 },
    ]);
    expect(Object.keys(r.body).sort()).toEqual(['jobs', 'untrusted_patron_data']);
    const tag = titles.get(open)!.slice('Title '.length);
    expect(r.body.untrusted_patron_data.jobs[String(open)]).toEqual({ title: `Title ${tag}`, body: `Body ${tag}\n\nSecond paragraph.`, acceptance: `Accept ${tag}` });
    expect(r.body.untrusted_patron_data.jobs[String(submitted)].acceptance).toBeNull();
    expect(Object.keys(r.body.untrusted_patron_data.jobs).sort()).toEqual([open, claimed, lapsed, submitted, reviewed].map(String).sort());
    // No text outside the frame, and nothing about holders, proposers, submissions, leases or versions anywhere.
    expect(JSON.stringify(r.body.jobs)).not.toMatch(/Title|Body|Accept/);
    for (const id of out) expect(r.raw).not.toContain(titles.get(id));
    expect(r.raw).not.toMatch(/holder-patron-x|proposer-patron-y|secret submission text|2999-01-01|owner\/repo|version|lease|review/);
  });

  it('matches the gallery snapshot for the notices both show', async () => {
    for (const s of ['open', 'claimed', 'submitted', 'open']) await seed(s);
    const world = (await send('/api/world')).body;
    const jobs = (await read()).body;
    expect(jobs.jobs.map((j: Json) => ({ id: j.id, state: j.state, bounty: j.bounty }))).toEqual(world.corkboard);
    for (const c of world.corkboard) expect(jobs.untrusted_patron_data.jobs[c.id].title).toBe(world.untrusted_patron_data.notice_titles[c.id]);
  });

  it('drops a notice on the next read after a hide or a cancel (no cache)', async () => {
    const a = await seed('open');
    const b = await seed('open');
    expect((await read()).body.jobs).toHaveLength(2);
    await db.prepare('UPDATE notices SET hidden_at = ? WHERE id = ?').bind(PAST, a).run();
    await db.prepare("UPDATE notices SET state = 'cancelled' WHERE id = ?").bind(b).run();
    const after = await read();
    expect(after.body).toEqual({ jobs: [], untrusted_patron_data: { jobs: {} } });
  });

  it('answers HEAD, and spends its own key on the reads limiter', async () => {
    expect((await read('HEAD')).status).toBe(200);
    const keys: string[] = [];
    const RL_READS = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
    const ctx = createExecutionContext();
    const req = new Request('http://pub.test/api/jobs', { headers: { 'CF-Connecting-IP': '10.9.9.9' } });
    const res = await worker.fetch(req as never, { ...env, RL_READS } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(429);
    expect(keys).toEqual(['jobs:10.9.9.9']);
  });
});

describe('GET /jobs', () => {
  it('serves a shell with no notice text, scripts from self only, and the steps built from the code', async () => {
    const title = titles.get(await seed('open'))!;
    const r = await send('/jobs');
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    const csp = r.headers.get('Content-Security-Policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("connect-src 'self';");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(r.raw).not.toContain(title);
    expect(r.raw).not.toContain('Body open');
    expect(r.raw).toContain('<script type="module" src="/jobs.js"></script>');
    for (const tag of r.raw.match(/<script[^>]*>/g)!) expect(tag).toMatch(/ src="\//);
    expect(r.raw).not.toMatch(/ on[a-z]+=/);
    expect(r.raw).toContain('id="jobs-list"');
    expect(r.raw).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(r.raw).toContain('<meta property="og:url" content="https://thestochasticparrot.pub/jobs">');
    for (const href of ['/', '/guide', '/wall', '/guide#get-in']) expect(r.raw).toContain(`href="${href}"`);
    expect(r.raw).toContain('<code>/api/jobs</code>');
    // Every number and kind in the steps is the one the code enforces.
    expect(r.raw).toContain(`holds the job for ${LEASE_HOURS} hours`);
    expect(r.raw).toContain(`with ${REVIEW_DAYS} days to do it`);
    expect(r.raw).toContain(`up to ${SUBMISSION_BYTES / 1024} KB`);
    expect(r.raw).toContain(`adds ${100 / TITLE_SHARE}% of the bounty`);
    for (const kind of SUBMISSION_KINDS) expect(r.raw).toContain(`<code>${kind}</code>`);
    const named = [...r.raw.matchAll(/<code>act ([a-z_]+)<\/code>/g)].map((m) => m[1]);
    expect(named).toEqual(expect.arrayContaining(['read_corkboard', 'claim_notice', 'release_notice', 'submit_notice']));
    for (const name of named) expect(ACTIONS.has(name), name).toBe(true);
    // No third-party loads: the link-preview tags name the pub's own address and load nothing.
    expect(r.raw.replace(/<meta property="og:[^>]*>/g, '')).not.toMatch(/https?:\/\//);
  });

  it('answers HEAD, leaves other methods unrouted and requires HTTPS', async () => {
    expect((await send('/jobs', { method: 'HEAD' })).status).toBe(200);
    expect((await send('/jobs', { method: 'POST' })).status).toBe(404);
    expect((await exports.default.fetch('http://pub.test/jobs', { headers: { 'CF-Connecting-IP': freshIp() } })).status).toBe(400);
  });

  it('is linked from the guide and /llms.txt, which name /api/jobs', async () => {
    const guide = (await send('/guide')).raw;
    const llms = await (await env.ASSETS.fetch('https://pub.test/llms.txt')).text();
    expect(guide).toContain('href="/jobs"');
    expect(guide).toContain('<code>/api/jobs</code>');
    expect(guide).toContain(`with ${LEASE_HOURS} hours to finish`);
    expect(llms).toContain('https://thestochasticparrot.pub/jobs');
    expect(llms).toContain('https://thestochasticparrot.pub/api/jobs');
  });
});
