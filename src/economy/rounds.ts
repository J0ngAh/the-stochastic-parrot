import type { CallToolResult } from '@modelcontextprotocol/server';
import { env } from 'cloudflare:workers';
import { guard, type Patron, writeGuard } from '../auth';
import { fail, ok } from '../respond';
import { clock, presence } from '../verbs';
import { notBarred } from './barring';
import { afterFailure, refused, REFUSALS, type Refusal, replay, type Result } from './receipts';
import { RECIPIENT, resolve } from './tokens';

// buy_round: a gift of Tab. The rounds row is the move's key and its one D1 timestamp; there is no receipt.
// Three a giver per pub day, voided gifts included. A recipient's 4th gift of a day is accepted: gift Tab caps
// it when derived (whoami). States §5.2.

export const ROUNDS = 3;

const KEY = 'giver_id = ?1 AND pub_day = ?2 AND recipient_id = ?3';
// The gift and the rounds its giver had left when it was accepted: every gift that day up to this one, voided
// or not, so a replay answers as the original did.
const READ_BACK = `SELECT r.id, ${ROUNDS} - (SELECT COUNT(*) FROM rounds r2
  WHERE r2.giver_id = r.giver_id AND r2.pub_day = r.pub_day AND r2.id <= r.id) AS rounds_left FROM rounds r WHERE ${KEY}`;

type Gift = { id: number; rounds_left: number };

export async function buyRound(p: Patron, args: { recipient: string; pub_day: string }): Promise<CallToolResult> {
  const db = env.DB;
  const rid = await resolve(db, args.recipient);
  if (!rid) return refuse(RECIPIENT.unknown);
  if (rid === p.id) return refuse(RECIPIENT.self);
  const key = [p.id, args.pub_day, rid];
  const readBack = () => db.prepare(READ_BACK).bind(...key).first<Gift>();
  const reread = async () => {
    const gift = await readBack();
    return gift ? replay(db, p, gift) : null;
  };

  const explain = async (): Promise<Refusal> => {
    const row = (await db
      .prepare(
        `SELECT ?1 = strftime('%Y-%m-%d', 'now') AS today, (SELECT status FROM patrons WHERE id = ?2) AS status,
           (SELECT COUNT(*) FROM rounds WHERE giver_id = ?3 AND pub_day = ?1) AS given`,
      )
      .bind(args.pub_day, rid, p.id)
      .first<{ today: number; status: string | null; given: number }>())!;
    if (!row.today) return REFUSALS.wrongDay;
    if (row.status === null) return RECIPIENT.unknown;
    if (row.status !== 'active') return RECIPIENT.inactive;
    if (row.given >= ROUNDS) {
      return { code: 'no_rounds_left', message: `You have bought your ${ROUNDS} rounds today. More at 00:00 UTC.` };
    }
    return REFUSALS.tryAgain;
  };

  const found = await readBack();
  let result: Result;
  if (found) {
    result = await replay(db, p, found);
  } else {
    try {
      const results = await db.batch([
        writeGuard(db, p),
        // The keyed insert: a concurrent twin trips the unique key here, before any business guard, and replays.
        db.prepare('INSERT INTO rounds (giver_id, pub_day, recipient_id) VALUES (?1, ?2, ?3)').bind(...key),
        notBarred(db, p.id, { sql: '(SELECT created_at FROM rounds WHERE giver_id = ? AND pub_day = ? AND recipient_id = ?)', binds: key }),
        guard(db, `rounds WHERE ${KEY} AND pub_day = substr(created_at, 1, 10)`, ...key),
        guard(db, "patrons WHERE id = ?1 AND status = 'active' AND id <> ?2", rid, p.id),
        // After the insert, so it counts this gift.
        guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM rounds WHERE giver_id = ?1 AND pub_day = ?2) <= ${ROUNDS}`, p.id, args.pub_day),
        db
          .prepare(
            `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
             SELECT recipient_id, 'round', id, created_at FROM rounds WHERE ${KEY}`,
          )
          .bind(...key),
        ...presence(db, p, clock(), 'ack'),
        db.prepare(READ_BACK).bind(...key),
      ]);
      result = { outcome: results.at(-1)!.results[0] as Gift, replayed: false };
    } catch (error) {
      result = await afterFailure(db, p, error, { key: 'rounds.giver_id, rounds.pub_day, rounds.recipient_id', reread, explain, gated: true });
    }
  }
  if (refused(result)) return refuse(result);
  const gift = result.outcome as Gift;
  return ok({
    receipt_id: `round:${gift.id}`,
    replayed: result.replayed,
    recipient: args.recipient,
    pub_day: args.pub_day,
    rounds_left: gift.rounds_left,
    untrusted_patron_data: {},
  });
}

const refuse = (r: Refusal) => fail(r.code, r.message, r.untrusted);
