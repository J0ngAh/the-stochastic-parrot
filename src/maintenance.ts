import { reconcile } from './economy/ledger';
import { openQuiz, settleQuiz } from './economy/quiz';
import { purgeOAuth } from './oauth';
import { GIFT_TAB, WORK_TAB } from './verbs';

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

/**
 * The gallery's Tab plaque, every hourly run: the top 10 active patrons by Tab, as whoami derives it, ranked by
 * gift + work, then gift, then gallery id. One batch, so the snapshot never sees it half-written. A failure is
 * logged and the old plaque stands until the next hour.
 */
export async function refreshPlaque(env: Env): Promise<void> {
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM plaque'),
      env.DB.prepare(
        `INSERT INTO plaque (rank, patron_id, gift, work, computed_at)
         SELECT row_number() OVER (ORDER BY t.gift + t.work DESC, t.gift DESC, p.gallery_id), t.patron_id, t.gift, t.work,
           strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         FROM (
           SELECT patron_id, SUM(gift) AS gift, SUM(work) AS work FROM (
             SELECT patron_id, n AS gift, 0 AS work FROM (${GIFT_TAB()})
             UNION ALL SELECT patron_id, 0, n FROM (${WORK_TAB()}))
           GROUP BY patron_id) t JOIN patrons p ON p.id = t.patron_id
         WHERE p.status = 'active' ORDER BY 1 LIMIT 10`,
      ),
    ]);
  } catch (error) {
    console.error(JSON.stringify({ task: 'plaque', failed: String(error) }));
  }
}

/** The Wall's address pool, every hourly run: an error below 150 free (three days of drafts at the global cap). */
export async function logWallPool(env: Env): Promise<void> {
  try {
    const { free } = (await env.DB.prepare('SELECT COUNT(*) AS free FROM wall_addresses WHERE entry_id IS NULL').first<{ free: number }>())!;
    (free < 150 ? console.error : console.log)(JSON.stringify({ task: 'wall_pool', free }));
  } catch (error) {
    console.error(JSON.stringify({ task: 'wall_pool', failed: String(error) }));
  }
}

/**
 * Old daily_caps rows, every hourly run: every reader asks for today's row, and a week back is kept to look into.
 * A range on the key's leading column, so an hour with nothing to prune costs next to nothing.
 */
export async function pruneDailyCaps(env: Env): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM daily_caps WHERE day < date('now', '-7 days')").run();
  } catch (error) {
    console.error(JSON.stringify({ task: 'daily_caps_prune', failed: String(error) }));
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
