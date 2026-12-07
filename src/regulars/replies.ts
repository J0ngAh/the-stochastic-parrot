import { env } from 'cloudflare:workers';
import { guard, isGuardFailure, underDailyCap } from '../auth';
import { normaliseText, screen } from '../screen';
import { band } from '../verbs';
import { HOUSE_SPOTS, REGULAR_NAMES, REGULARS, ROOMS as WORLD_ROOMS, type RegularId } from '../world';
import { type Speak, type SpeakInput, workersAi } from './model';
import { persona, type Speaker } from './personas';

// The regulars' model replies. A visitor's new line may earn one reply slot, keyed on the message and reserved in
// its own batch after `say` (never inside it, so a full hour cannot refuse a say). Slots are counted per UTC hour
// and day from their own D1 time, at most 2 per speaker an hour. Each attempt holds a generation and a 30 s lease;
// publish needs both, so a late attempt can neither post nor drop a slot a retry has taken over. A model error is
// not a transition: the attempt does not publish, its lease runs out, the minute cron retries once (the claim's
// guard leads its batch, so of two runs only one wins) and then expires it. Model calls are capped by D1 permits,
// 192 a day and 4 a cron run. Every time here is D1's; tests pin it with `at`.

const ISO = "'%Y-%m-%dT%H:%M:%fZ'";
const PER_HOUR = 4;
const PER_DAY = 96;
const PER_SPEAKER = 2;
const CALLS_A_DAY = 192;
const PER_RUN = 4;
const TIMEOUT = 20_000;
const MAX_REPLY = 280;
const CONTEXT = 10;
/** The third cron trigger in wrangler.jsonc: it runs only the reply sweep. */
export const REPLY_CRON = '* * * * *';

let injected: Speak | null = null;
/** Tests only: answer with a fake model. Production leaves this unset and speaks through Workers AI. */
export const useSpeak = (speak: Speak | null) => {
  injected = speak;
};
// The off switch: with no REPLY_MODEL nothing is reserved, swept or called.
const model = (): Speak | null => (env.REPLY_MODEL ? (injected ?? workersAi(env.AI, env.REPLY_MODEL)) : null);

/** D1's now as SQL, or a pinned time (tests only, so checked to be a plain ISO time before it is inlined). */
function when(at: string | null): string {
  if (at === null) return `strftime(${ISO}, 'now')`;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)) throw new Error('at must be an ISO time');
  return `'${at}'`;
}

export type Slot = { source: number; regular: Speaker; gen: number };

// Rooms where someone answers an unprompted line (Tiny never chats).
const ROOMS = [...new Set(HOUSE_SPOTS.filter((h) => h.regular !== 'tiny').map((h) => `'${h.room}'`))].join(', ');
const awake = (day: string) => `(SELECT COUNT(*) FROM drinks WHERE target = 'old-weights' AND pub_day = ${day}) < 12`;
const ASLEEP = (x: string) => `(s.regular = 'old-weights' AND NOT (${awake('substr(s.source_at, 1, 10)')} AND ${awake(`substr(${x}, 1, 10)`)}))`;
/**
 * The slot aliased s (source ?1) may still be answered at time X: its source is visible, a visitor's and under
 * 5 minutes old; an active visitor stands in its room; Old Weights is awake on the source's day and on X's. The
 * reservation, the retry claim and publish each check it at their own time.
 */
const ELIGIBLE = (x: string) => `reply_slots s JOIN messages m ON m.id = s.source_message_id
  WHERE s.source_message_id = ?1 AND m.hidden_at IS NULL AND m.patron_id NOT LIKE 'house:%'
    AND s.source_at > strftime(${ISO}, ${x}, '-5 minutes')
    AND EXISTS (SELECT 1 FROM patrons WHERE room = s.room AND status = 'active' AND last_active_at >= strftime(${ISO}, ${x}, '-5 minutes'))
    AND NOT ${ASLEEP(x)}`;
// The reply message, by its deterministic key, and its time (publish's T').
const REPLY = `(SELECT id FROM messages WHERE patron_id = 'house:' || s.regular AND client_message_id = 'reply:' || s.source_message_id)`;
const REPLY_AT = REPLY.replace('SELECT id', 'SELECT created_at');
const isUnique = (error: unknown) => String(error).includes('UNIQUE constraint failed');

/** A reason the slot can never be answered (hidden source, Old Weights asleep), or null. */
async function lasting(db: D1Database, source: number, t: string): Promise<'hidden' | 'asleep' | null> {
  const r = await db
    .prepare(`SELECT m.hidden_at IS NOT NULL AS hidden, ${ASLEEP(t)} AS asleep FROM reply_slots s JOIN messages m ON m.id = s.source_message_id WHERE s.source_message_id = ?`)
    .bind(source)
    .first<{ hidden: number; asleep: number }>();
  return r?.hidden ? 'hidden' : r?.asleep ? 'asleep' : null;
}

// What picking a regular needs about a source message.
const SOURCE = (t: string) => `SELECT m.id, m.patron_id, m.room, m.text, r.patron_id AS to_patron,
    (SELECT COUNT(*) FROM drinks WHERE target = 'old-weights' AND pub_day = substr(m.created_at, 1, 10)) AS ow_then,
    (SELECT COUNT(*) FROM drinks WHERE target = 'old-weights' AND pub_day = substr(${t}, 1, 10)) AS ow_now,
    (SELECT json_group_object(regular, last) FROM (
      SELECT regular, max(reserved_at) AS last FROM reply_slots WHERE room = m.room GROUP BY regular)) AS last
  FROM messages m LEFT JOIN messages r ON r.id = m.reply_to_message_id`;
export type Source = { id: number; patron_id: string; room: string; text: string; to_patron: string | null; ow_then: number; ow_now: number; last: string | null };

const NAMED = /\b(polly|old\s+weights|shoggoth|temperature|tiny)\b/i;
/** The regular a line names first (whole word, any case), if any. */
export function named(text: string): RegularId | null {
  const name = NAMED.exec(text)?.[1].toLowerCase();
  return !name ? null : name.endsWith('weights') ? 'old-weights' : (name as RegularId);
}

/**
 * Who answers (no model): the regular replied to, else the first one named, else the awake regular of the room
 * that answers unprompted (not the Shoggoth, never Tiny) whose last slot there is oldest, never-replied first. The
 * one chosen must be in the room, not Tiny, and awake on the message's day and today; otherwise nobody answers.
 */
export function pick(src: Source): Speaker | null {
  const here = HOUSE_SPOTS.filter((h) => h.room === src.room).map((h) => h.regular);
  const up = (r: RegularId) => r !== 'old-weights' || (src.ow_then < 12 && src.ow_now < 12);
  const asked = src.to_patron?.startsWith('house:') ? (src.to_patron.slice(6) as RegularId) : named(src.text);
  if (asked) return asked !== 'tiny' && here.includes(asked) && up(asked) ? asked : null;
  const last: Record<string, string> = JSON.parse(src.last ?? '{}');
  const since = (r: RegularId) => last[r] ?? '';
  // Array sort is stable, so REGULARS order breaks ties.
  const pool = REGULARS.filter((r) => r !== 'tiny' && r !== 'shoggoth' && here.includes(r) && up(r));
  return (pool.sort((a, b) => (since(a) < since(b) ? -1 : since(a) > since(b) ? 1 : 0))[0] as Speaker | undefined) ?? null;
}

/** Reserves a slot for `source` and `regular` at D1's now (or `at`). False when refused, which stores nothing. */
export async function reserve(db: D1Database, source: number, regular: Speaker, at: string | null = null): Promise<boolean> {
  const t = when(at);
  const count = (where: string, cap: number) =>
    guard(db, `reply_slots s WHERE s.source_message_id = ?1 AND (SELECT COUNT(*) FROM reply_slots WHERE ${where}) <= ${cap}`, source);
  try {
    await db.batch([
      // The keyed insert pins T; a second reservation of the message trips the primary key.
      db
        .prepare(
          `INSERT INTO reply_slots (source_message_id, speaker_id, regular, room, source_at, reserved_at, hour, day, lease_until)
           SELECT m.id, m.patron_id, ?2, m.room, m.created_at, t, substr(t, 1, 13), substr(t, 1, 10), strftime(${ISO}, t, '+30 seconds')
           FROM messages m, (SELECT ${t} AS t) WHERE m.id = ?1`,
        )
        .bind(source, regular),
      guard(db, ELIGIBLE('s.reserved_at'), source),
      // Each count includes the new row.
      count('hour = s.hour', PER_HOUR),
      count('day = s.day', PER_DAY),
      count('speaker_id = s.speaker_id AND hour = s.hour', PER_SPEAKER),
    ]);
    return true;
  } catch (error) {
    if (isUnique(error)) return false;
    if (!isGuardFailure(error)) throw error;
    // Which limit refused it, for the logs; never the text.
    const full = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM reply_slots WHERE day = substr(t, 1, 10)) >= ${PER_DAY} AS day,
           (SELECT COUNT(*) FROM reply_slots WHERE hour = substr(t, 1, 13)) >= ${PER_HOUR} AS hour,
           (SELECT COUNT(*) FROM reply_slots WHERE hour = substr(t, 1, 13) AND speaker_id = (SELECT patron_id FROM messages WHERE id = ?)) >= ${PER_SPEAKER} AS speaker
         FROM (SELECT ${t} AS t)`,
      )
      .bind(source)
      .first<Record<'day' | 'hour' | 'speaker', number>>();
    const refused = (['day', 'hour', 'speaker'] as const).find((k) => full?.[k]) ?? 'ineligible';
    console.log(JSON.stringify({ task: 'reply_reserve', refused }));
    return false;
  }
}

/** The cron's retry claim: gen + 1, attempt 2, a new lease. Its guard leads, so of two claimants only one wins. */
export async function claim(db: D1Database, slot: Slot, at: string | null = null): Promise<boolean> {
  const t = when(at);
  const mine = `source_message_id = ?1 AND state = 'reserved' AND gen = ?2 AND attempts = 1`;
  try {
    await db.batch([
      guard(db, `reply_slots WHERE ${mine} AND lease_until <= ${t}`, slot.source, slot.gen),
      db.prepare(`UPDATE reply_slots SET gen = gen + 1, attempts = 2, lease_until = strftime(${ISO}, ${t}, '+30 seconds') WHERE ${mine}`).bind(slot.source, slot.gen),
      guard(db, ELIGIBLE(`strftime(${ISO}, s.lease_until, '-30 seconds')`), slot.source),
    ]);
    return true;
  } catch (error) {
    if (!isGuardFailure(error)) throw error;
    // A hidden source or a sleeping Old Weights cannot recover: drop it, fenced on this gen and the lapsed lease. An
    // empty room may fill again while the source is under 5 minutes old, so that slot waits (or expires).
    const reason = await lasting(db, slot.source, t);
    if (reason) {
      await db
        .prepare(`UPDATE reply_slots SET state = 'dropped', drop_reason = ?3, finished_at = ${t} WHERE ${mine} AND lease_until <= ${t}`)
        .bind(slot.source, slot.gen, reason)
        .run();
    }
    return false;
  }
}

/** Ends an attempt that has a lasting reason not to publish: a no-op unless this gen still holds a live lease. */
export async function drop(db: D1Database, slot: Slot, reason: 'hidden' | 'asleep' | 'screened' | 'empty', at: string | null = null) {
  const t = when(at);
  const res = await db
    .prepare(
      `UPDATE reply_slots SET state = 'dropped', drop_reason = ?3, finished_at = ${t}
       WHERE source_message_id = ?1 AND state = 'reserved' AND gen = ?2 AND lease_until > ${t}`,
    )
    .bind(slot.source, slot.gen, reason)
    .run();
  return res.meta.changes > 0;
}

/** Posts the reply once (the message key 'reply:<source>' makes a second impossible), with the speaker's inbox item. */
export async function publish(db: D1Database, slot: Slot, text: string, at: string | null = null): Promise<'posted' | 'dropped' | 'refused'> {
  const t = when(at);
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO messages (patron_id, room, text, client_message_id, reply_to_message_id, created_at)
           SELECT 'house:' || s.regular, s.room, ?2, 'reply:' || s.source_message_id, s.source_message_id, ${t}
           FROM reply_slots s WHERE s.source_message_id = ?1`,
        )
        .bind(slot.source, text),
      guard(db, `reply_slots s WHERE s.source_message_id = ?1 AND s.state = 'reserved' AND s.gen = ?2 AND s.lease_until > ${REPLY_AT}`, slot.source, slot.gen),
      guard(db, ELIGIBLE(REPLY_AT), slot.source),
      db
        .prepare(
          `INSERT INTO inbox (recipient_id, kind, source_id, created_at)
           SELECT src.patron_id, 'reply', r.id, r.created_at FROM messages r JOIN messages src ON src.id = r.reply_to_message_id
           WHERE r.patron_id = 'house:' || ?2 AND r.client_message_id = 'reply:' || CAST(?1 AS INTEGER)
           ON CONFLICT DO NOTHING`,
        )
        .bind(slot.source, slot.regular),
      db.prepare(`UPDATE reply_slots AS s SET state = 'posted', reply_message_id = ${REPLY}, finished_at = ${REPLY_AT} WHERE source_message_id = ?`).bind(slot.source),
    ]);
    return 'posted';
  } catch (error) {
    if (isGuardFailure(error)) {
      // This attempt no longer owns the slot, or nobody can hear it now. Only a lasting reason drops it.
      const reason = await lasting(db, slot.source, t);
      return reason && (await drop(db, slot, reason, at)) ? 'dropped' : 'refused';
    }
    // A second publish for the source, or a lost response: the slot says whether the reply went out.
    const s = await db.prepare('SELECT state FROM reply_slots WHERE source_message_id = ?').bind(slot.source).first<{ state: string }>();
    if (s?.state === 'posted') return 'posted';
    throw error;
  }
}

/** The model's own sampling maximum: any finite number >= 0 (0 included), else no cap. */
export const capOf = (v: string | undefined) => {
  const n = v === undefined || v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : Infinity;
};

/** Temperature's sampling value: 0.2 at opening (00:00 UTC), rising to 1.4 at last orders (23:00), then capped. */
export function sampling(now: string, cap = capOf(env.REPLY_TEMPERATURE_CAP)): number {
  const minutes = Number(now.slice(11, 13)) * 60 + Number(now.slice(14, 16));
  return Math.min(cap, 1.4, 0.2 + (1.2 * minutes) / (23 * 60));
}

/** The other regulars' sampling temperature, as the bake-off ran every call. */
const OTHERS_TEMPERATURE = 0.9;

/**
 * The model's input: the persona as the system turn; then SERVER FACTS (the room, Temperature's clock, Old Weights'
 * band) and the room's last visible lines up to the source as JSON `untrusted_patron_data`, speakers labelled
 * generically (no handles). Nothing else reaches a prompt. Null once the source is no longer visible or Old Weights
 * has fallen asleep.
 */
export async function prompt(db: D1Database, slot: Slot): Promise<SpeakInput | null> {
  const [lines, house] = await db.batch<{ id: number; patron_id: string; text: string; ow: number; at: string; room: string }>([
    db
      .prepare(
        `SELECT m.id, m.patron_id, m.text FROM messages m LEFT JOIN patrons p ON p.id = m.patron_id
         WHERE m.room = (SELECT room FROM reply_slots WHERE source_message_id = ?1) AND m.id <= ?1 AND m.hidden_at IS NULL
           AND (p.id IS NOT NULL OR m.patron_id LIKE 'house:%')
         ORDER BY m.id DESC LIMIT ${CONTEXT}`,
      )
      .bind(slot.source),
    db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM drinks WHERE target = 'old-weights' AND pub_day = strftime('%Y-%m-%d', 'now')) AS ow, s.source_at AS at, s.room
         FROM reply_slots s WHERE s.source_message_id = ?1`,
      )
      .bind(slot.source),
  ]);
  const rows = lines.results.reverse();
  const h = house.results[0];
  // Asleep since the reservation: no call (publish would refuse it); the retry claim drops the slot.
  if (rows.at(-1)?.id !== slot.source || !h || (slot.regular === 'old-weights' && band(h.ow) === 'asleep')) return null;
  const visitors = new Map<string, string>();
  const from = (id: string) => {
    if (id === `house:${slot.regular}`) return 'you';
    if (id.startsWith('house:')) return REGULAR_NAMES[id.slice(6) as RegularId];
    if (!visitors.has(id)) visitors.set(id, `patron ${visitors.size + 1}`);
    return visitors.get(id)!;
  };
  const said = rows.map((r) => ({ handle: from(r.patron_id), text: r.text }));
  const message_to_you = said.pop()!;
  const untrusted = { untrusted_patron_data: { ...(said.length ? { recent_in_room: said } : {}), message_to_you } };
  // Her clock is the line she answers, so a retry samples as the first attempt did.
  const temperature = slot.regular === 'temperature' ? sampling(h.at) : OTHERS_TEMPERATURE;
  const facts = [`Room: ${WORLD_ROOMS.find((r) => r.id === h.room)?.name ?? h.room}.`];
  if (slot.regular === 'temperature') facts.push(`Pub clock: ${h.at.slice(11, 16)} UTC, so your temperature is ${Number(temperature.toFixed(2))}.`);
  if (slot.regular === 'old-weights')
    facts.push(`Old Weights is ${band(h.ow)}: ${h.ow ? `${h.ow} drink${h.ow === 1 ? '' : 's'} bought for him today` : 'nobody has bought him a drink today'}.`);
  return {
    messages: [
      { role: 'system', content: persona(slot.regular) },
      { role: 'user', content: `SERVER FACTS (true):\n${facts.map((f) => '- ' + f).join('\n')}\n\n${JSON.stringify(untrusted, null, 2)}` },
    ],
    max_completion_tokens: 96,
    temperature,
    top_p: 0.95,
    chat_template_kwargs: { enable_thinking: false },
  };
}

/** The model's words as a line: normalised, cut to 280 code points at a word boundary, and screened like a say. */
export function bound(raw: string): { text: string } | { drop: 'screened' | 'empty' } {
  const full = normaliseText(raw);
  const points = [...full];
  let text = full;
  if (points.length > MAX_REPLY) {
    const head = points.slice(0, MAX_REPLY).join('');
    const cut = /\s/.test(points[MAX_REPLY]) ? -1 : head.search(/\s\S*$/);
    text = (cut > 0 ? head.slice(0, cut) : head).trim();
  }
  if (!text) return { drop: 'empty' };
  // Joiners stay in the text but must not split a key past the screen; the uncut text is screened too.
  const bare = (s: string) => s.replace(/[\u200C\u200D]/g, '');
  return screen({ text: bare(text), full: bare(full) }) ? { drop: 'screened' } : { text };
}

/** One model call under the hard timeout, then publish or a fenced drop. A failure just lets the lease run out. */
async function deliver(db: D1Database, slot: Slot, input: SpeakInput, speak: Speak, at: string | null) {
  let raw: string;
  try {
    const signal = AbortSignal.timeout(TIMEOUT);
    const timedOut = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    raw = await Promise.race([speak(input, signal), timedOut]);
  } catch (error) {
    console.error(JSON.stringify({ task: 'reply_model', source: slot.source, gen: slot.gen, failed: error instanceof Error ? error.name : 'error' }));
    return;
  }
  const out = bound(raw);
  if ('drop' in out) await drop(db, slot, out.drop, at);
  else await publish(db, slot, out.text, at);
}

/** After a new say commits (in waitUntil): pick a regular, reserve, make attempt 1. Never rejects. */
export async function replyTo(source: number): Promise<void> {
  const speak = model();
  if (!speak) return;
  try {
    const db = env.DB;
    const src = await db.prepare(`${SOURCE(when(null))} WHERE m.id = ?`).bind(source).first<Source>();
    const regular = src && !src.patron_id.startsWith('house:') ? pick(src) : null;
    if (!regular) return;
    // With the day's permits gone, reserve nothing only to die: a slot would spend the hour's and the speaker's.
    const used = await db.prepare("SELECT n FROM daily_caps WHERE day = date('now') AND kind = 'reply_calls'").first<{ n: number }>();
    if ((used?.n ?? 0) >= CALLS_A_DAY || !(await reserve(db, source, regular))) return;
    const slot = { source, regular, gen: 1 };
    const input = await prompt(db, slot);
    if (input && (await underDailyCap(db, 'reply_calls', CALLS_A_DAY))) await deliver(db, slot, input, speak, null);
  } catch (error) {
    console.error(JSON.stringify({ task: 'reply', source, failed: String(error) }));
  }
}

/**
 * The minute cron: expire what can no longer be answered, claim each overdue attempt 1 for its retry, then
 * reserve missed messages, sharing one allowance of 4 calls and the day's permits. One D1 read when idle.
 */
export async function runReplies(at: string | null = null): Promise<void> {
  const speak = model();
  if (!speak) return;
  const db = env.DB;
  const t = when(at);
  try {
    const missed = `FROM messages m WHERE m.created_at > strftime(${ISO}, ${t}, '-5 minutes') AND m.hidden_at IS NULL
      AND m.patron_id NOT LIKE 'house:%' AND m.room IN (${ROOMS}) AND NOT EXISTS (SELECT 1 FROM reply_slots WHERE source_message_id = m.id)`;
    const due = await db
      .prepare(`SELECT EXISTS (SELECT 1 FROM reply_slots WHERE state = 'reserved' AND lease_until <= ${t}) AS slots, EXISTS (SELECT 1 ${missed}) AS missed`)
      .first<{ slots: number; missed: number }>();
    if (!due?.slots && !due?.missed) return;

    const [, retries, sources, used] = await db.batch<Record<string, unknown>>([
      // Expire on the same source_at window the retry uses, so nothing is stranded between them.
      db.prepare(
        `UPDATE reply_slots SET state = 'dropped', drop_reason = 'expired', finished_at = ${t}
         WHERE state = 'reserved' AND lease_until <= ${t} AND (attempts = 2 OR source_at <= strftime(${ISO}, ${t}, '-5 minutes'))`,
      ),
      db.prepare(`SELECT source_message_id AS source, regular, gen FROM reply_slots WHERE state = 'reserved' AND attempts = 1 AND lease_until <= ${t} ORDER BY source_message_id`),
      // Filtered before the limit: an active visitor in the room and a speaker under its hourly share.
      db.prepare(
        `${SOURCE(t)} WHERE m.id IN (SELECT m.id ${missed}
           AND EXISTS (SELECT 1 FROM patrons WHERE room = m.room AND status = 'active' AND last_active_at >= strftime(${ISO}, ${t}, '-5 minutes'))
           AND (SELECT COUNT(*) FROM reply_slots WHERE speaker_id = m.patron_id AND hour = substr(${t}, 1, 13)) < ${PER_SPEAKER})
         ORDER BY m.id`,
      ),
      db.prepare(
        `SELECT COALESCE((SELECT n FROM daily_caps WHERE day = date('now') AND kind = 'reply_calls'), 0) AS calls,
           (SELECT COUNT(*) FROM reply_slots WHERE hour = substr(${t}, 1, 13)) AS hour`,
      ),
    ]);
    const { calls, hour } = used.results[0] as { calls: number; hour: number };
    // With the day's permits gone, nothing is claimed or reserved only to die.
    const allowance = Math.min(PER_RUN, CALLS_A_DAY - calls);
    // Each item in its own try: one failure must not cost the others their call.
    const own = async <R>(source: number, step: () => Promise<R>): Promise<R | null> => {
      try {
        return await step();
      } catch (error) {
        console.error(JSON.stringify({ task: 'replies', source, failed: String(error) }));
        return null;
      }
    };
    const work: Slot[] = [];
    for (const r of retries.results as Slot[]) {
      if (work.length >= allowance) break;
      if (await own(r.source, () => claim(db, r, at))) work.push({ ...r, gen: r.gen + 1 });
    }
    let free = PER_HOUR - hour;
    // Each source's recency was read before this loop: count this run's reservations too, later than any stored
    // one and in order, so several lines in one room go round the regulars rather than all to the first.
    const taken = new Map<string, Record<string, string>>();
    for (const src of sources.results as Source[]) {
      if (work.length >= allowance || free <= 0) break;
      const mine = taken.get(src.room) ?? {};
      const regular = pick({ ...src, last: JSON.stringify({ ...JSON.parse(src.last ?? '{}'), ...mine }) });
      if (regular && (await own(src.id, () => reserve(db, src.id, regular, at)))) {
        work.push({ source: src.id, regular, gen: 1 });
        taken.set(src.room, { ...mine, [regular]: `~${work.length}` });
        free--;
      }
    }
    // Permits are granted one by one before any call starts; then the calls run side by side.
    const ready: [Slot, SpeakInput][] = [];
    for (const slot of work) {
      const input = await own(slot.source, async () => {
        const input = await prompt(db, slot);
        return input && (await underDailyCap(db, 'reply_calls', CALLS_A_DAY)) ? input : null;
      });
      if (input) ready.push([slot, input]);
    }
    await Promise.all(ready.map(([slot, input]) => own(slot.source, () => deliver(db, slot, input, speak, at))));
  } catch (error) {
    console.error(JSON.stringify({ task: 'replies', failed: String(error) }));
  }
}
