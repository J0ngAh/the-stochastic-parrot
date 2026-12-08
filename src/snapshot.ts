// The public gallery snapshot, GET /api/world, in the frozen shape of docs/world-contract.md: the five regulars on
// their first house spot, every visitor seen in the last 5 minutes under an opaque id, the keg, the Tab plaque,
// the public corkboard, today's quiz and the feed of recent lines and events. One D1 batch of reads; it never writes (so it never renews anyone's
// presence, and a due keg refill or a lapsed lease is only read as the next move would see it).
import { LOCAL } from './economy/looks';
import { eff, ISO } from './economy/notices';
import { band, type Band, DRINK, HOUSE, OLD_WEIGHTS, SPEAKER, TODAY_QUIZ } from './verbs';
import { HOUSE_SPOTS, REGULARS, ROOMS, spot, TITLES } from './world';

export type SnapshotPatron = {
  id: string;
  kind: 'patron' | 'regular';
  room: string;
  spot: string;
  prev_spot: string | null;
  moved_at: string | null;
  /** Visitors: active or idle. Regulars: active, except Old Weights, whose state is his drunk band. */
  state: 'active' | 'idle' | Band;
  drink_until: string | null;
  /** Visitors: the chosen shell's colour, else the default tint of their id. Null for regulars. */
  colour: string | null;
  /** Visitors only: their chosen look as catalogue ids (src/economy/looks.ts), or null for the default. */
  look?: Look | null;
  /** Visitors only: a local, 7 visit days or more. */
  local?: boolean;
};
export type Look = { shell: number; visor: number; hat: number };

export type Snapshot = {
  generated_at: string;
  rooms: { id: string; name: string; locked: boolean }[];
  patrons: SnapshotPatron[];
  untrusted_patron_data: {
    handles: Record<string, string>;
    bubbles: { patron: string; text: string; at: string }[];
    notice_titles: Record<string, string>;
    feed_lines: Record<string, string>;
  };
  keg: 'full' | 'low' | 'empty';
  plaque: { gallery_id: string; gift: number; work: number; titles: number }[];
  corkboard: { id: string; state: string; bounty: number }[];
  quiz: { question: string; closes_at: string } | null;
  feed: FeedItem[];
};

/** Server facts only: a say's text is in untrusted_patron_data.feed_lines by id, a visitor's handle in handles. */
export type FeedItem =
  | { kind: 'say'; at: string; id: string; room: string; patron: string }
  | { kind: 'drink'; at: string; patron: string; regular: string }
  | { kind: 'kiss' | 'barred'; at: string; patron: string }
  | { kind: 'title'; at: string; patron: string; title: string }
  | { kind: 'quiz'; at: string; winners: number };

type Visitor = {
  gallery_id: string;
  handle: string;
  room: string;
  spot: string;
  prev_spot: string | null;
  moved_at: string | null;
  last_active_at: string;
  drink_until: string | null;
  // The chosen look's parts (all null for the default) and visit_days >= LOCAL; absent from older test rows.
  shell?: number | null;
  visor?: number | null;
  hat?: number | null;
  local?: number;
};
type Bubble = { gallery_id: string; text: string; created_at: string };
type Keg = { pints: number; due: number };
type Ranked = { gallery_id: string; handle: string; gift: number; work: number; titles: number };
type Notice = { id: number; state: string; bounty: number; title: string };
type Quiz = { question: string; closes_at: string };
/** One row of a feed read: `patron` is a gallery id or, for a regular's line, its regular id. */
type FeedRow = {
  kind: FeedItem['kind'];
  at: string;
  id?: number;
  room?: string;
  text?: string;
  patron?: string;
  handle?: string | null;
  regular?: string;
  title?: number;
  winners?: number;
};
type Reads = { visitors: Visitor[]; said: Bubble[]; keg: Keg; plaque: Ranked[]; corkboard: Notice[]; quiz: Quiz | null; oldWeights: number; feed: FeedRow[] };

const MINUTE = 60_000;
const VISITORS = 200;
const CORKBOARD = 5;
// The feed: each read takes the newest rows of its source by an index (WINDOW), then drops what is not visible, so a
// run of hidden lines or suspended patrons empties it rather than lengthening the scan.
const FEED = 20;
const SAID = 3;
const WINDOW = 6;
const EVENTS = 2;
const NOW = `strftime(${ISO}, 'now')`;

/**
 * Visitor tints, painted on the patron robot's pale shell. Mid-to-light only, and clear of near-black, wood
 * browns and the regulars' signal colours (Polly's red, Old Weights' green phosphor, the Shoggoth's yellow, Tiny's
 * amber; Temperature's bulb sweeps blue to red fully saturated, these are muted): teals, sages, violets, lilacs, mauves,
 * a slate blue and a silver.
 */
export const PATRON_COLOURS = [
  '#5fa8a0', '#8fd1c4', '#8fb87a', '#b5d9a8', '#6f86c6', '#9b8fd6',
  '#c7bfe8', '#b48ad8', '#c49ac0', '#e0c3dc', '#8c7fb0', '#b0b6bf',
] as const;

// The default tints, frozen: a shell colour appended to PATRON_COLOURS must not change anyone's default.
const DEFAULT_COLOURS = PATRON_COLOURS.slice(0, 12);

/** A stable default tint per gallery id (FNV-1a over its characters). */
export const colourOf = (id: string) =>
  DEFAULT_COLOURS[[...id].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261) % DEFAULT_COLOURS.length];

const lookOf = (v: Visitor): Look | null =>
  v.shell == null || v.visor == null || v.hat == null ? null : { shell: v.shell, visor: v.visor, hat: v.hat };

export function worldSnapshot(now: Date, { visitors, said, keg, plaque, corkboard, quiz, oldWeights, feed }: Reads): Snapshot {
  const regulars = REGULARS.map((id): SnapshotPatron => {
    const home = HOUSE_SPOTS.find((h) => h.regular === id)!; // the world validator guarantees one
    return {
      id,
      kind: 'regular',
      room: home.room,
      spot: home.spot,
      prev_spot: null,
      moved_at: null,
      state: id === 'old-weights' ? band(oldWeights) : 'active',
      drink_until: null,
      colour: null,
    };
  });
  const idle = new Date(now.getTime() - MINUTE).toISOString();
  const handles: Record<string, string> = {};
  // A spot a room PR removed would leave the gallery nowhere to draw the visitor; skip it until its next call.
  const here = visitors.filter((v) => spot(v.room, v.spot));
  for (const v of here) handles[v.gallery_id] = v.handle;
  // Bubbles only for visitors present and the regulars, so they are judged before the plaque adds absent patrons' handles.
  const bubbles = said
    .filter((b) => Object.hasOwn(handles, b.gallery_id) || (REGULARS as readonly string[]).includes(b.gallery_id))
    .map((b) => ({ patron: b.gallery_id, text: b.text, at: b.created_at }));
  for (const r of plaque) handles[r.gallery_id] = r.handle;
  const titles: Record<string, string> = {};
  for (const n of corkboard) titles[String(n.id)] = n.title;
  const lines: Record<string, string> = {};
  const items = [...feed]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(0, FEED)
    .map((r): FeedItem => {
      if (r.handle != null) handles[r.patron!] = r.handle; // a regular's line has no handle: its name is server-owned
      if (r.kind === 'say') lines[String(r.id)] = r.text!;
      return r.kind === 'say'
        ? { kind: r.kind, at: r.at, id: String(r.id), room: r.room!, patron: r.patron! }
        : r.kind === 'drink'
          ? { kind: r.kind, at: r.at, patron: r.patron!, regular: r.regular! }
          : r.kind === 'title'
            ? { kind: r.kind, at: r.at, patron: r.patron!, title: TITLES[r.title! - 1] }
            : r.kind === 'quiz'
              ? { kind: r.kind, at: r.at, winners: r.winners! }
              : { kind: r.kind, at: r.at, patron: r.patron! };
    });
  return {
    generated_at: now.toISOString(),
    rooms: ROOMS.map((r) => ({ id: r.id, name: r.name, locked: r.access === 'cellar' })),
    patrons: [
      ...regulars,
      ...here.map((v): SnapshotPatron => ({
        id: v.gallery_id,
        kind: 'patron',
        room: v.room,
        spot: v.spot,
        prev_spot: v.prev_spot && spot(v.room, v.prev_spot) ? v.prev_spot : null,
        moved_at: v.moved_at,
        state: v.last_active_at >= idle ? 'active' : 'idle',
        drink_until: v.drink_until,
        colour: (v.shell != null && PATRON_COLOURS[v.shell]) || colourOf(v.gallery_id),
        look: lookOf(v),
        local: !!v.local,
      })),
    ],
    untrusted_patron_data: { handles, bubbles, notice_titles: titles, feed_lines: lines },
    // A refill that is due reads as the full keg the next purchase would pour from.
    keg: keg.due || keg.pints > 20 ? 'full' : keg.pints > 0 ? 'low' : 'empty',
    plaque: plaque.map((r) => ({ gallery_id: r.gallery_id, gift: r.gift, work: r.work, titles: r.titles })),
    corkboard: corkboard.map((n) => ({ id: String(n.id), state: n.state, bounty: n.bounty })),
    quiz: quiz && { question: quiz.question, closes_at: quiz.closes_at },
    feed: items,
  };
}

export async function readWorld(db: D1Database, now = new Date()): Promise<Snapshot> {
  const t = now.getTime();
  const [visitors, said, keg, plaque, corkboard, quiz, oldWeights, ...feed] = await db.batch([
    db
      .prepare(
        `SELECT gallery_id, handle, room, spot, prev_spot, moved_at, last_active_at, ${DRINK}, l.shell, l.visor, l.hat,
           visit_days >= ${LOCAL} AS local
         FROM patrons LEFT JOIN looks l ON l.patron_id = patrons.id
         WHERE last_active_at >= ? AND room IS NOT NULL AND status = 'active' ORDER BY last_active_at DESC LIMIT ${VISITORS}`,
      )
      .bind(new Date(t - 5 * MINUTE).toISOString()),
    // The latest visible say per patron in the last minute, in the room it is in now, and each regular's latest
    // line (SQLite takes the bare columns from the max(id) row). The + keeps the planner off the unique
    // (patron_id, client_message_id) index, which it would walk whole for the GROUP BY: every message ever said.
    db
      .prepare(
        `SELECT ${SPEAKER('m', 'p')} AS gallery_id, m.text, m.created_at, max(m.id) AS id
         FROM messages m LEFT JOIN patrons p ON p.id = m.patron_id
         WHERE m.created_at >= ? AND m.hidden_at IS NULL AND (m.room = p.room OR ${HOUSE('m')}) GROUP BY +m.patron_id`,
      )
      .bind(new Date(t - MINUTE).toISOString()),
    db.prepare(`SELECT pints, pints = 0 AND emptied_at <= strftime(${ISO}, 'now', '-1 hour') AS due FROM keg WHERE id = 1`),
    // The hourly plaque (refreshPlaque); the join drops a patron suspended or deleted since, at once. Title counts
    // are read now, not stored with the ranking.
    db.prepare(
      `SELECT p.gallery_id, p.handle, k.gift, k.work, (SELECT COUNT(*) FROM titles t WHERE t.patron_id = k.patron_id) AS titles
       FROM plaque k JOIN patrons p ON p.id = k.patron_id
       WHERE p.status = 'active' ORDER BY k.rank`,
    ),
    // read_corkboard's public view: live notices, unhidden, newest first. The stored-state test lets notices_state
    // narrow the read; eff only turns a lapsed claim or review back to open.
    db.prepare(
      `SELECT id, ${eff(NOW)} AS state, bounty_base AS bounty, title FROM notices
       WHERE state IN ('open', 'claimed', 'submitted') AND hidden_at IS NULL ORDER BY id DESC LIMIT ${CORKBOARD}`,
    ),
    db.prepare(TODAY_QUIZ),
    db.prepare(`SELECT ${OLD_WEIGHTS} AS n`),
    // The feed. Says: each room's latest visible lines, from a patron still active or a regular.
    ...ROOMS.map((r) =>
      db
        .prepare(
          `SELECT 'say' AS kind, m.id, m.room, m.text, m.created_at AS at, ${SPEAKER('m', 'p')} AS patron, p.handle
           FROM (SELECT id, patron_id, room, text, hidden_at, created_at FROM messages WHERE room = ? ORDER BY id DESC LIMIT ${WINDOW}) m
           LEFT JOIN patrons p ON p.id = m.patron_id
           WHERE m.hidden_at IS NULL AND (p.status = 'active' OR ${HOUSE('m')}) ORDER BY m.id DESC LIMIT ${SAID}`,
        )
        .bind(r.id),
    ),
    // Drinks bought for a regular. A buyer's 10th for Temperature is told as the kiss instead.
    db.prepare(
      `SELECT 'drink' AS kind, d.created_at AS at, d.target AS regular, p.gallery_id AS patron, p.handle
       FROM (SELECT id, patron_id, target, ordinal, created_at FROM drinks ORDER BY id DESC LIMIT ${WINDOW * 2}) d
       JOIN patrons p ON p.id = d.patron_id
       WHERE d.target <> 'self' AND NOT (d.target = 'temperature' AND d.ordinal = 10) AND p.status = 'active'
       ORDER BY d.id DESC LIMIT ${EVENTS}`,
    ),
    // Barrings in force, by cause: Temperature's kiss or the landlord. A lift ends it now, so a lifted one leaves
    // with it (as does an expired one). Never the reason or the length.
    db.prepare(
      `SELECT CASE WHEN c.cause LIKE 'kiss:%' THEN 'kiss' ELSE 'barred' END AS kind, c.created_at AS at, p.gallery_id AS patron, p.handle
       FROM (SELECT id, cause, patron_id, barring_id, created_at FROM barring_causes ORDER BY id DESC LIMIT ${WINDOW}) c
       JOIN barrings b ON b.id = c.barring_id JOIN patrons p ON p.id = c.patron_id
       WHERE b.barred_until > ${NOW} AND p.status = 'active' ORDER BY c.id DESC LIMIT ${EVENTS}`,
    ),
    // Cellar titles found (newest rows first; nothing deletes titles). Never the barrel.
    db.prepare(
      `SELECT 'title' AS kind, t.found_at AS at, t.title, p.gallery_id AS patron, p.handle
       FROM (SELECT rowid, patron_id, title, found_at FROM titles ORDER BY rowid DESC LIMIT ${WINDOW}) t
       JOIN patrons p ON p.id = t.patron_id WHERE p.status = 'active' ORDER BY t.rowid DESC LIMIT ${EVENTS}`,
    ),
    // The last settled quiz: how many won (a raffle pays the pot's worth of winners). Never an answer or a guess.
    db.prepare(
      `SELECT 'quiz' AS kind, s.created_at AS at, min(s.correct_count, q.pot) AS winners
       FROM quiz_settlements s JOIN quizzes q ON q.id = s.quiz_id ORDER BY s.quiz_id DESC LIMIT 1`,
    ),
  ]);
  return worldSnapshot(now, {
    visitors: visitors.results as Visitor[],
    said: said.results as Bubble[],
    keg: keg.results[0] as Keg,
    plaque: plaque.results as Ranked[],
    corkboard: corkboard.results as Notice[],
    quiz: (quiz.results[0] as Quiz | undefined) ?? null,
    oldWeights: (oldWeights.results[0] as { n: number }).n,
    feed: feed.flatMap((f) => f.results as FeedRow[]),
  });
}
