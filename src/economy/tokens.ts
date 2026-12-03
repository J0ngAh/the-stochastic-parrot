import type { CallToolResult } from '@modelcontextprotocol/server';
import { env } from 'cloudflare:workers';
import { guard, type Patron } from '../auth';
import { credit, debit } from './ledger';
import { answer, dayOf, receiptTime, REFUSALS, type Refusal, runMove } from './receipts';

// tip_tokens: moves tokens from the caller to another patron, as an out and an in leg under one source, in one
// receipt-backed batch. A new tip needs an active recipient and stays under the giver's daily cap (out legs of
// kind 'tip' on the move's pub day; drinks do not count). States §3.2.

export const TIP_CAP = 20;

export const RECIPIENT = {
  unknown: { code: 'unknown_recipient', message: 'No patron has that id. look lists the ids of those present.' },
  self: { code: 'self_target', message: 'You cannot do that for yourself.' },
  inactive: { code: 'recipient_inactive', message: 'That patron is not taking gifts or tips just now.' },
} satisfies Record<string, Refusal>;

/** The recipient's database id from the gallery_id the caller gave, or null. */
export const resolve = async (db: D1Database, galleryId: string) =>
  (await db.prepare('SELECT id FROM patrons WHERE gallery_id = ?').bind(galleryId).first<{ id: string }>())?.id ?? null;

export async function tipTokens(p: Patron, args: { recipient: string; amount: number; request_id: string }): Promise<CallToolResult> {
  const db = env.DB;
  const { recipient, amount, request_id: requestId } = args;
  // Resolved now, judged inside the batch: the receipt is read first, so a retry of an accepted tip replays even
  // if its recipient has gone since. An unknown id resolves to '' and fails the recipient guard.
  const rid = (await resolve(db, recipient)) ?? '';
  const at = receiptTime(p, requestId);
  const day = dayOf(at);
  const leg = { amount, kind: 'tip' as const, source: `r:${p.id}:${requestId}`, at };

  const explain = async (): Promise<Refusal> => {
    const row = await db
      .prepare(
        `SELECT (SELECT status FROM patrons WHERE id = ?2) AS status,
           (SELECT COALESCE(SUM(-amount), 0) FROM token_txs
            WHERE patron_id = ?1 AND kind = 'tip' AND leg = 'out' AND pub_day = strftime('%Y-%m-%d', 'now')) AS sent`,
      )
      .bind(p.id, rid)
      .first<{ status: string | null; sent: number }>();
    if (!row?.status) return RECIPIENT.unknown;
    if (rid === p.id) return RECIPIENT.self;
    if (row.status !== 'active') return RECIPIENT.inactive;
    const left = TIP_CAP - row.sent;
    if (amount > left) {
      return { code: 'daily_cap', message: `You can tip ${Math.max(left, 0)} more tokens today: ${TIP_CAP} a pub day (UTC).` };
    }
    return REFUSALS.tryAgain;
  };

  const result = await runMove(db, p, requestId, {
    terms: { tool: 'tip_tokens', recipient, amount },
    statements: [
      guard(db, "patrons WHERE id = ? AND status = 'active' AND id <> ?", rid, p.id),
      guard(
        db,
        `(SELECT 1) WHERE (SELECT COALESCE(SUM(-amount), 0) FROM token_txs
           WHERE patron_id = ? AND kind = 'tip' AND leg = 'out' AND pub_day = ${day.sql}) + ? <= ${TIP_CAP}`,
        p.id,
        ...day.binds,
        amount,
      ),
      ...debit(db, { ...leg, patron: p.id, counterparty: rid }),
      ...credit(db, { ...leg, patron: rid, counterparty: p.id }),
      db
        .prepare(
          `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
           SELECT patron_id, 'tip', id, created_at FROM token_txs WHERE source = ? AND leg = 'in'`,
        )
        .bind(leg.source),
    ],
    outcome: {
      sql: "json_object('recipient', ?, 'amount', ?, 'balance', (SELECT token_balance FROM patrons WHERE id = ?))",
      binds: [recipient, amount, p.id],
    },
    explain,
  });
  return answer(requestId, result, (o) => o);
}
