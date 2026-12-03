import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

// Migration 0005 rebuilds the inbox for the new kinds. These build a 0004 database in SCRATCH_DB, fill and
// prune its inbox, apply 0005, and check that the first new id lands above every acknowledged or pinned id.

const db = env.SCRATCH_DB;
const upTo4 = env.TEST_MIGRATIONS.filter((m) => m.name < '0005');

beforeEach(async () => {
  // Start from an empty database: drop everything a previous case built (sqlite_sequence rows go with their tables).
  const { results } = await db
    .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
    .all<{ type: string; name: string }>();
  for (const o of results) await db.prepare(`DROP ${o.type.toUpperCase()} IF EXISTS "${o.name}"`).run();
  await applyD1Migrations(db, upTo4);
});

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
