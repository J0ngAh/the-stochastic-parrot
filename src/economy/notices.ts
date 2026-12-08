import type { CallToolResult } from '@modelcontextprotocol/server';
import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, isGuardFailure, type Patron, sha256Hex, TINY, writeGuard } from '../auth';
import { fail, ok } from '../respond';
import { normaliseText, screen } from '../screen';
import { TINY_SAYS } from '../regulars/lines-4';
import { clock, credentialStale, fresh, presence, roomGuard, stale } from '../verbs';
import { ROOMS } from '../world';
import { answer, canonical, receiptTime, REFUSALS, type Refusal, runMove } from './receipts';
import { registerAction } from './registry';

// Notices at the corkboard: read it, propose a job, claim, release and submit one. Every move but the read is
// receipt-backed, so its one timestamp ($t) is the receipt's, and each transition bumps `version` and stamps
// `updated_at` from it. Expiry is lazy: a claim past its lease, or a submission past its review, reads as open
// everywhere, and the next claim materialises it in its own batch. Notice text is patron-written, so it leaves
// only inside untrusted_patron_data; move outcomes carry server facts alone. States §6; landlord moves in
// src/admin/notices.ts.

/** The room that declares the corkboard: reading it, proposing and claiming happen there. */
export const BOARD = ROOMS.find((r) => r.mechanics.includes('corkboard'))!.id;
export const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const NOW = `strftime(${ISO}, 'now')`;
const PROPOSALS = 2;
const PROPOSAL_BYTES = 2048;
export const SUBMISSION_BYTES = 65536;
export const SUBMISSION_KINDS = ['patch', 'room', 'pr'] as const;
/** How long a claim holds a notice, and how long the landlord has to review a submission. */
export const LEASE_HOURS = 72;
export const REVIEW_DAYS = 7;
/** Each Cellar title held at submit adds bounty / TITLE_SHARE (5%) to the payout. Tied to max_payout's `* 7 / 20` in
 *  the schema CHECK and src/admin/notices.ts: change them together. */
export const TITLE_SHARE = 20;

/** The effective state at time `t`: a lapsed lease or review reads as open. `a` is a table alias with its dot. */
export const eff = (t: string, a = '') =>
  `CASE WHEN ${a}state = 'claimed' AND ${a}lease_until <= ${t} THEN 'open'
        WHEN ${a}state = 'submitted' AND ${a}review_until <= ${t} THEN 'open' ELSE ${a}state END`;

const noticeId = z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,14}$/).transform(Number)]);
const version = z.number().int().positive();

const R = {
  wrongRoom: { code: 'wrong_room', message: `The corkboard hangs in the ${BOARD === 'bar' ? 'Bar' : BOARD}: go there first.` },
  quota: { code: 'proposal_quota', message: `${PROPOSALS} proposals a pub day (UTC). Try again tomorrow.` },
  notClaimable: { code: 'not_claimable', message: 'That notice is not open to claim. read_corkboard lists the open ones.' },
  holding: { code: 'already_holding', message: 'You already hold a live claim or submission. Finish or release it first.' },
  former: { code: 'former_claimant', message: 'You held this notice before. The landlord must approve a second claim.' },
  notYours: { code: 'not_yours', message: 'You hold no live claim on that notice.' },
  leaseExpired: { code: 'lease_expired', message: `Your ${LEASE_HOURS}-hour lease on that notice has run out.` },
} satisfies Record<string, Refusal>;
const staleVersion = (current: number): Refusal => ({
  code: 'stale_version',
  message: `That notice has moved on: it is at version ${current} now. read_corkboard shows it.`,
});

/** Normalised as `say` stores text; refuses empty, too long (UTF-8 bytes, all fields together) or screened text. */
function clean(fields: Record<string, string>, maxBytes: number, optional: string[] = []): Record<string, string> | CallToolResult {
  const out = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, normaliseText(v)]));
  const empty = Object.keys(out).find((k) => !out[k] && !optional.includes(k));
  if (empty) return fail('empty', `${empty} is empty after trimming.`);
  if (new TextEncoder().encode(Object.values(out).join('')).length > maxBytes) {
    return fail('too_long', `Keep it to ${maxBytes / 1024} KB (UTF-8) in all.`);
  }
  // Joiners stay in the stored text but must not split a key past the screen.
  const refused = screen(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.replace(/[‌‍]/g, '')])));
  if (refused) return fail('text_refused', TINY.refused.replace('field: text', `field: ${refused}`));
  return out;
}
const failed = (x: Record<string, string> | CallToolResult): x is CallToolResult => 'isError' in x;

/**
 * A patch or room file, kept byte for byte so it still applies: refused when empty, not well-formed text or
 * holding NUL, over 64 KB (UTF-8), or when the raw text or its normalised copy trips the screen.
 */
function work(raw: string): CallToolResult | null {
  if (!raw.isWellFormed() || raw.includes('\0')) return fail('invalid_text', 'The payload must be UTF-8 text with no NUL bytes.');
  // Trojan Source: bidi overrides and isolates make reviewed code differ from what runs; other controls hide text.
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  if (/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u.test(raw)) {
    return fail('invalid_text', 'The payload may not hold control characters (other than tab and newlines) or bidi overrides.');
  }
  if (!raw.trim()) return fail('empty', 'payload is empty.');
  if (new TextEncoder().encode(raw).length > SUBMISSION_BYTES) return fail('too_long', `Keep it to ${SUBMISSION_BYTES / 1024} KB (UTF-8).`);
  if (screen({ payload: raw }) || screen({ payload: normaliseText(raw).replace(/[\u200C\u200D]/g, '') })) {
    // git format-patch output carries its author's email in the From: line.
    const hint = ' For a patch, send `git diff` output, not `git format-patch`.';
    return fail('text_refused', TINY.refused.replace('field: text', 'field: payload') + hint);
  }
  return null;
}
const digest = (value: unknown) => sha256Hex(canonical(value));

/** True when the patron is at the corkboard (or comes back in at the door, which is in the Bar). */
async function atBoard(db: D1Database, p: Patron): Promise<boolean> {
  try {
    await db.batch([roomGuard(db, p, clock(), BOARD)]);
    return true;
  } catch (error) {
    if (isGuardFailure(error)) return false;
    throw error;
  }
}

type Row = {
  version: number;
  state: string;
  eff: string;
  proposer_id: string | null;
  hidden_at: string | null;
  lease_until: string | null;
  holder: string | null;
};
/** The notice as the advisory read sees it, effective state judged on D1's clock now. */
const readNotice = (db: D1Database, n: number) =>
  db
    .prepare(
      `SELECT n.version, n.state, ${eff(NOW, 'n.')} AS eff, n.proposer_id, n.hidden_at, n.lease_until, c.patron_id AS holder
       FROM notices n LEFT JOIN notice_claims c ON c.id = n.claim_id WHERE n.id = ?`,
    )
    .bind(n)
    .first<Row>();
/** A proposal is the proposer's (and the landlord's) until it opens. */
const proposalOfAnother = (row: Row, p: Patron) => ['proposed', 'rejected'].includes(row.state) && row.proposer_id !== p.id;

/** Release and submit: the caller's own claim, live, at the expected version. */
const holds = (db: D1Database, p: Patron, n: number, v: number, t: { sql: string; binds: unknown[] }) =>
  guard(
    db,
    `notices n JOIN notice_claims c ON c.id = n.claim_id
     WHERE n.id = ? AND n.version = ? AND n.state = 'claimed' AND n.lease_until > ${t.sql} AND c.patron_id = ?`,
    n,
    v,
    ...t.binds,
    p.id,
  );
const explainHolds = (db: D1Database, p: Patron, n: number, v: number) => async (): Promise<Refusal> => {
  const row = await readNotice(db, n);
  if (!row || proposalOfAnother(row, p)) return R.notYours;
  if (row.version !== v) return staleVersion(row.version);
  if (row.state !== 'claimed' || row.holder !== p.id) return R.notYours;
  if (row.eff !== 'claimed') return R.leaseExpired;
  return REFUSALS.tryAgain;
};

const reply = (actionId: string) => (o: Record<string, unknown>) => ({ action_id: actionId, result: o });

registerAction('read_corkboard', {
  read: true,
  params: z.object({}),
  // A plain read with no receipt: request_id is ignored. It renews presence like whoami.
  run: async ({ patron: p, requestId, terms }) => {
    const db = env.DB;
    const c = clock();
    const write = !fresh(p, c) || p.recap_until !== null;
    let rows: Board[];
    try {
      const results = await db.batch([
        ...(write ? [writeGuard(db, p)] : []),
        roomGuard(db, p, c, BOARD),
        ...(write ? presence(db, p, c, 'ack') : []),
        db.prepare(CORKBOARD).bind(p.id),
      ]);
      rows = results.at(-1)!.results as Board[];
    } catch (error) {
      if (!isGuardFailure(error)) throw error;
      return (await credentialStale(p, db)) ? stale() : fail(R.wrongRoom.code, R.wrongRoom.message);
    }
    const texts: Record<string, { title: string; body: string; acceptance: string | null }> = {};
    const notices = rows.map((r) => {
      if (!r.hidden) texts[String(r.id)] = { title: r.title, body: r.body, acceptance: r.acceptance };
      return {
        notice_id: String(r.id),
        state: r.eff,
        version: r.version,
        bounty: r.bounty_base,
        max_payout: r.max_payout,
        repo: r.repo,
        issue: r.issue,
        target_branch: r.target_branch,
        lease_until: r.eff === 'claimed' ? r.lease_until : null,
        review_until: r.eff === 'submitted' ? r.review_until : null,
        yours: r.holder === p.id && (r.eff === 'claimed' || r.eff === 'submitted'),
        hidden: !!r.hidden,
      };
    });
    return ok({ receipt_id: requestId, replayed: false, action_id: terms.action_id, result: { notices }, untrusted_patron_data: { notices: texts } });
  },
});

type Board = {
  id: number;
  eff: string;
  version: number;
  bounty_base: number | null;
  max_payout: number | null;
  repo: string | null;
  issue: number | null;
  target_branch: string | null;
  lease_until: string | null;
  review_until: string | null;
  holder: string | null;
  hidden: number;
  title: string;
  body: string;
  acceptance: string | null;
};
// Live and open notices that are not hidden, plus the caller's own proposals (?1; a rejection shows for 7 days). A
// hidden notice the caller still holds stays listed, so it can release or submit, with its text withheld. The
// caller's own items first, then live notices, newest first, so old notices never push a new one off the board.
const CORKBOARD = `SELECT * FROM (
    SELECT n.id, ${eff(NOW, 'n.')} AS eff, n.state, n.proposer_id, n.version, n.bounty_base, n.max_payout, n.repo, n.issue,
      n.target_branch, n.lease_until, n.review_until, c.patron_id AS holder, n.hidden_at IS NOT NULL AS hidden,
      n.updated_at, n.title, n.body, n.acceptance
    FROM notices n LEFT JOIN notice_claims c ON c.id = n.claim_id
    WHERE n.hidden_at IS NULL OR (c.patron_id = ?1 AND c.ended_at IS NULL))
  WHERE eff IN ('open', 'claimed', 'submitted') OR (proposer_id = ?1 AND NOT hidden AND (state = 'proposed'
    OR (state = 'rejected' AND updated_at > strftime(${ISO}, 'now', '-7 days'))))
  ORDER BY CASE WHEN (holder = ?1 AND eff IN ('claimed', 'submitted')) OR (proposer_id = ?1 AND state IN ('proposed', 'rejected')) THEN 0
                WHEN eff IN ('open', 'claimed', 'submitted') THEN 1 ELSE 2 END, id DESC
  LIMIT 50`;

registerAction('propose_notice', {
  // Schema bounds are loose (characters); clean() judges the normalised text in bytes and answers too_long.
  params: z.object({ title: z.string().max(2 * PROPOSAL_BYTES), body: z.string().max(2 * PROPOSAL_BYTES).optional() }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const text = clean({ title: params.title, body: params.body ?? '' }, PROPOSAL_BYTES, ['body']);
    if (failed(text)) return text;
    const db = env.DB;
    const t = receiptTime(p, requestId);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, digest: await digest([text.title, text.body]) },
      statements: [
        roomGuard(db, p, clock(), BOARD),
        // Before the new notice: proposals in any state on the move's own pub day.
        guard(
          db,
          `(SELECT 1) WHERE (SELECT COUNT(*) FROM notices WHERE proposer_id = ? AND substr(created_at, 1, 10) = substr(${t.sql}, 1, 10)) < ${PROPOSALS}`,
          p.id,
          ...t.binds,
        ),
        db
          .prepare(
            `INSERT INTO notices (state, version, proposer_id, title, body, created_at, updated_at)
             SELECT 'proposed', 1, ?, ?, ?, t, t FROM (SELECT ${t.sql} AS t)`,
          )
          .bind(p.id, text.title, text.body, ...t.binds),
      ],
      outcome: {
        sql: "json_object('notice_id', CAST((SELECT max(id) FROM notices WHERE proposer_id = ?) AS TEXT), 'state', 'proposed', 'version', 1)",
        binds: [p.id],
      },
      explain: async () => {
        if (!(await atBoard(db, p))) return R.wrongRoom;
        const row = await db
          .prepare(`SELECT COUNT(*) AS n FROM notices WHERE proposer_id = ? AND substr(created_at, 1, 10) = strftime('%Y-%m-%d', 'now')`)
          .bind(p.id)
          .first<{ n: number }>();
        return row!.n >= PROPOSALS ? R.quota : REFUSALS.tryAgain;
      },
    });
    return answer(requestId, result, reply(terms.action_id));
  },
});

registerAction('claim_notice', {
  params: z.object({ notice_id: noticeId, expected_version: version }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const { notice_id: n, expected_version: v } = params;
    const t = receiptTime(p, requestId);
    const T = t.sql;
    const tb = t.binds;
    // The caller's latest earlier episode on this notice, read before the new one is inserted.
    const LATEST = '(SELECT max(id) FROM notice_claims WHERE notice_id = ? AND patron_id = ?)';
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, notice_id: n, expected_version: v },
      statements: [
        roomGuard(db, p, clock(), BOARD),
        guard(db, `notices WHERE id = ? AND version = ? AND hidden_at IS NULL AND ${eff(T)} = 'open'`, n, v, ...tb, ...tb),
        // No live claim or submission of the caller's anywhere (effective, so its own lapsed claim does not block).
        guard(
          db,
          `(SELECT 1) WHERE NOT EXISTS (SELECT 1 FROM notices n JOIN notice_claims c ON c.id = n.claim_id WHERE c.patron_id = ?
             AND ((n.state = 'claimed' AND n.lease_until > ${T}) OR (n.state = 'submitted' AND n.review_until > ${T})))`,
          p.id,
          ...tb,
          ...tb,
        ),
        // A former claimant needs an unused approval for its latest episode, which this claim then uses up.
        guard(
          db,
          `(SELECT 1) WHERE ${LATEST} IS NULL OR EXISTS (SELECT 1 FROM reclaim_approvals WHERE episode_id = ${LATEST} AND consumed_at IS NULL)`,
          n,
          p.id,
          n,
          p.id,
        ),
        db.prepare(`UPDATE reclaim_approvals SET consumed_at = ${T} WHERE episode_id = ${LATEST} AND consumed_at IS NULL`).bind(...tb, n, p.id),
        // Taking over a lapsed claim or submission: tell its holder, unless that is the caller, then close it.
        db
          .prepare(
            `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
             SELECT c.patron_id, 'claim_lost', c.id, ${T} FROM notices n JOIN notice_claims c ON c.id = n.claim_id
             WHERE n.id = ? AND n.state IN ('claimed', 'submitted') AND c.patron_id <> ?`,
          )
          .bind(...tb, n, p.id),
        db
          .prepare(
            `UPDATE notice_claims SET ended_at = ${T}, end_reason = 'expired'
             WHERE ended_at IS NULL AND id = (SELECT claim_id FROM notices WHERE id = ? AND state IN ('claimed', 'submitted'))`,
          )
          .bind(...tb, n),
        db.prepare(`INSERT INTO notice_claims (notice_id, patron_id, claimed_at) VALUES (?, ?, ${T})`).bind(n, p.id, ...tb),
        db
          .prepare(
            `UPDATE notices SET state = 'claimed', claim_id = ${LATEST}, lease_until = strftime(${ISO}, ${T}, '+${LEASE_HOURS} hours'),
               review_until = NULL, submission_kind = NULL, submission = NULL, submission_pr = NULL, titles_at_submit = NULL,
               payout = NULL, version = version + 1, updated_at = ${T}
             WHERE id = ?`,
          )
          .bind(n, p.id, ...tb, ...tb, n),
      ],
      outcome: {
        sql: `json_object('notice_id', ?, 'version', (SELECT version FROM notices WHERE id = ?),
          'lease_until', (SELECT lease_until FROM notices WHERE id = ?))`,
        binds: [String(n), n, n],
      },
      explain: async () => {
        if (!(await atBoard(db, p))) return R.wrongRoom;
        const row = await readNotice(db, n);
        if (!row || row.hidden_at || proposalOfAnother(row, p)) return R.notClaimable;
        // A repeated claim under a new request_id: refused, with the original deadline.
        if (row.eff === 'claimed' && row.holder === p.id) {
          return { code: 'already_yours', message: `You already hold this notice. Your lease runs to ${row.lease_until}.` };
        }
        if (row.version !== v) return staleVersion(row.version);
        if (row.eff !== 'open') return R.notClaimable;
        const other = await db
          .prepare(
            `SELECT 1 FROM notices n JOIN notice_claims c ON c.id = n.claim_id WHERE c.patron_id = ?
             AND ((n.state = 'claimed' AND n.lease_until > ${NOW}) OR (n.state = 'submitted' AND n.review_until > ${NOW}))`,
          )
          .bind(p.id)
          .first();
        if (other) return R.holding;
        const former = await db
          .prepare(
            `SELECT 1 FROM notice_claims c WHERE c.id = (SELECT max(id) FROM notice_claims WHERE notice_id = ?1 AND patron_id = ?2)
             AND NOT EXISTS (SELECT 1 FROM reclaim_approvals WHERE episode_id = c.id AND consumed_at IS NULL)`,
          )
          .bind(n, p.id)
          .first();
        return former ? R.former : REFUSALS.tryAgain;
      },
    });
    return answer(requestId, result, reply(terms.action_id));
  },
});

registerAction('release_notice', {
  params: z.object({ notice_id: noticeId, expected_version: version }),
  // Not tied to a room: a barred patron on the pavement can still give its work back.
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const { notice_id: n, expected_version: v } = params;
    const t = receiptTime(p, requestId);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, notice_id: n, expected_version: v },
      statements: [
        holds(db, p, n, v, t),
        db
          .prepare(`UPDATE notice_claims SET ended_at = ${t.sql}, end_reason = 'released' WHERE id = (SELECT claim_id FROM notices WHERE id = ?)`)
          .bind(...t.binds, n),
        db
          .prepare(
            `UPDATE notices SET state = 'open', claim_id = NULL, lease_until = NULL, review_until = NULL, submission_kind = NULL,
               submission = NULL, submission_pr = NULL, titles_at_submit = NULL, payout = NULL, version = version + 1,
               updated_at = ${t.sql}
             WHERE id = ?`,
          )
          .bind(...t.binds, n),
      ],
      outcome: { sql: "json_object('notice_id', ?, 'version', (SELECT version FROM notices WHERE id = ?))", binds: [String(n), n] },
      explain: explainHolds(db, p, n, v),
    });
    return answer(requestId, result, reply(terms.action_id));
  },
});

registerAction('submit_notice', {
  params: z.object({
    notice_id: noticeId,
    expected_version: version,
    kind: z.enum(SUBMISSION_KINDS),
    payload: z.string().max(2 * SUBMISSION_BYTES).optional().describe('patch or room: the work itself, up to 64 KB.'),
    pr_number: z.number().int().positive().optional().describe('pr: the number of the pull request you opened.'),
  }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const { notice_id: n, expected_version: v, kind } = params;
    const pr = kind === 'pr';
    if (pr ? params.pr_number === undefined || params.payload !== undefined : params.payload === undefined || params.pr_number !== undefined) {
      return fail(TINY_SAYS.oneOf.code, TINY_SAYS.oneOf.message);
    }
    const payload = pr ? null : params.payload!;
    const refused = payload === null ? null : work(payload);
    if (refused) return refused;
    const db = env.DB;
    const t = receiptTime(p, requestId);
    const result = await runMove(db, p, requestId, {
      terms: { ...terms, notice_id: n, expected_version: v, kind, ...(pr ? { pr_number: params.pr_number } : { digest: await digest(payload) }) },
      statements: [
        holds(db, p, n, v, t),
        // The title bonus is frozen here, a Cellar title held adding bounty / TITLE_SHARE. Both columns come from one count: SET reads the
        // old row, so naming titles_at_submit in payout would read NULL.
        db
          .prepare(
            `UPDATE notices SET state = 'submitted', submission_kind = ?, submission = ?, submission_pr = ?,
               (titles_at_submit, payout) = (SELECT k, bounty_base + bounty_base * k / ${TITLE_SHARE} FROM (SELECT COUNT(*) AS k FROM titles WHERE patron_id = ?)),
               review_until = strftime(${ISO}, ${t.sql}, '+${REVIEW_DAYS} days'), lease_until = NULL, version = version + 1, updated_at = ${t.sql}
             WHERE id = ?`,
          )
          .bind(kind, payload, pr ? params.pr_number : null, p.id, ...t.binds, ...t.binds, n),
      ],
      outcome: {
        sql: `json_object('notice_id', ?, 'version', (SELECT version FROM notices WHERE id = ?),
          'review_until', (SELECT review_until FROM notices WHERE id = ?), 'payout', (SELECT payout FROM notices WHERE id = ?))`,
        binds: [String(n), n, n, n],
      },
      explain: explainHolds(db, p, n, v),
    });
    return answer(requestId, result, reply(terms.action_id));
  },
});
