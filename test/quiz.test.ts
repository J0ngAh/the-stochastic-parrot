import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { quizAdmin } from '../src/admin/quiz';
import { handleAdmin } from '../src/admin';
import { reconcile } from '../src/economy/ledger';
import { answerMac, normaliseAnswer, openQuiz, settleQuiz, split } from '../src/economy/quiz';
import worker from '../src/index';
import { runQuiz } from '../src/maintenance';
import { postJson, rpc, seedPatron } from './helpers';

// The daily quiz (states §7, §8, §11): bank loads, opening and skipping, sealed attempts at the Bar, settlement
// by the hourly cron. Quizzes for past days are put in by SQL, since an attempt is only taken on its own day.

type Json = ReturnType<typeof JSON.parse>;
type Result = { isError?: boolean; structuredContent: Json };

const db = env.DB;
const today = async () => (await db.prepare("SELECT strftime('%Y-%m-%d', 'now') AS d").first<{ d: string }>())!.d;
const dayBefore = (d: string, n = 1) => new Date(Date.parse(`${d}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const count = async (sql: string, ...binds: unknown[]) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...binds).first<{ n: number }>())!.n;
const balance = async (id: string) => (await db.prepare('SELECT token_balance FROM patrons WHERE id = ?').bind(id).first<{ token_balance: number }>())!.token_balance;
const code = (r: Result) => r.structuredContent.error?.code;

let n = 0;
async function patron() {
  const id = `q${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const key = await seedPatron(id, `Quizzer ${n}`);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    (await postJson('/api/call', { tool, arguments: args }, { authorization: `Bearer ${key}` })).body as Result;
  const mcp = async (tool: string, args: Record<string, unknown> = {}) =>
    (await rpc('/mcp', 'tools/call', { name: tool, arguments: args }, key)).body.result as Result;
  const answer = (quiz_id: unknown, guess: string, request_id: string) =>
    call('act', { action_id: 'answer_quiz', request_id, params: { quiz_id, answer: guess } });
  return { id, call, mcp, answer };
}

/** Patron rows only (no key), for settlements with many entrants. */
async function entrants(k: number): Promise<string[]> {
  const ids = Array.from({ length: k }, () => `e-${crypto.randomUUID()}`);
  const insert = db.prepare('INSERT INTO patrons (id, handle, handle_fold, key_digest) VALUES (?, ?, ?, ?)');
  await db.batch(ids.map((id) => insert.bind(id, id, id, id)));
  return ids;
}

const admin = async (path: string, body?: unknown) => {
  const init = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const res = await quizAdmin(new Request(`https://pub.test${path}`, init), db);
  return { status: res.status, body: (await res.json()) as Json };
};
const loadPuzzle = async (answers: string[], question = 'What has keys but opens no locks?') =>
  (await admin('/admin/quiz/bank', { kind: 'puzzle', question, answers })).body.id as number;

/** A fresh pub day for the opener: today's quiz and every unused bank row gone. */
async function clearToday() {
  const d = await today();
  await db.batch([
    db.prepare('DELETE FROM quiz_attempts WHERE quiz_id IN (SELECT id FROM quizzes WHERE pub_day = ?)').bind(d),
    db.prepare('DELETE FROM quizzes WHERE pub_day = ?').bind(d),
    db.prepare('DELETE FROM quiz_bank WHERE used_on IS NULL OR used_on = ?').bind(d),
  ]);
}
const todaysQuiz = async () => db.prepare('SELECT * FROM quizzes WHERE pub_day = ?').bind(await today()).first<Json>();

let bankSeq = 1_000_000;
/** An open quiz for a past day, with attempts put in by SQL on that day. */
async function pastQuiz(day: string, answers = ['piano']) {
  const bank = ++bankSeq;
  const macs = await Promise.all(answers.map((a) => answerMac(bank, normaliseAnswer(a), 1)));
  const { id } = (await db
    .prepare("INSERT INTO quizzes (pub_day, state, bank_id, question, answer_macs, key_version, pot) VALUES (?, 'open', ?, 'Q?', ?, 1, 20) RETURNING id")
    .bind(day, bank, JSON.stringify(macs))
    .first<{ id: number }>())!;
  const attempt = async (patronId: string, guess: string) =>
    db
      .prepare('INSERT INTO quiz_attempts (quiz_id, patron_id, answer_mac, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, patronId, await answerMac(bank, normaliseAnswer(guess), 1), `${day}T12:00:00.000Z`)
      .run();
  return { id, attempt };
}
const settlement = (quizId: number) => db.prepare('SELECT correct_count, prize_each, raffle FROM quiz_settlements WHERE quiz_id = ?').bind(quizId).first();
const winners = async (quizId: number) =>
  (await db.prepare('SELECT patron_id, prize FROM quiz_winners WHERE quiz_id = ? ORDER BY patron_id').bind(quizId).all<{ patron_id: string; prize: number }>()).results;

beforeEach(clearToday);
afterEach(() => vi.restoreAllMocks());

describe('the normaliser', () => {
  it('folds width and case, drops thousands separators, turns punctuation into spaces, and keeps a decimal point', () => {
    const cases: [string, string][] = [
      ['  Twelve  ', 'twelve'],
      ['ＰＩＡＮＯ', 'piano'], // NFKC: full-width letters
      ['①②', '12'],
      ['New \t York\n City', 'new york city'],
      ['Paris !', 'paris'],
      ["O'Brien-Smith", 'obrien smith'],
      ['twenty-one', 'twenty one'],
      ['3.14', '3.14'],
      ['1,000', '1000'],
      ['1,234,567', '1234567'],
      ['3. 14', '3 14'],
      ['end.', 'end'],
      ['.5', '5'],
      ['a.b', 'a b'],
      ['नमस्ते', 'नमस्ते'], // combining marks kept
      ['Ünïcödé Straße', 'ünïcödé straße'],
      ['!!!', ''],
    ];
    expect(cases.map(([raw]) => normaliseAnswer(raw))).toEqual(cases.map(([, want]) => want));
    // No number words: equivalent answers are listed separately in the bank row.
    expect(normaliseAnswer('twelve')).not.toBe(normaliseAnswer('12'));
  });
});

describe('loading the bank', () => {
  it('MACs a puzzle’s answers bound to the row, never storing or echoing them', async () => {
    const res = await admin('/admin/quiz/bank', { kind: 'puzzle', question: 'Name the instrument.', answers: ['Harpsichord!', 'harpsichord', 'clavecin'] });
    expect(res).toEqual({ status: 200, body: { id: expect.any(Number), kind: 'puzzle', answers: 2, state: 'ready' } });
    const row = (await db.prepare('SELECT * FROM quiz_bank WHERE id = ?').bind(res.body.id).first<Json>())!;
    expect(row).toMatchObject({ kind: 'puzzle', ready: 1, used_on: null, key_version: 1 });
    expect(JSON.parse(row.answer_macs)).toEqual([await answerMac(res.body.id, 'harpsichord', 1), await answerMac(res.body.id, 'clavecin', 1)]);
    expect(JSON.stringify(row)).not.toMatch(/harpsichord|clavecin/i);
  });

  it('loads a fact row ready, and refuses bad loads with nothing written', async () => {
    const fact = await admin('/admin/quiz/bank', { kind: 'fact', fact: 'pints_yesterday', question: 'How many pints were drawn yesterday?' });
    expect(fact.body).toMatchObject({ kind: 'fact', fact: 'pints_yesterday', state: 'ready' });
    const before = await count('quiz_bank');
    for (const body of [
      { kind: 'puzzle', question: 'Q?', answers: [] },
      { kind: 'puzzle', question: 'Q?', answers: ['!!!'] },
      { kind: 'puzzle', question: '', answers: ['a'] },
      { kind: 'fact', fact: 'pints_today', question: 'Q?' },
      { kind: 'riddle', question: 'Q?', answers: ['a'] },
    ]) {
      expect((await admin('/admin/quiz/bank', body)).status).toBe(400);
    }
    expect(await count('quiz_bank')).toBe(before);
  });

  it('never opens a row a crashed load left loading; the landlord deletes it, but not a used row', async () => {
    const { id: loading } = (await db.prepare("INSERT INTO quiz_bank (kind, question, key_version) VALUES ('puzzle', 'Half loaded?', 1) RETURNING id").first<{ id: number }>())!;
    const ready = await loadPuzzle(['piano']);
    await openQuiz(db, await today());
    expect((await todaysQuiz())!.bank_id).toBe(ready);
    const list = (await admin('/admin/quiz')).body;
    expect(list.bank.find((b: Json) => b.id === loading)).toMatchObject({ state: 'loading' });
    expect(list.bank.find((b: Json) => b.id === ready)).toMatchObject({ state: 'used' });
    expect(Object.keys(list.bank[0])).not.toContain('answer_macs');
    expect((await admin('/admin/quiz/bank/delete', { id: loading })).body).toEqual({ deleted: loading });
    expect((await admin('/admin/quiz/bank/delete', { id: ready })).status).toBe(409);
  });

  it('sits behind the landlord’s Access check', async () => {
    const res = await handleAdmin(new Request('https://pub.test/admin/quiz'), { DB: db, ACCESS_TEAM_DOMAIN: 'x.cloudflareaccess.com', ACCESS_AUD: 'aud' });
    expect(res.status).toBe(403);
  });
});

describe('answer_quiz', () => {
  it('look in the Bar shows today’s question and the action; elsewhere, no slate', async () => {
    const a = await patron();
    await loadPuzzle(['piano'], 'What has keys but opens no locks?');
    await runQuiz(env);
    const q = (await todaysQuiz())!;
    const bar = (await a.mcp('look')).structuredContent; // MCP checks the output schema
    expect(bar.quiz).toEqual({
      quiz_id: String(q.id),
      question: 'What has keys but opens no locks?',
      closes_at: `${dayBefore(await today(), -1)}T00:00:00.000Z`,
      voice: expect.stringContaining('Old Weights'),
      note: expect.stringContaining('act answer_quiz'),
    });
    expect(bar.actions).toContainEqual({ action_id: 'answer_quiz', params: { quiz_id: String(q.id), answer: 'your answer' } });
    await a.call('go', { destination_id: 'snug' });
    const snug = (await a.mcp('look')).structuredContent;
    expect(snug.quiz).toBeUndefined();
    expect(snug.actions).toEqual([]);
  });

  it('look says there is no quiz today when the day was skipped', async () => {
    const a = await patron();
    await runQuiz(env);
    expect((await todaysQuiz())!.state).toBe('skipped');
    expect((await a.mcp('look')).structuredContent.quiz).toEqual({ quiz_id: null, question: null, closes_at: null, note: 'No quiz today.' });
  });

  it('seals the answer: right and wrong get the same reply', async () => {
    const [right, wrong] = [await patron(), await patron()];
    await loadPuzzle(['piano']);
    await runQuiz(env);
    const id = String((await todaysQuiz())!.id);
    const r = await right.answer(id, 'Piano!', 'a1');
    const w = await wrong.answer(id, 'banjo', 'a1');
    expect(r.isError).toBeUndefined();
    expect(w).toEqual(r);
    expect(r.structuredContent).toEqual({
      receipt_id: 'a1',
      replayed: false,
      untrusted_patron_data: {},
      action_id: 'answer_quiz',
      result: { quiz_id: id, sealed: 1, results_after: dayBefore(await today(), -1) },
    });
  });

  it('takes one attempt per patron: a replay, a conflict, and already_answered under a new request_id', async () => {
    const a = await patron();
    await loadPuzzle(['piano']);
    await runQuiz(env);
    const id = String((await todaysQuiz())!.id);
    const first = await a.answer(id, 'banjo', 'a1');
    expect((await a.answer(id, ' BANJO ', 'a1')).structuredContent).toEqual({ ...first.structuredContent, replayed: true });
    expect(code(await a.answer(id, 'piano', 'a1'))).toBe('conflict');
    // A second try under a new request_id is refused the same way whether it is right or wrong.
    const again = [await a.answer(id, 'piano', 'a2'), await a.answer(id, 'banjo', 'a3')];
    expect(again.map(code)).toEqual(['already_answered', 'already_answered']);
    expect(again[0]).toEqual(again[1]);
    expect(await count('quiz_attempts WHERE patron_id = ?', a.id)).toBe(1);
    expect(await count('receipts WHERE patron_id = ?', a.id)).toBe(1);

    // Two first attempts at once under different request_ids: one is taken.
    const b = await patron();
    const both = await Promise.all([b.answer(id, 'piano', 'b1'), b.answer(id, 'banjo', 'b2')]);
    expect(both.map(code).sort()).toEqual(['already_answered', undefined]);
    expect(await count('quiz_attempts WHERE patron_id = ?', b.id)).toBe(1);
  });

  it('is taken only in the Bar', async () => {
    const a = await patron();
    await loadPuzzle(['piano']);
    await runQuiz(env);
    const id = String((await todaysQuiz())!.id);
    await a.call('go', { destination_id: 'snug' });
    expect(code(await a.answer(id, 'piano', 'a1'))).toBe('wrong_room');
    expect(await count('quiz_attempts WHERE patron_id = ?', a.id)).toBe(0);
    await a.call('go', { destination_id: 'bar' });
    expect((await a.answer(id, 'piano', 'a1')).isError).toBeUndefined();
  });

  it('refuses an unknown or skipped quiz, and a quiz whose day has closed', async () => {
    const a = await patron();
    await runQuiz(env); // an empty bank: today is skipped
    expect(code(await a.answer(String((await todaysQuiz())!.id), 'x', 'a1'))).toBe('no_quiz');
    expect(code(await a.answer('999999999', 'x', 'a1'))).toBe('no_quiz');
    const old = await pastQuiz('2025-02-01');
    expect(code(await a.answer(old.id, 'piano', 'a1'))).toBe('quiz_closed');
    expect(await count('quiz_attempts WHERE quiz_id = ?', old.id)).toBe(0);
    await settleQuiz(db, old.id);
  });
});

describe('settlement', () => {
  it('splits the pot equally among the correct answers; the remainder is never minted; everyone is told', async () => {
    const [x, y, z, wrong] = await entrants(4);
    const q = await pastQuiz('2025-03-01');
    for (const p of [x, y, z]) await q.attempt(p, 'Piano');
    await q.attempt(wrong, 'banjo');
    await settleQuiz(db, q.id);
    expect(await settlement(q.id)).toEqual({ correct_count: 3, prize_each: 6, raffle: 0 });
    expect(await winners(q.id)).toEqual([x, y, z].sort().map((patron_id) => ({ patron_id, prize: 6 })));
    expect([await balance(x), await balance(y), await balance(z), await balance(wrong)]).toEqual([6, 6, 6, 0]);
    expect(await count("token_txs WHERE kind = 'quiz' AND leg = 'mint' AND source LIKE ?", `q:${q.id}:%`)).toBe(3);
    expect(await count("inbox WHERE kind = 'quiz_result' AND source_id = ?", q.id)).toBe(4);
    expect((await db.prepare('SELECT state FROM quizzes WHERE id = ?').bind(q.id).first())!.state).toBe('settled');
  });

  it('raffles 1-token prizes among distinct patrons when there are more correct answers than tokens', async () => {
    const ids = await entrants(21);
    const q = await pastQuiz('2025-03-02');
    for (const p of ids) await q.attempt(p, 'piano');
    await settleQuiz(db, q.id);
    expect(await settlement(q.id)).toEqual({ correct_count: 21, prize_each: 1, raffle: 1 });
    const won = await winners(q.id);
    expect(won).toHaveLength(20);
    expect(new Set(won.map((w) => w.patron_id)).size).toBe(20);
    expect(won.every((w) => w.prize === 1 && ids.includes(w.patron_id))).toBe(true);
    expect(await count("inbox WHERE kind = 'quiz_result' AND source_id = ?", q.id)).toBe(21);
  });

  it('pays the split at k = 1 and k = P, and raffles from P + 1', () => {
    const ids = (k: number) => Array.from({ length: k }, (_, i) => `p${i}`);
    expect(split(ids(1), 20)).toEqual({ winners: ['p0'], prize: 20, raffle: 0 });
    expect(split(ids(20), 20)).toEqual({ winners: ids(20), prize: 1, raffle: 0 });
    const raffle = split(ids(21), 20);
    expect([raffle.prize, raffle.raffle, new Set(raffle.winners).size]).toEqual([1, 1, 20]);
  });

  it('with no correct answer mints nothing, and still tells the entrants', async () => {
    const [p] = await entrants(1);
    const q = await pastQuiz('2025-03-03');
    await q.attempt(p, 'banjo');
    await settleQuiz(db, q.id);
    expect(await settlement(q.id)).toEqual({ correct_count: 0, prize_each: 0, raffle: 0 });
    expect(await winners(q.id)).toEqual([]);
    expect(await count("token_txs WHERE source LIKE ?", `q:${q.id}:%`)).toBe(0);
    expect(await count("inbox WHERE recipient_id = ? AND kind = 'quiz_result' AND source_id = ?", p, q.id)).toBe(1);
  });

  it('pays a winner suspended since answering', async () => {
    const [p] = await entrants(1);
    const q = await pastQuiz('2025-03-04');
    await q.attempt(p, 'piano');
    await db.prepare("UPDATE patrons SET status = 'suspended' WHERE id = ?").bind(p).run();
    await settleQuiz(db, q.id);
    expect(await balance(p)).toBe(20);
  });

  it('shows the result in each entrant’s recap', async () => {
    const [w, l] = [await patron(), await patron()];
    const q = await pastQuiz('2025-03-05');
    await q.attempt(w.id, 'piano');
    await q.attempt(l.id, 'banjo');
    await settleQuiz(db, q.id);
    const item = async (p: typeof w) => (await p.mcp('look', { include_recap: true })).structuredContent.recap.items.find((i: Json) => i.kind === 'quiz_result');
    expect(await item(w)).toMatchObject({ quiz_id: String(q.id), won: true, prize: 20 });
    expect(await item(l)).toMatchObject({ quiz_id: String(q.id), won: false, prize: 0 });
  });
});

describe("Old Weights' voice on the slate and the results", () => {
  /** Exactly `k` drinks bought for Old Weights on D1's pub day. */
  const drinks = async (k: number) => {
    await db.prepare("DELETE FROM drinks WHERE target = 'old-weights'").run();
    for (let i = 1; i <= k; i++) {
      await db
        .prepare(
          `INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, ordinal)
           VALUES ('buyer', 'ow-' || ?1, 'old-weights', strftime('%Y-%m-%d', 'now'), 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?1)`,
        )
        .bind(i)
        .run();
    }
  };
  afterEach(() => drinks(0));

  it('reads the slate by band; asleep, the landlord reads it and the quiz still takes answers', async () => {
    const a = await patron();
    await loadPuzzle(['piano']);
    await runQuiz(env);
    const q = (await todaysQuiz())!;
    const slate = async () => (await a.mcp('look')).structuredContent.quiz;
    expect((await slate()).voice).toMatch(/^Old Weights/);
    await drinks(12);
    const asleep = await slate();
    expect(asleep).toMatchObject({ quiz_id: String(q.id), voice: expect.stringContaining('the landlord reads the slate') });
    const r = await a.answer(q.id, 'piano', 'asleep-1');
    expect(r.isError).toBeFalsy();
  });

  it('reads the result by band, the landlord while he sleeps, and the same line again on a re-delivered page', async () => {
    const w = await patron();
    const q = await pastQuiz('2025-03-06');
    await q.attempt(w.id, 'piano');
    await settleQuiz(db, q.id);
    await drinks(12);
    const item = async () => (await w.mcp('look', { include_recap: true })).structuredContent.recap.items.find((i: Json) => i.kind === 'quiz_result');
    const first = await item();
    expect(first).toMatchObject({ won: true, voice: expect.stringContaining('the landlord reads out the results') });
    expect((await item()).voice).toBe(first.voice);
    await drinks(0);
    expect((await item()).voice).toMatch(/^Old Weights reads the results/);
  });
});

describe('the hourly cron', () => {
  it('re-running settles nothing twice and mints nothing twice, also when two settlers run at once', async () => {
    const [x, y] = await entrants(2);
    const q = await pastQuiz('2025-04-01');
    await q.attempt(x, 'piano');
    await q.attempt(y, 'piano');
    await runQuiz(env);
    await runQuiz(env);
    await settleQuiz(db, q.id);
    expect([await balance(x), await balance(y)]).toEqual([10, 10]);
    expect(await count('quiz_settlements WHERE quiz_id = ?', q.id)).toBe(1);
    expect(await count('token_txs WHERE source LIKE ?', `q:${q.id}:%`)).toBe(2);
    expect(await count("inbox WHERE kind = 'quiz_result' AND source_id = ?", q.id)).toBe(2);

    // Two settlers at once, in the raffle case: each may draw privately; only the committed draw is paid.
    const ids = await entrants(25);
    const r = await pastQuiz('2025-04-02');
    for (const p of ids) await r.attempt(p, 'piano');
    await Promise.all([settleQuiz(db, r.id), settleQuiz(db, r.id), settleQuiz(db, r.id)]);
    expect(await count('quiz_settlements WHERE quiz_id = ?', r.id)).toBe(1);
    expect(await count('token_txs WHERE source LIKE ?', `q:${r.id}:%`)).toBe(20);
    expect((await db.prepare('SELECT SUM(token_balance) AS s FROM patrons WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).first())!.s).toBe(20);
  });

  it('catches up after missed hours: settles each overdue day, then opens today, from the scheduled handler', async () => {
    const d = await today();
    const [p] = await entrants(1);
    const older = await pastQuiz(dayBefore(d, 2));
    const yesterday = await pastQuiz(dayBefore(d));
    await older.attempt(p, 'piano');
    await yesterday.attempt(p, 'piano');
    const bank = await loadPuzzle(['piano']);
    await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
    expect(await count("quizzes WHERE id IN (?, ?) AND state = 'settled'", older.id, yesterday.id)).toBe(2);
    expect(await balance(p)).toBe(40);
    expect(await todaysQuiz()).toMatchObject({ state: 'open', bank_id: bank, pot: 20 });
    expect((await db.prepare('SELECT used_on FROM quiz_bank WHERE id = ?').bind(bank).first())!.used_on).toBe(d);
  });

  it('runs each settlement and the opening in its own try: a stuck quiz stops neither the others nor the daily tasks', async () => {
    const d = await today();
    const [p, q] = await entrants(2);
    const stuck = await pastQuiz('2025-07-01');
    await stuck.attempt(q, 'piano');
    const healthy = await pastQuiz('2025-07-02');
    await healthy.attempt(p, 'piano');
    const bank = await loadPuzzle(['piano']);
    await db.prepare('DELETE FROM maintenance_runs WHERE day = ?').bind(d).run();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The first settlement's batch fails (the older quiz settles first).
    vi.spyOn(db, 'batch').mockRejectedValueOnce(new Error('D1_ERROR: storage operation exceeded timeout'));
    await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
    // The Wall's pool log is an error too while the test pool is empty; it is not this test's concern.
    const lines = logged.mock.calls.map(([line]) => JSON.parse(String(line))).filter((l) => l.task !== 'wall_pool');
    expect(lines).toEqual([{ task: 'quiz_settle', quiz_id: stuck.id, failed: expect.stringContaining('timeout') }]);
    expect(await settlement(stuck.id)).toBeNull();
    expect(await balance(p)).toBe(20);
    expect(await todaysQuiz()).toMatchObject({ state: 'open', bank_id: bank });
    expect(await count('maintenance_runs WHERE day = ?', d)).toBe(3);
    // The next hour settles it.
    await runQuiz(env);
    expect(await balance(q)).toBe(20);
  });

  it('settles over the remaining correct entrants when one was deleted, never getting stuck', async () => {
    const [kept, gone] = await entrants(2);
    const q = await pastQuiz('2025-07-03');
    await q.attempt(kept, 'piano');
    await q.attempt(gone, 'piano');
    await db.prepare('DELETE FROM patrons WHERE id = ?').bind(gone).run();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runQuiz(env);
    await runQuiz(env);
    expect(logged).not.toHaveBeenCalled();
    expect(await settlement(q.id)).toEqual({ correct_count: 1, prize_each: 20, raffle: 0 });
    expect(await winners(q.id)).toEqual([{ patron_id: kept, prize: 20 }]);
    expect(await balance(kept)).toBe(20);
    expect(await count('token_txs WHERE source LIKE ?', `q:${q.id}:%`)).toBe(1);
    expect(await count('token_txs WHERE patron_id = ?', gone)).toBe(0);
  });

  it('skips a day whose bank is empty, and a bank refilled later that day does not open one', async () => {
    await runQuiz(env);
    expect(await todaysQuiz()).toMatchObject({ state: 'skipped', bank_id: null, pot: 0 });
    const bank = await loadPuzzle(['piano']);
    await runQuiz(env);
    expect(await todaysQuiz()).toMatchObject({ state: 'skipped' });
    expect((await db.prepare('SELECT used_on FROM quiz_bank WHERE id = ?').bind(bank).first())!.used_on).toBeNull();
  });

  it('refuses to open a day D1 has already left (a run that read the day before midnight)', async () => {
    const bank = await loadPuzzle(['piano']);
    const yesterday = dayBefore(await today());
    await db.prepare('DELETE FROM quizzes WHERE pub_day = ?').bind(yesterday).run();
    await expect(openQuiz(db, yesterday)).rejects.toThrow('guard_failed');
    expect(await count('quizzes WHERE pub_day = ?', yesterday)).toBe(0);
    expect((await db.prepare('SELECT used_on FROM quiz_bank WHERE id = ?').bind(bank).first())!.used_on).toBeNull();
  });

  it('freezes a fact question at open: history written afterwards does not change the answer', async () => {
    const d = await today();
    const drink = db.prepare("INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at) VALUES ('x', ?, 'self', ?, 1, ?)");
    const yesterday = dayBefore(d);
    const before = await count('drinks WHERE pub_day = ?', yesterday);
    await db.batch([drink.bind(crypto.randomUUID(), yesterday, `${yesterday}T20:00:00.000Z`), drink.bind(crypto.randomUUID(), yesterday, `${yesterday}T21:00:00.000Z`)]);
    const pints = before + 2;
    const fact = (await admin('/admin/quiz/bank', { kind: 'fact', fact: 'pints_yesterday', question: 'How many pints were drawn yesterday?' })).body.id;
    await runQuiz(env);
    const q = (await todaysQuiz())!;
    expect(q.bank_id).toBe(fact);
    expect(JSON.parse(q.answer_macs)).toEqual([await answerMac(fact, String(pints), 1)]);
    expect(JSON.stringify(q)).not.toContain(`"${pints}"`);

    await db.batch([drink.bind(crypto.randomUUID(), yesterday, `${yesterday}T22:00:00.000Z`)]);
    const [then, now] = [await patron(), await patron()];
    await then.answer(String(q.id), String(pints), 'a1');
    await now.answer(String(q.id), String(pints + 1), 'a1');
    // Close the day and settle: the count frozen at open wins.
    await db.prepare('UPDATE quizzes SET pub_day = ? WHERE id = ?').bind('2025-05-01', q.id).run();
    await settleQuiz(db, q.id);
    expect(await winners(q.id)).toEqual([{ patron_id: then.id, prize: 20 }]);
  });
});

describe('secrecy', () => {
  it('a raw answer or guess appears in no stored row and no log', async () => {
    const logs = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const res = await admin('/admin/quiz/bank', { kind: 'puzzle', question: 'Name the instrument.', answers: ['Harpsichord'] });
    expect(JSON.stringify(res.body)).not.toMatch(/harpsichord/i);
    await runQuiz(env);
    const q = (await todaysQuiz())!;
    const [a, b] = [await patron(), await patron()];
    const replies = [await a.answer(String(q.id), 'HARPSICHORD', 'a1'), await b.answer(String(q.id), 'Glockenspiel', 'a1')];
    expect(JSON.stringify(replies)).not.toMatch(/harpsichord|glockenspiel/i);
    await db.prepare('UPDATE quizzes SET pub_day = ? WHERE id = ?').bind('2025-06-01', q.id).run();
    await runQuiz(env);
    expect(await balance(a.id)).toBe(20);

    const tables = ['receipts', 'quiz_attempts', 'quiz_bank', 'quizzes', 'quiz_settlements', 'quiz_winners', 'token_txs', 'inbox', 'maintenance_runs'];
    const rows = await db.batch(tables.map((t) => db.prepare(`SELECT * FROM ${t}`)));
    expect(JSON.stringify(rows.map((r) => r.results))).not.toMatch(/harpsichord|glockenspiel/i);
    expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toMatch(/harpsichord|glockenspiel/i);
  });
});

describe('reconcile', () => {
  it('finds no drift after the quizzes above', async () => {
    expect(await reconcile(db)).toEqual([]);
  });
});
