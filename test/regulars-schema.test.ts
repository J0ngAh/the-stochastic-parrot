import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { gate, guard } from '../src/auth';
import { mint } from '../src/economy/ledger';
import { eff } from '../src/economy/notices';
import { postJson, seedPatron } from './helpers';

// Migration 0008's statements as the regulars' moves will run them, in D1: the drinks' named ordinal cap, the
// halve, the retry claim with its guard first, the kiss cause, the lift and the whos_in list. Days in 2999 keep
// these rows apart from anything another case writes at the real date.

const db = env.DB;
const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const NOW = `strftime(${ISO}, 'now')`;
const run = (sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds).run();
const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

let n = 0;
async function patron(fields: Record<string, unknown> = {}) {
  const id = `rs${++n}-${crypto.randomUUID().slice(0, 8)}`;
  await run('INSERT INTO patrons (id, handle, handle_fold, key_digest) VALUES (?1, ?1, ?1, ?1)', id);
  for (const [k, v] of Object.entries(fields)) await run(`UPDATE patrons SET ${k} = ? WHERE id = ?`, v, id);
  return id;
}

/** A drink for `target` at `t`, its ordinal from the inner count (never a sibling alias), the tip on Temperature's 1st. */
const drink = (p: string, request: string, target: string, t: string) =>
  db
    .prepare(
      `INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, ordinal, tip_notice_id)
       SELECT ?1, ?2, ?3, substr(?4, 1, 10), 1, ?4, o.n,
         CASE WHEN ?3 = 'temperature' AND o.n = 1 THEN (SELECT f.notice_id FROM featured f JOIN notices n ON n.id = f.notice_id
           WHERE ${eff('?4', 'n.')} = 'open' AND n.hidden_at IS NULL) END
       FROM (SELECT CASE ?3
         WHEN 'old-weights' THEN (SELECT COUNT(*) FROM drinks WHERE target = 'old-weights' AND pub_day = substr(?4, 1, 10)) + 1
         WHEN 'temperature' THEN (SELECT COUNT(*) FROM drinks WHERE patron_id = ?1 AND target = 'temperature' AND pub_day = substr(?4, 1, 10)) + 1
         END AS n) o`,
    )
    .bind(p, request, target, t);
const buy = (p: string, request: string, target: string, t: string) => db.batch([drink(p, request, target, t)]);

describe('drinks: the named ordinal cap', () => {
  it("refuses Old Weights' 13th and Temperature's 11th with drinks_ordinal_cap", async () => {
    const [a, b, c] = [await patron(), await patron(), await patron()];
    const t = '2999-01-01T12:00:00.000Z';
    for (let i = 1; i <= 12; i++) await buy(i % 2 ? a : b, `ow${i}`, 'old-weights', t);
    await expect(buy(c, 'ow13', 'old-weights', t)).rejects.toThrow(/drinks_ordinal_cap/);
    expect((await db.prepare("SELECT ordinal FROM drinks WHERE target = 'old-weights' AND pub_day = '2999-01-01' ORDER BY id").all()).results).toEqual(
      Array.from({ length: 12 }, (_, i) => ({ ordinal: i + 1 })),
    );
    // A new day starts at 1 again.
    await buy(c, 'ow-next-day', 'old-weights', '2999-01-02T00:00:00.000Z');

    for (let i = 1; i <= 10; i++) await buy(a, `t${i}`, 'temperature', t);
    await expect(buy(a, 't11', 'temperature', t)).rejects.toThrow(/drinks_ordinal_cap/);
    // Counted per buyer: another patron's first is ordinal 1, and with nothing featured it records no tip.
    await buy(b, 'tb1', 'temperature', t);
    expect(await one("SELECT ordinal, tip_notice_id FROM drinks WHERE patron_id = ? AND request_id = 'tb1'", b)).toEqual({ ordinal: 1, tip_notice_id: null });
    expect(await one("SELECT ordinal FROM drinks WHERE patron_id = ? AND request_id = 'ow-next-day'", c)).toEqual({ ordinal: 1 });
  });

  it('needs an integer ordinal for a regular and NULL for self', async () => {
    const a = await patron();
    const insert = (target: string, ordinal: unknown, request = crypto.randomUUID()) =>
      run(
        "INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, ordinal) VALUES (?, ?, ?, '2999-01-03', 1, 't', ?)",
        a, request, target, ordinal,
      );
    await expect(insert('temperature', null)).rejects.toThrow(/drinks_ordinal_cap/);
    await expect(insert('old-weights', null)).rejects.toThrow(/drinks_ordinal_cap/);
    await expect(insert('old-weights', 1.5)).rejects.toThrow(/drinks_ordinal_cap/);
    await expect(insert('self', 1)).rejects.toThrow(/drinks_ordinal_cap/);
    // The inner count gives self no ordinal.
    await buy(a, 's1', 'self', '2999-01-03T00:00:00.000Z');
    expect(await one("SELECT ordinal, free FROM drinks WHERE patron_id = ? AND request_id = 's1'", a)).toEqual({ ordinal: null, free: 0 });
    await expect(run('UPDATE drinks SET free = 2 WHERE patron_id = ?', a)).rejects.toThrow(/CHECK/);
  });
});

describe('a self drink bought before 0008 replays after it', () => {
  it('stores ordinal NULL, free 0, and replays its stored outcome', async () => {
    const id = `rs-replay-${crypto.randomUUID().slice(0, 8)}`;
    const key = await seedPatron(id, `Replay ${id}`);
    await db.batch(mint(db, { patron: id, amount: 2, kind: 'quiz', source: `q:replay:${id}`, at: { sql: NOW, binds: [] } }));
    await run('UPDATE keg SET pints = 40, emptied_at = NULL WHERE id = 1');
    const pub_day = (await one<{ d: string }>("SELECT strftime('%Y-%m-%d', 'now') AS d")).d;
    const call = async () =>
      (await postJson('/api/call', { tool: 'spend', arguments: { kind: 'buy_drink', request_id: 'old', params: { target: 'self', pub_day } } }, {
        authorization: `Bearer ${key}`,
      })).body.structuredContent;
    const first = await call();
    expect(first).toMatchObject({ replayed: false, kind: 'buy_drink', cost: 1, balance: 1 });
    expect(await one("SELECT ordinal, tip_notice_id, free FROM drinks WHERE patron_id = ? AND request_id = 'old'", id)).toEqual({
      ordinal: null,
      tip_notice_id: null,
      free: 0,
    });
    expect(await call()).toEqual({ ...first, replayed: true });
  });
});

describe('the gate reads Cellar access', () => {
  it('is 0 without a cellar_access row and 1 with one', async () => {
    const id = `rs-gate-${crypto.randomUUID().slice(0, 8)}`;
    const key = await seedPatron(id, `Gate ${id}`);
    const cellar = async () => {
      const gated = await gate(db, { key });
      return 'patron' in gated ? gated.patron.cellar : gated;
    };
    expect(await cellar()).toBe(0);
    await run(`INSERT INTO cellar_access (patron_id, riddle_version, granted_at) VALUES (?, 1, ${NOW})`, id);
    expect(await cellar()).toBe(1);
  });
});

describe('barrings', () => {
  /** bribe_halve's update at the receipt's time `t`: whole milliseconds, ceil(ms / 2), at least 1. */
  const halve = (b: number, t: string) =>
    run(
      `UPDATE barrings SET barred_until = strftime(${ISO}, ?2, printf('+%.3f seconds', ((max(1, r.ms) + 1) / 2) / 1000.0)), halved_at = ?2
       FROM (SELECT CAST(round((julianday(barred_until) - julianday(?2)) * 86400000) AS INTEGER) AS ms FROM barrings WHERE id = ?1) r
       WHERE id = ?1 AND barred_until > ?2`,
      b,
      t,
    );
  const barring = async (until: string, started = '2999-01-01T00:00:00.000Z') =>
    (await one<{ id: number }>('INSERT INTO barrings (patron_id, started_at, barred_until) VALUES (?, ?, ?) RETURNING id', await patron(), started, until)).id;
  const until = async (b: number) => (await one<{ barred_until: string }>('SELECT barred_until FROM barrings WHERE id = ?', b)).barred_until;

  it('halves to T + 2 ms for 3 ms left, T + 1 ms for 1 ms, and 12 hours for 24', async () => {
    const t = '2999-01-01T10:00:00.000Z';
    const cases: [string, string][] = [
      ['2999-01-01T10:00:00.003Z', '2999-01-01T10:00:00.002Z'],
      ['2999-01-01T10:00:00.001Z', '2999-01-01T10:00:00.001Z'],
      ['2999-01-02T10:00:00.000Z', '2999-01-01T22:00:00.000Z'],
      ['2999-01-01T10:00:07.777Z', '2999-01-01T10:00:03.889Z'],
    ];
    for (const [end, halved] of cases) {
      const b = await barring(end);
      await halve(b, t);
      expect(await one('SELECT barred_until, halved_at, revision FROM barrings WHERE id = ?', b)).toEqual({ barred_until: halved, halved_at: t, revision: 1 });
    }
    // An ended barring is left alone: max(1, ms) must never revive it.
    const ended = await barring('2999-01-01T09:59:55.000Z');
    await halve(ended, t);
    expect(await one('SELECT barred_until, halved_at FROM barrings WHERE id = ?', ended)).toEqual({ barred_until: '2999-01-01T09:59:55.000Z', halved_at: null });
  });

  it('a lift in the starting millisecond satisfies the CHECK; without max() it would not', async () => {
    // A barring that starts now: the lift ends it at max(started_at, now), and bumps the revision.
    const p = await patron();
    const b = (await one<{ id: number }>(
      `INSERT INTO barrings (patron_id, started_at, barred_until) VALUES (?, ${NOW}, strftime(${ISO}, 'now', '+24 hours')) RETURNING id`,
      p,
    )).id;
    const lift = (id: number, revision: number) =>
      db.batch([
        guard(db, `barrings WHERE id = ? AND revision = ? AND barred_until > ${NOW}`, id, revision),
        db.prepare(`UPDATE barrings SET barred_until = max(started_at, ${NOW}), revision = revision + 1 WHERE id = ? AND revision = ?`).bind(id, revision),
      ]);
    await lift(b, 1);
    const row = await one<{ started_at: string; barred_until: string; revision: number }>('SELECT started_at, barred_until, revision FROM barrings WHERE id = ?', b);
    expect(row.revision).toBe(2);
    expect(row.barred_until >= row.started_at).toBe(true);
    await expect(lift(b, 2)).rejects.toThrow(/guard_failed/); // already ended

    // D1's now still inside the starting millisecond (a start ahead of now stands in for it): the end equals the start.
    const start = '2999-03-01T00:00:00.000Z';
    const same = await barring('2999-03-02T00:00:00.000Z', start);
    await expect(run(`UPDATE barrings SET barred_until = ${NOW} WHERE id = ?`, same)).rejects.toThrow(/CHECK/);
    await lift(same, 1);
    expect(await until(same)).toBe(start);
  });

  it("inserts the kiss cause only for the buyer's 10th drink for Temperature, once", async () => {
    const p = await patron();
    const t = '2999-01-05T12:00:00.000Z';
    const at = (target: string, ordinal: number, request: string) =>
      run(
        "INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at, ordinal) VALUES (?, ?, ?, '2999-01-05', 1, ?, ?)",
        p, request, target, t, ordinal,
      );
    await at('temperature', 9, 'r9');
    await at('temperature', 10, 'r10');
    await at('old-weights', 10, 'ow10');
    const cause = (request: string) =>
      run(
        `INSERT INTO barring_causes (cause, patron_id, hours, reason, created_at)
         SELECT 'kiss:' || d.id, ?1, 24, NULL, ?3 FROM drinks d
         WHERE d.patron_id = ?1 AND d.request_id = ?2 AND d.target = 'temperature' AND d.ordinal = 10`,
        p, request, t,
      );
    expect((await cause('r9')).meta.changes).toBe(0);
    expect((await cause('ow10')).meta.changes).toBe(0);
    expect((await cause('r10')).meta.changes).toBe(1);
    const kiss = await one<{ id: number }>("SELECT id FROM drinks WHERE patron_id = ? AND request_id = 'r10'", p);
    expect((await db.prepare('SELECT cause, hours, reason FROM barring_causes WHERE patron_id = ?').bind(p).all()).results).toEqual([
      { cause: `kiss:${kiss.id}`, hours: 24, reason: null },
    ]);
    await expect(cause('r10')).rejects.toThrow(/UNIQUE/); // a replayed kiss cannot bar twice
  });
});

describe('reply slots: the retry claim', () => {
  it('leads with its guard, so a second claimant of the same gen aborts', async () => {
    const visitor = await patron({ room: 'bar', spot: 'front-door' });
    await run(`UPDATE patrons SET last_active_at = ${NOW} WHERE id = ?`, visitor);
    const s = (await one<{ id: number }>(
      `INSERT INTO messages (patron_id, room, text, client_message_id, created_at) VALUES (?, 'bar', 'evening, Polly', 'c1', ${NOW}) RETURNING id`,
      visitor,
    )).id;
    // Attempt 1's lease ran out a second ago.
    await run(
      `INSERT INTO reply_slots (source_message_id, speaker_id, regular, room, source_at, reserved_at, hour, day, lease_until)
       SELECT m.id, m.patron_id, 'polly', m.room, m.created_at, t, substr(t, 1, 13), substr(t, 1, 10), strftime(${ISO}, 'now', '-1 seconds')
       FROM messages m, (SELECT ${NOW} AS t) WHERE m.id = ?`,
      s,
    );
    // Eligible at X = the claim's new lease less 30 s: visible, not a regular's, under 5 minutes old, an active
    // visitor in the room, and (for Old Weights) awake on the source's day and on X's day.
    const x = `(SELECT strftime(${ISO}, lease_until, '-30 seconds') FROM reply_slots WHERE source_message_id = s.source_message_id)`;
    const awake = (day: string) => `(SELECT COUNT(*) FROM drinks WHERE target = 'old-weights' AND pub_day = ${day}) < 12`;
    const eligible = `reply_slots s JOIN messages m ON m.id = s.source_message_id
      WHERE s.source_message_id = ? AND m.hidden_at IS NULL AND m.patron_id NOT LIKE 'house:%'
        AND s.source_at > strftime(${ISO}, ${x}, '-5 minutes')
        AND EXISTS (SELECT 1 FROM patrons WHERE room = s.room AND status = 'active' AND last_active_at >= strftime(${ISO}, ${x}, '-5 minutes'))
        AND (s.regular <> 'old-weights' OR (${awake('substr(s.source_at, 1, 10)')} AND ${awake(`substr(${x}, 1, 10)`)}))`;
    const claim = (gen: number) =>
      db.batch([
        guard(db, `reply_slots WHERE source_message_id = ? AND state = 'reserved' AND gen = ? AND attempts = 1 AND lease_until <= ${NOW}`, s, gen),
        db
          .prepare(
            `UPDATE reply_slots SET gen = gen + 1, attempts = 2, lease_until = strftime(${ISO}, 'now', '+30 seconds')
             WHERE source_message_id = ? AND state = 'reserved' AND gen = ? AND attempts = 1`,
          )
          .bind(s, gen),
        guard(db, eligible, s),
      ]);
    const slot = () => one('SELECT gen, attempts, lease_until FROM reply_slots WHERE source_message_id = ?', s);

    // Both preselected gen 1; serialised, the first wins and the second's leading guard aborts its whole batch.
    await claim(1);
    const won = await slot();
    expect(won).toMatchObject({ gen: 2, attempts: 2 });
    await expect(claim(1)).rejects.toThrow(/guard_failed/);
    expect(await slot()).toEqual(won);
  });
});

describe('bribe_whos_in: the frozen visitor list', () => {
  it('is a real JSON array with the buyer first, even where the cutoff would drop it', async () => {
    const day = '2999-02-01';
    const t = `${day}T23:00:00.000Z`;
    // The buyer's last call is the day's earliest; 200 others called later, so by time it ranks 201st.
    const buyer = await patron({ last_active_at: `${day}T00:00:00.001Z` });
    await run(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 200)
       INSERT INTO patrons (id, handle, handle_fold, key_digest, last_active_at)
       SELECT 'wi' || i, 'wi' || i, 'wi' || i, 'wi' || i, printf('${day}T%02d:%02d:00.000Z', 1 + i / 60, i % 60) FROM k`,
    );
    await patron({ last_active_at: `${day}T22:00:00.000Z`, status: 'suspended' });
    await patron({ last_active_at: '2999-01-31T23:59:59.999Z' }); // yesterday
    const outcome = (order: string) =>
      one<{ o: string; ty: string }>(
        `SELECT o, json_type(o, '$.ids') AS ty FROM (SELECT json_object('kind', 'bribe_whos_in', 'cost', 2, 'balance', 7, 'day', ?2, 'cutoff', ?3,
           'ids', json(COALESCE((SELECT json_group_array(gallery_id)
             FROM (SELECT gallery_id FROM patrons WHERE (last_active_at >= ?2 || 'T00:00:00.000Z' OR id = ?1) AND status = 'active'
                   ORDER BY ${order} LIMIT 200)), '[]'))) AS o)`,
        buyer,
        day,
        t,
      );

    const got = await outcome('(id = ?1) DESC, last_active_at DESC, gallery_id');
    expect(got.ty).toBe('array');
    const parsed = JSON.parse(got.o);
    const gallery = (await one<{ g: string }>('SELECT gallery_id AS g FROM patrons WHERE id = ?', buyer)).g;
    expect(parsed).toMatchObject({ kind: 'bribe_whos_in', cost: 2, balance: 7, day, cutoff: t });
    expect(parsed.ids).toHaveLength(200);
    expect(parsed.ids[0]).toBe(gallery);
    expect(new Set(parsed.ids).size).toBe(200);
    const newest = (await one<{ g: string }>("SELECT gallery_id AS g FROM patrons WHERE id = 'wi200'")).g;
    expect(parsed.ids[1]).toBe(newest);

    // Control: by time alone the buyer falls off at 201.
    expect(JSON.parse((await outcome('last_active_at DESC, gallery_id')).o).ids).not.toContain(gallery);
  });
});
