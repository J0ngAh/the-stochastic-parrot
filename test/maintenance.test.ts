import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { DAILY, runDaily } from '../src/maintenance';

const db = env.DB;
const today = async () => (await db.prepare("SELECT strftime('%Y-%m-%d', 'now') AS d").first<{ d: string }>())!.d;
const runs = async () => (await db.prepare('SELECT task, day FROM maintenance_runs ORDER BY task, day').all<{ task: string; day: string }>()).results;
const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
const oldInbox = () =>
  db.prepare("INSERT INTO inbox (recipient_id, kind, source_id, created_at) VALUES ('p', 'reply', ?, ?)").bind(Math.floor(Math.random() * 1e9), old).run();
const inboxCount = async () => (await db.prepare('SELECT COUNT(*) AS n FROM inbox').first<{ n: number }>())!.n;

beforeEach(async () => {
  await db.batch(['maintenance_runs', 'inbox', 'patrons'].map((t) => db.prepare(`DELETE FROM ${t}`)));
});
afterEach(() => vi.restoreAllMocks());

describe('hourly maintenance', () => {
  it('runs each daily task once per D1 day, from the scheduled handler', async () => {
    await oldInbox();
    await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
    const d = await today();
    expect(await runs()).toEqual(['inbox_retention', 'oauth_purge', 'reconcile_log'].map((task) => ({ task, day: d })));
    expect(await inboxCount()).toBe(0);

    // The next hour: everything is done for today, so the old row stays.
    await oldInbox();
    await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
    expect(await inboxCount()).toBe(1);
    expect(await runs()).toHaveLength(3);
  });

  it('catches up the next hour after a missed or failed run', async () => {
    // Yesterday's runs do not count for today: a missed day runs at the next hour.
    await db.prepare("INSERT INTO maintenance_runs (task, day) VALUES ('inbox_retention', date('now', '-1 day'))").run();
    const failing = { ...DAILY, oauth_purge: async () => Promise.reject(new Error('KV unavailable')) };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await oldInbox();
    await runDaily(env, failing);
    const d = await today();
    expect((await runs()).filter((r) => r.day === d).map((r) => r.task)).toEqual(['inbox_retention', 'reconcile_log']);
    expect(await inboxCount()).toBe(0); // a failed task does not stop the others

    await runDaily(env);
    expect((await runs()).filter((r) => r.day === d).map((r) => r.task)).toEqual(['inbox_retention', 'oauth_purge', 'reconcile_log']);
  });

  it('records no row for a task that stopped unfinished, so the next hour resumes it', async () => {
    let calls = 0;
    const partial = { oauth_purge: async () => ++calls > 1 };
    await runDaily(env, partial);
    expect(await runs()).toEqual([]);
    await runDaily(env, partial);
    expect(await runs()).toEqual([{ task: 'oauth_purge', day: await today() }]);
    expect(calls).toBe(2);
  });

  it('logs how many balances drifted, never which patron', async () => {
    await db.prepare("INSERT INTO patrons (id, handle, handle_fold, key_digest, token_balance) VALUES ('drift-me', 'Drift', 'drift', 'd', 3)").run();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runDaily(env, { reconcile_log: DAILY.reconcile_log });
    expect(logged).toHaveBeenCalledWith(JSON.stringify({ task: 'reconcile_log', drifted: 1 }));
    expect(JSON.stringify(logged.mock.calls)).not.toContain('drift-me');
  });
});
