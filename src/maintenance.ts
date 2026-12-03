import { reconcile } from './economy/ledger';
import { openQuiz, settleQuiz } from './economy/quiz';
import { purgeOAuth } from './oauth';

const today = async (env: Env) => (await env.DB.prepare("SELECT strftime('%Y-%m-%d', 'now') AS day").first<{ day: string }>())!.day;

/**
 * The quiz, first in every hourly run: settle each open quiz whose pub day has closed, then open (or skip) today's,
 * each in its own try and keyed by its own row (quiz_settlements, quizzes.pub_day), so a re-run does nothing twice
 * and a failed or missed hour is caught up by the next.
 */
export async function runQuiz(env: Env): Promise<void> {
  try {
    const day = await today(env);
    const overdue = await env.DB.prepare("SELECT id FROM quizzes WHERE state = 'open' AND pub_day < ? ORDER BY pub_day").bind(day).all<{ id: number }>();
    for (const { id } of overdue.results) {
      try {
        await settleQuiz(env.DB, id);
      } catch (error) {
        console.error(JSON.stringify({ task: 'quiz_settle', quiz_id: id, failed: String(error) }));
      }
    }
    try {
      await openQuiz(env.DB, day);
    } catch (error) {
      console.error(JSON.stringify({ task: 'quiz_open', day, failed: String(error) }));
    }
  } catch (error) {
    console.error(JSON.stringify({ task: 'quiz', failed: String(error) }));
  }
}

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
  const day = await today(env);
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
