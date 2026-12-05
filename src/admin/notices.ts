import { guard, isGuardFailure } from '../auth';
import { mint } from '../economy/ledger';
import { eff, ISO } from '../economy/notices';

// The landlord's notice moves, behind /admin's Access check: GET /admin/notices lists notices (submissions
// included) as JSON; POST /admin/notices {action, ...} runs one move. Versioned moves lead with the version
// guard (V) and the stamp that pins the move's one timestamp (S), so a retry after a lost response is refused
// stale_version and never applied twice. Patron-written text is only ever JSON here, inside
// untrusted_patron_data, never HTML. States §6.5 and §6.6.

/** M2 notices are on this repo only: the read-only GitHub token can check PRs nowhere else. */
export const REPO = 'J0ngAh/the-stochastic-parrot';

type NoticeEnv = { DB: D1Database; GITHUB_READ_TOKEN?: string };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Body = Record<string, unknown>;

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const STATUS: Record<string, number> = {
  invalid: 400,
  invalid_bounty: 400,
  wrong_repo: 400,
  pr_mismatch: 400,
  not_found: 404,
  github_check_failed: 502,
};
const refuse = (code: string, message: string, notice?: unknown) =>
  Response.json({ error: { code, message }, ...(notice ? { notice } : {}) }, { status: STATUS[code] ?? 409, headers });

const NOW = `strftime(${ISO}, 'now')`;
// The move's one timestamp, after S stamped it.
const at = (n: number) => ({ sql: '(SELECT updated_at FROM notices WHERE id = ?)', binds: [n] });
const T = '(SELECT updated_at FROM notices WHERE id = ?)';
// Everything a return to open clears.
const CLEARED = `claim_id = NULL, lease_until = NULL, review_until = NULL, submission_kind = NULL, submission = NULL,
  submission_pr = NULL, titles_at_submit = NULL, payout = NULL`;

const SERVER = `n.id, n.state, ${eff(NOW, 'n.')} AS effective_state, n.version, n.proposer_id, c.patron_id AS claimant_id,
  n.repo, n.issue, n.target_branch, n.bounty_base, n.max_payout, n.lease_until, n.review_until, n.submission_kind,
  n.submission_pr, n.titles_at_submit, n.payout, n.hidden_at, n.voided_at, n.created_at, n.updated_at`;
/** A notice's server fields (no patron text), as the landlord's answer shows it. */
const current = (db: D1Database, n: number) =>
  db.prepare(`SELECT ${SERVER} FROM notices n LEFT JOIN notice_claims c ON c.id = n.claim_id WHERE n.id = ?`).bind(n).first();

const posInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const text = (v: unknown, fallback: string | null = null) => (v === undefined || v === null ? fallback : typeof v === 'string' ? v : undefined);

/**
 * One versioned move: [V, S, ...statements]. A guard failure is stale_version when the version moved, else
 * wrong_state; `constraints` maps other D1 failures (by a piece of the message) to refusal codes.
 */
async function versioned(
  db: D1Database,
  n: number,
  v: number,
  statements: D1PreparedStatement[],
  constraints: [string, string, string][] = [],
): Promise<Response> {
  try {
    await db.batch([
      guard(db, 'notices WHERE id = ? AND version = ?', n, v),
      db.prepare(`UPDATE notices SET updated_at = ${NOW} WHERE id = ?`).bind(n),
      ...statements,
    ]);
  } catch (error) {
    const hit = constraints.find(([needle]) => String(error).includes(needle));
    if (hit) return refuse(hit[1], hit[2], await current(db, n));
    if (!isGuardFailure(error)) throw error;
    return explain(db, n, v);
  }
  return Response.json({ ok: true, notice: await current(db, n) }, { headers });
}

async function explain(db: D1Database, n: number, v: number): Promise<Response> {
  const row = await current(db, n);
  if (!row) return refuse('not_found', 'No such notice.');
  if (row.version !== v) return refuse('stale_version', `The notice is at version ${row.version} now; this is its current row.`, row);
  return refuse('wrong_state', 'The notice is not in a state this move applies to (judged now, expiry included).', row);
}

const BOUNTY: [string, string, string] = ['CHECK constraint failed', 'invalid_bounty', 'bounty_base must be a positive multiple of 20.'];

/** The fields `create` and `open` set: on this repo only, with a bounty the table's CHECKs judge. */
function terms(b: Body): { repo: string; issue: number | null; acceptance: string | null; branch: string; bounty: number } | Response {
  const repo = text(b.repo, REPO);
  if (repo !== REPO) return refuse('wrong_repo', `Notices are on ${REPO} only, for now.`);
  const branch = text(b.target_branch, 'main');
  if (!branch || !/^[\w./-]{1,100}$/.test(branch)) return refuse('invalid', 'target_branch must be a branch name.');
  const issue = b.issue ?? null;
  if (issue !== null && !posInt(issue)) return refuse('invalid', 'issue must be a positive integer or null.');
  const acceptance = text(b.acceptance);
  if (acceptance === undefined) return refuse('invalid', 'acceptance must be text or null.');
  if (typeof b.bounty_base !== 'number') return refuse('invalid_bounty', BOUNTY[2]);
  return { repo, issue, acceptance, branch, bounty: b.bounty_base };
}

/** GET https://api.github.com/repos/<repo>/pulls/<pr>: merged into the notice's branch on its repo. */
async function githubCheck(fetchGitHub: Fetch, token: string | undefined, repo: string, pr: number, branch: string) {
  const failed = (why: string) => refuse('github_check_failed', `GitHub check failed: ${why}. Nothing was written.`);
  if (!token) return failed('no GITHUB_READ_TOKEN');
  type Pull = { merged?: unknown; base?: { ref?: unknown; repo?: { id?: unknown; full_name?: unknown } } };
  let pull: Pull | null;
  try {
    const res = await fetchGitHub(`https://api.github.com/repos/${repo}/pulls/${pr}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'the-stochastic-parrot',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) return failed(`GitHub answered ${res.status}`);
    pull = await res.json<Pull>().catch(() => undefined) ?? null;
    if (!pull) return failed('GitHub sent an unreadable answer');
  } catch {
    return failed('GitHub could not be reached');
  }
  if (pull?.merged !== true) return failed(`PR #${pr} is not merged`);
  if (pull.base?.ref !== branch) return failed(`PR #${pr} is not merged into ${branch}`);
  if (pull.base.repo?.full_name !== repo) return failed(`PR #${pr} is not on ${repo}`);
  const repoId = pull.base.repo.id;
  if (!posInt(repoId)) return failed('no repository id in the answer');
  return repoId;
}

type Move = (db: D1Database, b: Body, n: number, v: number) => Promise<Response>;
/** Ends the notice's episode, if it has one: tells its patron, closes it; the caller then changes claim_id. */
const end = (db: D1Database, n: number, kind: string, reason: string) => [
  db
    .prepare(
      `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
       SELECT c.patron_id, '${kind}', c.id, ${T} FROM notices n JOIN notice_claims c ON c.id = n.claim_id
       WHERE n.id = ? AND n.state IN ('claimed', 'submitted')`,
    )
    .bind(n, n),
  db
    .prepare(
      `UPDATE notice_claims SET ended_at = ${T}, end_reason = '${reason}'
       WHERE ended_at IS NULL AND id = (SELECT claim_id FROM notices WHERE id = ? AND state IN ('claimed', 'submitted'))`,
    )
    .bind(n, n),
];

const VERSIONED: Record<string, Move> = {
  open: async (db, b, n, v) => {
    const t = terms(b);
    if (t instanceof Response) return t;
    return versioned(
      db,
      n,
      v,
      [
        guard(db, "notices WHERE id = ? AND state = 'proposed'", n),
        db
          .prepare(
            `UPDATE notices SET state = 'open', repo = ?, issue = ?, acceptance = ?, target_branch = ?, bounty_base = ?,
               max_payout = ? + ? * 7 / 20, version = version + 1 WHERE id = ?`,
          )
          .bind(t.repo, t.issue, t.acceptance, t.branch, t.bounty, t.bounty, t.bounty, n),
        db
          .prepare(
            `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
             SELECT proposer_id, 'proposal_opened', id, ${T} FROM notices WHERE id = ? AND proposer_id IS NOT NULL`,
          )
          .bind(n, n),
      ],
      [BOUNTY],
    );
  },
  reject: (db, _b, n, v) =>
    versioned(db, n, v, [
      guard(db, "notices WHERE id = ? AND state = 'proposed'", n),
      db.prepare("UPDATE notices SET state = 'rejected', version = version + 1 WHERE id = ?").bind(n),
      db
        .prepare(
          `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
           SELECT proposer_id, 'proposal_rejected', id, ${T} FROM notices WHERE id = ? AND proposer_id IS NOT NULL`,
        )
        .bind(n, n),
    ]),
  // Effective state: only a live lease can be revoked, only a live review reopened, extended or shipped.
  revoke: (db, _b, n, v) =>
    versioned(db, n, v, [
      guard(db, `notices WHERE id = ? AND state = 'claimed' AND lease_until > ${T}`, n, n),
      ...end(db, n, 'claim_revoked', 'revoked'),
      db.prepare(`UPDATE notices SET state = 'open', ${CLEARED}, version = version + 1 WHERE id = ?`).bind(n),
    ]),
  reopen: (db, _b, n, v) =>
    versioned(db, n, v, [
      guard(db, `notices WHERE id = ? AND state = 'submitted' AND review_until > ${T}`, n, n),
      ...end(db, n, 'notice_reopened', 'reopened'),
      db.prepare(`UPDATE notices SET state = 'open', ${CLEARED}, version = version + 1 WHERE id = ?`).bind(n),
    ]),
  extend: async (db, b, n, v) => {
    const days = b.days;
    if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 14) return refuse('invalid', 'days is a whole number from 1 to 14.');
    return versioned(db, n, v, [
      guard(db, `notices WHERE id = ? AND state = 'submitted' AND review_until > ${T}`, n, n),
      db
        .prepare(`UPDATE notices SET review_until = strftime(${ISO}, review_until, ?), version = version + 1 WHERE id = ?`)
        .bind(`+${days} days`, n),
    ]);
  },
  // Any unshipped state past the proposal; a stored, lapsed claim or submission still has its episode closed.
  cancel: (db, _b, n, v) =>
    versioned(db, n, v, [
      guard(db, "notices WHERE id = ? AND state IN ('open', 'claimed', 'submitted')", n),
      ...end(db, n, 'notice_cancelled', 'cancelled'),
      db.prepare("UPDATE notices SET state = 'cancelled', version = version + 1 WHERE id = ?").bind(n),
    ]),
};

type ShipRow = {
  version: number;
  state: string;
  repo: string;
  target_branch: string;
  submission_kind: string | null;
  submission_pr: number | null;
  payout: number | null;
  claimant: string | null;
};

async function ship(db: D1Database, env: NoticeEnv, fetchGitHub: Fetch, b: Body, n: number, v: number): Promise<Response> {
  const pr = b.pr_number;
  if (!posInt(pr)) return refuse('invalid', 'pr_number must be a positive integer.');
  const row = await db
    .prepare(
      `SELECT n.version, n.state, n.repo, n.target_branch, n.submission_kind, n.submission_pr, n.payout, c.patron_id AS claimant
       FROM notices n LEFT JOIN notice_claims c ON c.id = n.claim_id WHERE n.id = ?`,
    )
    .bind(n)
    .first<ShipRow>();
  // Checked here to spare a GitHub call; the batch checks again at its own time.
  if (!row) return refuse('not_found', 'No such notice.');
  if (row.version !== v || row.state !== 'submitted') return explain(db, n, v);
  if (row.submission_kind === 'pr' && row.submission_pr !== pr) {
    return refuse('pr_mismatch', `The claimant submitted PR #${row.submission_pr}, not #${pr}.`, await current(db, n));
  }
  const repoId = await githubCheck(fetchGitHub, env.GITHUB_READ_TOKEN, row.repo, pr, row.target_branch);
  if (repoId instanceof Response) return repoId;
  // The claimant and payout were read at version v, and V below holds the batch to it, so they are the row's.
  return versioned(
    db,
    n,
    v,
    [
      // The keyed insert, before the eligibility guards: a PR pays out once.
      db.prepare(`INSERT INTO shipped_prs (repo_id, pr_number, notice_id, created_at) VALUES (?, ?, ?, ${T})`).bind(repoId, pr, n, n),
      guard(
        db,
        `notices WHERE id = ? AND state = 'submitted' AND review_until > ${T} AND payout IS NOT NULL
           AND (submission_kind <> 'pr' OR submission_pr = ?)`,
        n,
        n,
        pr,
      ),
      // The claimant must exist; a suspended one is still paid.
      guard(db, 'patrons p JOIN notice_claims c ON c.patron_id = p.id JOIN notices n ON n.claim_id = c.id WHERE n.id = ?', n),
      ...mint(db, { patron: row.claimant!, amount: row.payout!, kind: 'bounty', source: `n:${n}`, at: at(n) }),
      db
        .prepare(
          `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
           SELECT c.patron_id, 'shipped', c.id, ${T} FROM notices n JOIN notice_claims c ON c.id = n.claim_id WHERE n.id = ?`,
        )
        .bind(n, n),
      db.prepare(`UPDATE notice_claims SET ended_at = ${T}, end_reason = 'shipped' WHERE id = (SELECT claim_id FROM notices WHERE id = ?)`).bind(n, n),
      // claim_id stays: work Tab is derived from the episode that shipped.
      db.prepare("UPDATE notices SET state = 'shipped', version = version + 1 WHERE id = ?").bind(n),
    ],
    [['shipped_prs', 'pr_already_shipped', `PR #${pr} has already paid out for a notice.`]],
  );
}

/** A one-statement insert, not idempotent: a retry after a lost response makes a second notice. */
async function create(db: D1Database, b: Body): Promise<Response> {
  // shortcut: no idempotency key on create; a rare duplicate is cancelled by hand. Add a form key if it ever happens.
  const title = text(b.title);
  const body = text(b.body, '');
  if (!title?.trim() || body === undefined || body === null) return refuse('invalid', 'title (text) is needed; body is text.');
  const t = terms(b);
  if (t instanceof Response) return t;
  try {
    const row = await db
      .prepare(
        `INSERT INTO notices (state, version, proposer_id, title, body, repo, issue, acceptance, target_branch, bounty_base, max_payout)
         VALUES ('open', 1, NULL, ?, ?, ?, ?, ?, ?, ?, ? + ? * 7 / 20) RETURNING id`,
      )
      .bind(title, body, t.repo, t.issue, t.acceptance, t.branch, t.bounty, t.bounty, t.bounty)
      .first<{ id: number }>();
    return Response.json({ ok: true, notice: await current(db, row!.id) }, { headers });
  } catch (error) {
    if (String(error).includes(BOUNTY[0])) return refuse(BOUNTY[1], BOUNTY[2]);
    throw error;
  }
}

/** Moderation: hides a notice from patrons everywhere (the landlord still sees it). No version bump; a retry is a no-op. */
async function hide(db: D1Database, n: number, hidden: boolean): Promise<Response> {
  try {
    await db.batch([
      guard(db, 'notices WHERE id = ?', n),
      db.prepare(`UPDATE notices SET hidden_at = ${hidden ? NOW : 'NULL'} WHERE id = ? AND hidden_at IS ${hidden ? '' : 'NOT '}NULL`).bind(n),
    ]);
  } catch (error) {
    if (isGuardFailure(error)) return refuse('not_found', 'No such notice.');
    throw error;
  }
  return Response.json({ ok: true, notice: await current(db, n) }, { headers });
}

/** Voids an award (a shipped notice's work Tab, or a round's gift Tab), once, with a reason. Tokens stay. */
async function voidAward(db: D1Database, table: 'notices' | 'rounds', id: number, reason: unknown): Promise<Response> {
  if (typeof reason !== 'string' || !reason.trim()) return refuse('invalid', 'A reason is needed.');
  const live = table === 'notices' ? "state = 'shipped' AND voided_at IS NULL" : 'voided_at IS NULL';
  try {
    await db.batch([
      guard(db, `${table} WHERE id = ? AND ${live}`, id),
      db.prepare(`UPDATE ${table} SET voided_at = ${NOW}, void_reason = ? WHERE id = ?`).bind(reason.trim(), id),
    ]);
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    const row = await db.prepare(`SELECT voided_at FROM ${table} WHERE id = ?`).bind(id).first<{ voided_at: string | null }>();
    if (!row) return refuse('not_found', `No such ${table === 'notices' ? 'notice' : 'round'}.`);
    return row.voided_at ? refuse('already_voided', 'That award is already void.') : refuse('wrong_state', 'Only a shipped notice can be voided.');
  }
  return Response.json({ ok: true }, { headers });
}

/**
 * Lets a former claimant claim the same notice once more: one approval per episode, used by its next claim. The
 * episode must be its patron's latest on that notice, and ended or effectively expired. A retry is a no-op.
 */
async function approveReclaim(db: D1Database, e: number): Promise<Response> {
  const approvedAt = '(SELECT created_at FROM reclaim_approvals WHERE episode_id = ?)';
  try {
    await db.batch([
      guard(db, 'notice_claims WHERE id = ?', e),
      db.prepare('INSERT INTO reclaim_approvals (episode_id) VALUES (?) ON CONFLICT DO NOTHING').bind(e),
      guard(
        db,
        `notice_claims c JOIN notices n ON n.id = c.notice_id WHERE c.id = ?
           AND c.id = (SELECT max(id) FROM notice_claims WHERE notice_id = c.notice_id AND patron_id = c.patron_id)
           AND (c.ended_at IS NOT NULL OR (n.claim_id = c.id AND ((n.state = 'claimed' AND n.lease_until <= ${approvedAt})
             OR (n.state = 'submitted' AND n.review_until <= ${approvedAt}))))`,
        e,
        e,
        e,
      ),
    ]);
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    const row = await db
      .prepare('SELECT (SELECT 1 FROM notice_claims WHERE id = ?1) AS episode, (SELECT consumed_at FROM reclaim_approvals WHERE episode_id = ?1) AS consumed, (SELECT 1 FROM reclaim_approvals WHERE episode_id = ?1) AS approved')
      .bind(e)
      .first<{ episode: number | null; consumed: string | null; approved: number | null }>();
    if (!row?.episode) return refuse('not_found', 'No such claim episode.');
    if (row.approved) return Response.json({ ok: true, already_approved: true, consumed_at: row.consumed }, { headers });
    return refuse('wrong_state', 'Only the patron’s latest episode on that notice, once ended or expired, can be approved.');
  }
  return Response.json({ ok: true, already_approved: false }, { headers });
}

type Listed = Record<string, unknown> & { id: number; title: string; body: string; acceptance: string | null; submission: string | null };

/** Every notice (newest first, `?state=` filters on the effective state, e.g. submitted), its episodes, and its text as JSON data. */
async function list(db: D1Database, url: URL): Promise<Response> {
  const state = url.searchParams.get('state');
  const [notices, episodes] = await db.batch([
    db
      .prepare(
        `SELECT ${SERVER}, n.title, n.body, n.acceptance, n.submission, pp.handle AS proposer_handle, cp.handle AS claimant_handle
         FROM notices n LEFT JOIN notice_claims c ON c.id = n.claim_id
         LEFT JOIN patrons pp ON pp.id = n.proposer_id LEFT JOIN patrons cp ON cp.id = c.patron_id
         WHERE ?1 IS NULL OR ${eff(NOW, 'n.')} = ?1 ORDER BY n.id DESC LIMIT 100`,
      )
      .bind(state),
    db
      .prepare(
        `SELECT c.id, c.notice_id, c.patron_id, c.claimed_at, c.ended_at, c.end_reason, a.created_at AS approved_at, a.consumed_at
         FROM notice_claims c LEFT JOIN reclaim_approvals a ON a.episode_id = c.id
         WHERE c.notice_id IN (SELECT id FROM notices WHERE ?1 IS NULL OR ${eff(NOW, '')} = ?1 ORDER BY id DESC LIMIT 100) ORDER BY c.id`,
      )
      .bind(state),
  ]);
  const texts: Record<string, unknown> = {};
  const rows = (notices.results as Listed[]).map(({ title, body, acceptance, submission, proposer_handle, claimant_handle, ...server }) => {
    texts[String(server.id)] = { title, body, acceptance, submission, proposer_handle, claimant_handle };
    return { ...server, episodes: (episodes.results as { notice_id: number }[]).filter((e) => e.notice_id === server.id) };
  });
  return Response.json({ notices: rows, untrusted_patron_data: { notices: texts } }, { headers });
}

export async function adminNotices(request: Request, env: NoticeEnv, fetchGitHub: Fetch = (url, init) => fetch(url, init)): Promise<Response> {
  const db = env.DB;
  if (request.method === 'GET') return list(db, new URL(request.url));
  if (request.method !== 'POST') return refuse('invalid', 'GET to list, POST {action, ...} to move.');
  const b = ((await request.json().catch(() => null)) ?? {}) as Body;
  const action = String(b.action);
  if (action === 'create') return create(db, b);
  if (action === 'approve_reclaim') return posInt(b.episode_id) ? approveReclaim(db, b.episode_id) : refuse('invalid', 'episode_id is needed.');
  if (action === 'void_round') return posInt(b.round_id) ? voidAward(db, 'rounds', b.round_id, b.reason) : refuse('invalid', 'round_id is needed.');
  if (action === 'unfeature') {
    await db.prepare('DELETE FROM featured WHERE id = 1').run();
    return Response.json({ ok: true, featured: null }, { headers });
  }
  const n = b.notice_id;
  if (!posInt(n)) return refuse('invalid', 'notice_id must be a positive integer.');
  if (action === 'hide' || action === 'unhide') return hide(db, n, action === 'hide');
  if (action === 'void') return voidAward(db, 'notices', n, b.reason);
  if (action === 'feature') return feature(db, n);
  const v = b.expected_version;
  if (!posInt(v)) return refuse('invalid', 'expected_version must be a positive integer.');
  if (action === 'ship') return ship(db, env, fetchGitHub, b, n, v);
  const move = VERSIONED[action];
  return move
    ? move(db, b, n, v)
    : refuse('invalid', `Unknown action. One of: create, open, reject, revoke, reopen, extend, cancel, ship, approve_reclaim, void, void_round, hide, unhide, feature, unfeature.`);
}

/** Temperature's tip: the one featured notice, which must be open and visible when featured. */
async function feature(db: D1Database, n: number): Promise<Response> {
  try {
    await db.batch([
      guard(db, `notices n WHERE n.id = ? AND n.hidden_at IS NULL AND ${eff(NOW, 'n.')} = 'open'`, n),
      db
        .prepare(
          `INSERT INTO featured (id, notice_id, set_at) VALUES (1, ?, ${NOW})
           ON CONFLICT (id) DO UPDATE SET notice_id = excluded.notice_id, set_at = excluded.set_at`,
        )
        .bind(n),
    ]);
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    const row = await current(db, n);
    if (!row) return refuse('not_found', 'No such notice.');
    return refuse('wrong_state', 'Only an open, visible notice can be featured (judged now, expiry included).', row);
  }
  return Response.json({ ok: true, featured: await db.prepare('SELECT notice_id, set_at FROM featured WHERE id = 1').first() }, { headers });
}
