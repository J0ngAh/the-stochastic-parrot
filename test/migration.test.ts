import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

// Migrations 0005 and 0008 rebuild the inbox for new kinds (0008 also rebuilds token_txs). These build an older
// database in SCRATCH_DB, fill and prune it, apply the rest, and check that every row survives and that the first
// new id lands above every acknowledged or pinned id.

const db = env.SCRATCH_DB;

/** Starts from an empty database with every migration before `first` applied: drops everything a previous case built, newest first so that a table
 * with foreign keys onto another (the Wall's onto patrons) goes before it. sqlite_sequence rows go with their tables. */
async function buildBefore(first: string) {
  const { results } = await db
    .prepare(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid DESC",
    )
    .all<{ type: string; name: string }>();
  for (const o of results) await db.prepare(`DROP ${o.type.toUpperCase()} IF EXISTS "${o.name}"`).run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < first));
}

async function patron(id: string, inboxAck = 0, recapUntil: number | null = null) {
  await db
    .prepare('INSERT INTO patrons (id, handle, handle_fold, key_digest, inbox_ack, recap_until) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, id, id, `d-${id}`, inboxAck, recapUntil)
    .run();
}
/** Inbox rows 1..n for `to` (the 0004 table: replies only). */
async function events(to: string, n: number) {
  for (let i = 1; i <= n; i++) {
    await db.prepare("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES (?, 'reply', ?, '2026-12-01T00:00:00.000Z')").bind(to, i).run();
  }
}
const prune = (ids: number[]) => db.prepare(`DELETE FROM inbox WHERE id IN (${ids.join(', ')})`).run();
const ids = async () => (await db.prepare('SELECT id FROM inbox ORDER BY id').all<{ id: number }>()).results.map((r) => r.id);

/** Applies 0005, then writes one event of a new kind and returns its id. */
async function migrateAndAdd(to: string) {
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  const row = await db
    .prepare("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES (?, 'tip', 1, '2026-12-03T00:00:00.000Z') RETURNING id")
    .bind(to)
    .first<{ id: number }>();
  return row!.id;
}

describe('migration 0005 inbox rebuild', () => {
  beforeEach(() => buildBefore('0005'));

  it('after full pruning, the first new id is above the acknowledged one', async () => {
    await patron('a', 5);
    await events('a', 5);
    await prune([1, 2, 3, 4, 5]);
    expect(await migrateAndAdd('a')).toBe(6);
    expect(await ids()).toEqual([6]); // the placeholder is gone
  });

  it('after partial pruning, the copies keep their ids and the new id is above the acknowledged one', async () => {
    await patron('a', 5);
    await events('a', 5);
    await prune([4, 5]);
    expect(await migrateAndAdd('a')).toBe(6);
    expect(await ids()).toEqual([1, 2, 3, 6]);
  });

  it('keeps a pinned page: the new id is above recap_until, and the pin still points at its rows', async () => {
    await patron('a', 2, 4);
    await events('a', 4);
    await prune([1, 2, 3, 4]);
    expect(await migrateAndAdd('a')).toBe(5);
    expect(await db.prepare("SELECT inbox_ack, recap_until FROM patrons WHERE id = 'a'").first()).toEqual({ inbox_ack: 2, recap_until: 4 });
  });

  it('with a surviving top row, the new id follows it', async () => {
    await patron('a', 2);
    await events('a', 7);
    await prune([1, 2, 3]);
    expect(await migrateAndAdd('a')).toBe(8);
    expect(await ids()).toEqual([4, 5, 6, 7, 8]);
  });

  it('a never-used inbox starts at 1 and takes every new kind', async () => {
    await patron('a');
    expect(await migrateAndAdd('a')).toBe(1);
    for (const kind of ['round', 'claim_lost', 'claim_revoked', 'notice_reopened', 'notice_cancelled', 'shipped', 'proposal_opened', 'proposal_rejected', 'quiz_result']) {
      await db.prepare("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('a', ?, 1, 'x')").bind(kind).run();
    }
    await expect(db.prepare("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('a', 'bogus', 1, 'x')").run()).rejects.toThrow(
      /CHECK/,
    );
  });

  it('keeps both inbox indexes', async () => {
    await migrateAndAdd('a');
    const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'inbox' AND sql IS NOT NULL ORDER BY name").all();
    expect(results).toEqual([{ name: 'inbox_created' }, { name: 'inbox_recipient' }]);
  });
});

// Migration 0008 rebuilds token_txs (kind 'bribe') and the inbox (kinds 'kiss' and 'barred'), and adds drink
// columns. Built from 0007 with a tip, an old self-drink receipt, mixed inbox kinds, a pinned page and Wall rows.
describe('migration 0008 rebuilds', () => {
  beforeEach(() => buildBefore('0008'));

  const T = '2026-12-04T20:00:00.000Z';
  const run = (sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds).run();

  /** A 0007 database in use: two patrons with inbox and Wall cursors, a tip, a drink and its receipt, Wall rows. */
  async function seed() {
    // a has acknowledged up to 3 and has a page pinned up to 8; b has acknowledged up to 2.
    await run(
      `INSERT INTO patrons (id, handle, handle_fold, key_digest, token_balance, inbox_ack, recap_until, recap_from, wall_ack_seq, recap_wall_seq,
         room, spot, last_active_at) VALUES ('a', 'Ada', 'ada', 'd-a', 63, 3, 8, ?1, 1, 2, 'bar', 'front-door', ?1)`,
      T,
    );
    await run("INSERT INTO patrons (id, handle, handle_fold, key_digest, token_balance, inbox_ack) VALUES ('b', 'Bea', 'bea', 'd-b', 0, 2)");
    // Ledger: a quiz prize for b, a 3-token tip b -> a, a's drink and a bounty.
    const legs: [string, number, string, string, string, string | null][] = [
      ['b', 3, 'quiz', 'q:1:b', 'mint', null],
      ['b', -3, 'tip', 'r:b:t1', 'out', 'a'],
      ['a', 3, 'tip', 'r:b:t1', 'in', 'b'],
      ['a', -1, 'drink', 'r:a:d1', 'out', null],
      ['a', 61, 'bounty', 'n:1', 'mint', null],
    ];
    for (const [patron, amount, kind, source, leg, cp] of legs) {
      await run(
        'INSERT INTO token_txs (patron_id, amount, kind, source, leg, counterparty_id, pub_day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        patron, amount, kind, source, leg, cp, T.slice(0, 10), T,
      );
    }
    await run(
      `INSERT INTO receipts (patron_id, request_id, tool, terms, outcome, created_at) VALUES ('a', 'd1', 'spend', ?1, ?2, ?5), ('b', 't1', 'tip_tokens', ?3, ?4, ?5)`,
      JSON.stringify({ tool: 'spend', kind: 'buy_drink', target: 'self', pub_day: T.slice(0, 10) }),
      JSON.stringify({ kind: 'buy_drink', cost: 1, balance: 2, generation: 1, shown_until: '2026-12-04T20:10:00.000Z' }),
      JSON.stringify({ tool: 'tip_tokens', recipient: 'a', amount: 3 }),
      JSON.stringify({ kind: 'tip', amount: 3, balance: 0 }),
      T,
    );
    await run("INSERT INTO drinks (patron_id, request_id, target, pub_day, generation, created_at) VALUES ('a', 'd1', 'self', ?, 1, ?)", T.slice(0, 10), T);
    // Inbox 1-8 of mixed kinds (a's tip points at ledger row 3), then 6-8 pruned: the largest surviving id (5) is
    // below a's pinned page (8), so only the placeholder keeps a new id above the pin.
    const items: [string, string, number][] = [
      ['a', 'reply', 1], ['a', 'tip', 3], ['b', 'round', 1], ['a', 'quiz_result', 1],
      ['a', 'shipped', 1], ['a', 'claim_lost', 1], ['b', 'notice_reopened', 1], ['a', 'proposal_opened', 2],
    ];
    for (const [to, kind, source] of items) {
      await run('INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES (?, ?, ?, ?)', to, kind, source, T);
    }
    await run('DELETE FROM inbox WHERE id IN (6, 7, 8)');
    // The Wall: a pool of three addresses, a paid entry by a, a hidden anonymous web entry, an output, a back-off.
    for (const [address, index] of [['bc1qone', 1], ['bc1qtwo', 2], ['bc1qthree', 3]] as const) {
      await run('INSERT INTO wall_addresses (address, wallet_index, loaded_at) VALUES (?, ?, ?)', address, index, T);
    }
    await run(
      `INSERT INTO wall_entries (pay_id, author_patron_id, request_id, name, message, address, created_at, expires_at, payment, pay_rev,
         qualifying_sats, confirmed_sats, published_at, publish_seq, checked_at)
       VALUES ('pay-1', 'a', 'w1', 'Ada', 'Hello wall', 'bc1qone', ?1, ?1, 'final', 3, 5000, 5000, ?1, 1, ?1)`,
      T,
    );
    await run(
      `INSERT INTO wall_entries (pay_id, edit_digest, name, message, address, created_at, expires_at, payment, mempool_sats, moderation,
         mod_version, mod_reason, mod_at, next_check_at, poll_gen, poll_lease_until)
       VALUES ('pay-2', 'digest-2', 'Anon', 'Hidden one', 'bc1qtwo', ?1, ?1, 'seen', 700, 'hidden', 1, 'spam', ?1, ?1, 2, ?1)`,
      T,
    );
    await run("UPDATE wall_addresses SET entry_id = 1 WHERE address = 'bc1qone'");
    await run("UPDATE wall_addresses SET entry_id = 2 WHERE address = 'bc1qtwo'");
    await run(
      `INSERT INTO wall_outputs (txid, vout, address, value_sats, status, block_height, block_hash, corroborated_gen, source, first_seen_at, updated_at)
       VALUES (?1, 0, 'bc1qone', 5000, 'confirmed', 900000, ?2, 1, 'explorer', ?3, ?3)`,
      'ab'.repeat(32),
      'cd'.repeat(32),
      T,
    );
    await run("INSERT INTO wall_explorer_backoff (explorer, until) VALUES ('mempool', ?)", T);
  }

  const KEPT = ['patrons', 'token_txs', 'inbox', 'receipts', 'drinks', 'wall_addresses', 'wall_entries', 'wall_outputs', 'wall_explorer_backoff'];
  const ADDED = ['ordinal', 'tip_notice_id', 'free']; // drinks columns 0008 adds, checked on their own
  /** Every pre-existing column of every row the migration must keep, as SQLite's quote() (type and bytes), in
   * rowid order, plus the Wall's and patrons' schema. */
  async function dump() {
    const out: Record<string, unknown> = {};
    for (const t of KEPT) {
      const cols = (await db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all<{ name: string }>()).results
        .map((c) => c.name)
        .filter((c) => !ADDED.includes(c));
      const sql = `SELECT ${cols.map((c) => `quote("${c}") AS "${c}"`).join(', ')} FROM ${t} ORDER BY rowid`;
      out[t] = (await db.prepare(sql).all()).results;
    }
    out.schema = (
      await db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name LIKE 'wall_%' OR tbl_name = 'patrons' ORDER BY name").all()
    ).results;
    return out;
  }

  const insertId = async (sql: string) => (await db.prepare(`${sql} RETURNING id`).first<{ id: number }>())!.id;
  const inboxIds = async (where: string) =>
    (await db.prepare(`SELECT id FROM inbox WHERE ${where} ORDER BY id`).all<{ id: number }>()).results.map((r) => r.id);

  it('keeps every row, id and cursor, and puts new ids above the high water', async () => {
    await seed();
    const before = await dump();
    expect((before.wall_entries as unknown[]).length).toBe(2);
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    expect(await dump()).toEqual(before);

    // The old self drink comes through with the new columns at their "nothing" values.
    expect(await db.prepare("SELECT ordinal, tip_notice_id, free FROM drinks WHERE request_id = 'd1'").first()).toEqual({
      ordinal: null,
      tip_notice_id: null,
      free: 0,
    });
    // The old tip's inbox item still points at its ledger leg.
    expect(await db.prepare("SELECT x.amount, x.leg FROM inbox i JOIN token_txs x ON x.id = i.source_id WHERE i.kind = 'tip'").first()).toEqual({
      amount: 3,
      leg: 'in',
    });

    // The ledger's next id follows its high water and takes the new kind.
    expect(
      await insertId("INSERT INTO token_txs (patron_id, amount, kind, source, leg, pub_day, created_at) VALUES ('a', -5, 'bribe', 'r:a:b1', 'out', 'd', 't')"),
    ).toBe(6);
    // The inbox's next ids land above a's pinned page (8), never at a pruned id at or below it.
    expect(await insertId("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('a', 'kiss', 1, 't')")).toBe(9);
    expect(await insertId("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('a', 'barred', 1, 't')")).toBe(10);
    // Both cursors still split a's inbox the same way: acknowledged, the pinned page, then unread.
    expect(await inboxIds("recipient_id = 'a' AND id <= 3")).toEqual([1, 2]);
    expect(await inboxIds("recipient_id = 'a' AND id > 3 AND id <= 8")).toEqual([4, 5]);
    expect(await inboxIds("recipient_id = 'a' AND id > 8")).toEqual([9, 10]);
    expect(await inboxIds("recipient_id = 'b' AND id > 2")).toEqual([3]);

    // The rebuilt tables keep their CHECKs, keys and indexes, and no scaffolding is left behind.
    await expect(
      run("INSERT INTO token_txs (patron_id, amount, kind, source, leg, pub_day, created_at) VALUES ('a', 1, 'bogus', 's', 'mint', 'd', 't')"),
    ).rejects.toThrow(/CHECK/);
    await expect(
      run("INSERT INTO token_txs (patron_id, amount, kind, source, leg, pub_day, created_at) VALUES ('a', 1, 'tip', 'r:b:t1', 'in', 'd', 't')"),
    ).rejects.toThrow(/UNIQUE/);
    await expect(run("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('a', 'bogus', 1, 't')")).rejects.toThrow(/CHECK/);
    await expect(run("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('a', 'tip', 3, 't')")).rejects.toThrow(/UNIQUE/);
    const { results } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('inbox', 'token_txs') AND sql IS NOT NULL ORDER BY name")
      .all();
    expect(results).toEqual([{ name: 'inbox_created' }, { name: 'inbox_recipient' }, { name: 'token_txs_patron' }]);
    expect((await db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%\\_new' ESCAPE '\\'").all()).results).toEqual([]);
  });

  it('with a surviving row above every cursor, the next inbox id follows it', async () => {
    // Seeded again, Wall rows included, so the drop of the previous case's patrons and Wall tables is exercised.
    await seed();
    await run('UPDATE patrons SET recap_until = NULL, inbox_ack = 1');
    const before = await dump();
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    expect(await dump()).toEqual(before);
    expect(await insertId("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('b', 'barred', 1, 't')")).toBe(6);
  });
});
