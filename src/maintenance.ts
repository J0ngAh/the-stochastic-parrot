import { reconcile } from './economy/ledger';
import { purgeOAuth } from './oauth';

// The hourly cron's daily tasks. Each runs once per D1 day: a task with no maintenance_runs row for today runs
// in its own try and records its row only on success, so a missed or failed run is caught up the next hour.
// Two overlapping runs may both run a task; every task is idempotent.

// A task that returns false is not finished: no row is recorded, so the next hour resumes it.
export type Task = (env: Env) => Promise<void | boolean>;

export const DAILY: Record<string, Task> = {
  // Its KV cursor resumes a partial sweep, the next hour.
  oauth_purge: purgeOAuth,
  // "Since your last visit" keeps 30 days.
  inbox_retention: async (env) => {
    await env.DB.prepare("DELETE FROM inbox WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')").run();
  },
  // Logs how many balances drifted from the ledger; never fixes one, never names a patron.
  reconcile_log: async (env) => {
    const drifted = (await reconcile(env.DB)).length;
    (drifted ? console.error : console.log)(JSON.stringify({ task: 'reconcile_log', drifted }));
  },
};

export async function runDaily(env: Env, tasks: Record<string, Task> = DAILY): Promise<void> {
  const day = (await env.DB.prepare("SELECT strftime('%Y-%m-%d', 'now') AS day").first<{ day: string }>())!.day;
  const done = new Set(
    (await env.DB.prepare('SELECT task FROM maintenance_runs WHERE day = ?').bind(day).all<{ task: string }>()).results.map((r) => r.task),
  );
  for (const [task, run] of Object.entries(tasks)) {
    if (done.has(task)) continue;
    try {
      if ((await run(env)) === false) continue;
      await env.DB.prepare('INSERT INTO maintenance_runs (task, day) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(task, day).run();
    } catch (error) {
      console.error(JSON.stringify({ task, failed: String(error) }));
    }
  }
}
