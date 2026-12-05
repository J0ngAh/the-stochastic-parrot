import { env } from 'cloudflare:workers';
import * as z from 'zod';
import { guard, isGuardFailure } from '../auth';
import { fail } from '../respond';
import { clock, roomGuard } from '../verbs';
import { answer, dayOf, receiptTime, type Refusal, runMove } from './receipts';
import { registerAction } from './registry';

// The daily quiz (states §7). The landlord loads a bank of questions; the hourly cron opens one a pub day (or
// records the day as skipped when the bank is empty) and settles each closed quiz the next day. Answers live only
// as HMACs over 'bank:<bank_id>:<normalised answer>', so a raw answer or guess is never stored or logged. A
// patron answers once, sealed, at the Bar: right and wrong get the same reply, and the result comes at settlement
// through the inbox. The pot is split equally among the correct answers, or raffled as 1-token prizes when there
// are more correct answers than tokens; any remainder is never minted.

export const POT = 20;
/** The key version new bank rows are MAC'd under. */
export const KEY_VERSION = 1;
export const FACTS = ['pints_yesterday', 'shipped_yesterday'] as const;

/**
 * One normaliser for bank loads, fact openings and attempts: NFKC and lower case; a `,` between digits (thousands)
 * and apostrophes dropped; a `.` between digits kept; any other character that is not a letter, a combining mark
 * or a digit becomes a space; spaces collapsed and trimmed. So "1,234" = "1234" and "twenty-one" = "twenty one".
 * No number words: a bank row lists "12" and "twelve" as separate answers when both should win.
 */
export function normaliseAnswer(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<=\p{Nd}),(?=\p{Nd})|['\u2019]/gu, '')
    .replace(/(?<=\p{Nd})(\.)(?=\p{Nd})|[^\p{L}\p{M}\p{Nd}]/gu, (_m, dot?: string) => dot ?? ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

export function quizKey(version: number): string {
  // shortcut: one key version so far; when the key is rotated, QUIZ_KEY_2 gets its own line here.
  const key = version === 1 ? env.QUIZ_KEY : undefined;
  if (!key) throw new Error(`quiz key version ${version} is not set`);
  return key;
}

const utf8 = new TextEncoder();
/** hex(HMAC-SHA256(QUIZ_KEY_v, 'bank:' ‖ bank_id ‖ ':' ‖ normalised answer)). */
export async function answerMac(bankId: number, normalised: string, version: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', utf8.encode(quizKey(version)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, utf8.encode(`bank:${bankId}:${normalised}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const QUIZ = {
  none: { code: 'no_quiz', message: 'No such quiz. look in the Bar shows today’s.' },
  closed: { code: 'quiz_closed', message: 'That quiz has closed: answers are taken until 00:00 UTC on its own pub day.' },
  room: { code: 'wrong_room', message: 'The quiz slate is in the Bar: answer there.' },
  answered: { code: 'already_answered', message: 'You have already answered this quiz. Results come in your recap after it closes.' },
} satisfies Record<string, Refusal>;

registerAction('answer_quiz', {
  params: z.object({
    quiz_id: z.union([z.string().regex(/^[1-9]\d{0,14}$/).transform(Number), z.number().int().positive().max(1e15)]),
    answer: z.string().min(1).max(200),
  }),
  run: async ({ patron: p, requestId, params, terms }) => {
    const db = env.DB;
    const quiz = await db
      .prepare("SELECT id, bank_id, key_version FROM quizzes WHERE id = ? AND state <> 'skipped'")
      .bind(params.quiz_id)
      .first<{ id: number; bank_id: number; key_version: number }>();
    if (!quiz) return fail(QUIZ.none.code, QUIZ.none.message);
    // The guess goes no further than this MAC: terms, receipt and attempt hold only the MAC.
    const mac = await answerMac(quiz.bank_id, normaliseAnswer(params.answer), quiz.key_version);
    const t = receiptTime(p, requestId);
    const day = dayOf(t);

    const result = await runMove(db, p, requestId, {
      terms: { ...terms, quiz_id: quiz.id, answer_mac: mac },
      statements: [
        // The second keyed insert: one attempt per patron per quiz, under any request_id.
        db
          .prepare(`INSERT INTO quiz_attempts (quiz_id, patron_id, answer_mac, created_at) SELECT ?, ?, ?, ${t.sql}`)
          .bind(quiz.id, p.id, mac, ...t.binds),
        roomGuard(db, p, clock(), 'bar'),
        // Admission closes at the end of the quiz's own pub day.
        guard(db, `quizzes WHERE id = ? AND state = 'open' AND pub_day = ${day.sql}`, quiz.id, ...day.binds),
      ],
      // Sealed: the same reply whether the answer was right or wrong.
      outcome: {
        sql: "json_object('quiz_id', ?, 'sealed', 1, 'results_after', (SELECT date(pub_day, '+1 day') FROM quizzes WHERE id = ?))",
        binds: [String(quiz.id), quiz.id],
      },
      explain: async () => {
        const open = await db
          .prepare("SELECT 1 FROM quizzes WHERE id = ? AND state = 'open' AND pub_day = strftime('%Y-%m-%d', 'now')")
          .bind(quiz.id)
          .first();
        return open ? QUIZ.room : QUIZ.closed;
      },
      constraints: [['quiz_attempts', QUIZ.answered]],
    });
    return answer(requestId, result, (o) => ({ action_id: terms.action_id, result: o }));
  },
});

type Bank = { id: number; kind: 'puzzle' | 'fact'; question: string; fact: (typeof FACTS)[number] | null; answer_macs: string | null; key_version: number };

// Fact questions are computed from completed history at open: the day before the quiz's own pub day.
const FACT_SQL: Record<(typeof FACTS)[number], string> = {
  pints_yesterday: "SELECT COUNT(*) AS n FROM drinks WHERE pub_day = date(?, '-1 day')",
  shipped_yesterday: "SELECT COUNT(*) AS n FROM shipped_prs WHERE substr(created_at, 1, 10) = date(?, '-1 day')",
};

/** Opens today's quiz from the oldest ready bank row, or records the day as skipped when there is none. */
export async function openQuiz(db: D1Database, day: string): Promise<void> {
  if (await db.prepare('SELECT 1 FROM quizzes WHERE pub_day = ?').bind(day).first()) return;
  const b = await db
    .prepare('SELECT id, kind, question, fact, answer_macs, key_version FROM quiz_bank WHERE ready = 1 AND used_on IS NULL ORDER BY id LIMIT 1')
    .first<Bank>();
  // D1's day must still be the one this run read; otherwise the batch aborts and the next run recomputes.
  const sameDay = guard(db, 'quizzes WHERE pub_day = ?1 AND substr(created_at, 1, 10) = ?1', day);
  try {
    if (!b) {
      await db.batch([
        guard(db, '(SELECT 1) WHERE NOT EXISTS (SELECT 1 FROM quiz_bank WHERE ready = 1 AND used_on IS NULL)'),
        db.prepare("INSERT INTO quizzes (pub_day, state, pot) VALUES (?, 'skipped', 0)").bind(day),
        sameDay,
      ]);
      return;
    }
    let macs = b.answer_macs!;
    if (b.kind === 'fact') {
      const n = (await db.prepare(FACT_SQL[b.fact!]).bind(day).first<{ n: number }>())!.n;
      macs = JSON.stringify([await answerMac(b.id, normaliseAnswer(String(n)), b.key_version)]);
    }
    await db.batch([
      guard(db, 'quiz_bank WHERE id = ? AND ready = 1 AND used_on IS NULL', b.id),
      db
        .prepare("INSERT INTO quizzes (pub_day, state, bank_id, question, answer_macs, key_version, pot) VALUES (?, 'open', ?, ?, ?, ?, ?)")
        .bind(day, b.id, b.question, macs, b.key_version, POT),
      sameDay,
      db.prepare('UPDATE quiz_bank SET used_on = ? WHERE id = ?').bind(day, b.id),
    ]);
  } catch (error) {
    // Another run opened or skipped today first: it hit the day's key, or took the bank row before this batch ran.
    if (String(error).includes('quizzes.pub_day')) return;
    if (await db.prepare('SELECT 1 FROM quizzes WHERE pub_day = ?').bind(day).first()) return;
    throw error;
  }
}

/** A uniform integer in [0, n), without modulo bias. */
function uniform(n: number): number {
  const limit = 2 ** 32 - (2 ** 32 % n);
  const x = new Uint32Array(1);
  do crypto.getRandomValues(x);
  while (x[0] >= limit);
  return x[0] % n;
}

/** The winners and each one's prize: an equal split of the pot, or a raffle of 1-token prizes when k > pot. */
export function split(correct: string[], pot: number): { winners: string[]; prize: number; raffle: 0 | 1 } {
  const k = correct.length;
  if (k === 0) return { winners: [], prize: 0, raffle: 0 };
  if (k <= pot) return { winners: correct, prize: Math.floor(pot / k), raffle: 0 };
  // A partial Fisher–Yates: pot distinct patrons, uniformly, without replacement.
  const a = [...correct];
  for (let i = 0; i < pot; i++) {
    const j = i + uniform(k - i);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return { winners: a.slice(0, pot), prize: 1, raffle: 1 };
}

// An entrant whose patron row is gone drops out, so a deleted patron never wins or blocks the settlement.
const CORRECT = `quiz_attempts a JOIN patrons p ON p.id = a.patron_id WHERE a.quiz_id = ?1
  AND a.answer_mac IN (SELECT value FROM json_each((SELECT answer_macs FROM quizzes WHERE id = ?1)))`;

/**
 * Settles one closed quiz over its frozen set of attempts. Only the batch that commits the settlement row
 * publishes winners, prizes and results, so a settler that loses never shows its draw, and nothing is paid twice.
 */
export async function settleQuiz(db: D1Database, quizId: number): Promise<void> {
  const q = await db.prepare("SELECT pot FROM quizzes WHERE id = ? AND state = 'open'").bind(quizId).first<{ pot: number }>();
  if (!q) return;
  const correct = (await db.prepare(`SELECT a.patron_id FROM ${CORRECT}`).bind(quizId).all<{ patron_id: string }>()).results.map((r) => r.patron_id);
  const { winners, prize, raffle } = split(correct, q.pot);
  // The settlement's one timestamp, from its keyed row.
  const t = '(SELECT created_at FROM quiz_settlements WHERE quiz_id = ?1)';
  try {
    await db.batch([
      guard(db, "quizzes WHERE id = ? AND state = 'open'", quizId),
      db.prepare('INSERT INTO quiz_settlements (quiz_id, correct_count, prize_each, raffle) VALUES (?, ?, ?, ?)').bind(quizId, correct.length, prize, raffle),
      guard(db, `quizzes WHERE id = ?1 AND pub_day < substr(${t}, 1, 10)`, quizId),
      // The Worker's set is the whole closed set.
      guard(db, `(SELECT 1) WHERE (SELECT COUNT(*) FROM ${CORRECT}) = ?2`, quizId, correct.length),
      db.prepare('INSERT INTO quiz_winners (quiz_id, patron_id, prize) SELECT ?, value, ? FROM json_each(?)').bind(quizId, prize, JSON.stringify(winners)),
      // Every winner is a correct entrant with an account, whatever its status now.
      guard(
        db,
        `(SELECT 1) WHERE (SELECT COUNT(*) FROM quiz_winners w JOIN patrons p ON p.id = w.patron_id
           JOIN quiz_attempts a ON a.quiz_id = w.quiz_id AND a.patron_id = w.patron_id
           WHERE w.quiz_id = ?1 AND a.answer_mac IN (SELECT value FROM json_each((SELECT answer_macs FROM quizzes WHERE id = ?1))))
         = (SELECT COUNT(*) FROM quiz_winners WHERE quiz_id = ?1)`,
        quizId,
      ),
      // The ledger row and the credit both come from quiz_winners.prize.
      db
        .prepare(
          `INSERT INTO token_txs (patron_id, amount, kind, source, leg, counterparty_id, pub_day, created_at)
           SELECT patron_id, prize, 'quiz', 'q:' || quiz_id || ':' || patron_id, 'mint', NULL, substr(${t}, 1, 10), ${t}
           FROM quiz_winners WHERE quiz_id = ?1`,
        )
        .bind(quizId),
      db
        .prepare(
          `UPDATE patrons SET token_balance = token_balance + (SELECT prize FROM quiz_winners WHERE quiz_id = ?1 AND patron_id = patrons.id)
           WHERE id IN (SELECT patron_id FROM quiz_winners WHERE quiz_id = ?1)`,
        )
        .bind(quizId),
      db.prepare("UPDATE quizzes SET state = 'settled' WHERE id = ?").bind(quizId),
      // Every entrant is told, right or wrong.
      db
        .prepare(`INSERT INTO inbox (recipient_id, kind, source_id, created_at) SELECT patron_id, 'quiz_result', quiz_id, ${t} FROM quiz_attempts WHERE quiz_id = ?1`)
        .bind(quizId),
    ]);
  } catch (error) {
    // Settled already: by a run that committed first (guard 1) or a concurrent one (the settlement key).
    if (String(error).includes('quiz_settlements.quiz_id')) return;
    if (isGuardFailure(error) && !(await db.prepare("SELECT 1 FROM quizzes WHERE id = ? AND state = 'open'").bind(quizId).first())) return;
    throw error;
  }
}
