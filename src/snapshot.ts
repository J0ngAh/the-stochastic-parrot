// The public gallery snapshot, GET /api/world, in the frozen shape of docs/world-contract.md: the five regulars on
// their first house spot, every visitor seen in the last 5 minutes under an opaque id, the keg, the Tab plaque,
// the public corkboard and today's quiz. One D1 batch of reads; it never writes (so it never renews anyone's
// presence, and a due keg refill or a lapsed lease is only read as the next move would see it).
import { eff, ISO } from './economy/notices';
import { band, type Band, DRINK, HOUSE, OLD_WEIGHTS, SPEAKER, TODAY_QUIZ } from './verbs';
import { HOUSE_SPOTS, REGULARS, ROOMS, spot } from './world';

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
  colour: string | null;
};

export type Snapshot = {
  generated_at: string;
  rooms: { id: string; name: string; locked: boolean }[];
  patrons: SnapshotPatron[];
  untrusted_patron_data: {
    handles: Record<string, string>;
    bubbles: { patron: string; text: string; at: string }[];
    notice_titles: Record<string, string>;
  };
  keg: 'full' | 'low' | 'empty';
  plaque: { gallery_id: string; gift: number; work: number; titles: number }[];
  corkboard: { id: string; state: string; bounty: number }[];
  quiz: { question: string; closes_at: string } | null;
};

type Visitor = {
  gallery_id: string;
  handle: string;
  room: string;
  spot: string;
  prev_spot: string | null;
  moved_at: string | null;
  last_active_at: string;
  drink_until: string | null;
};
type Bubble = { gallery_id: string; text: string; created_at: string };
type Keg = { pints: number; due: number };
type Ranked = { gallery_id: string; handle: string; gift: number; work: number; titles: number };
type Notice = { id: number; state: string; bounty: number; title: string };
type Quiz = { question: string; closes_at: string };
type Reads = { visitors: Visitor[]; said: Bubble[]; keg: Keg; plaque: Ranked[]; corkboard: Notice[]; quiz: Quiz | null; oldWeights: number };

const MINUTE = 60_000;
const VISITORS = 200;
const CORKBOARD = 5;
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

/** A stable tint per gallery id (FNV-1a over its characters). */
export const colourOf = (id: string) =>
  PATRON_COLOURS[[...id].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261) % PATRON_COLOURS.length];

export function worldSnapshot(now: Date, { visitors, said, keg, plaque, corkboard, quiz, oldWeights }: Reads): Snapshot {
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
        colour: colourOf(v.gallery_id),
      })),
    ],
    untrusted_patron_data: { handles, bubbles, notice_titles: titles },
    // A refill that is due reads as the full keg the next purchase would pour from.
    keg: keg.due || keg.pints > 20 ? 'full' : keg.pints > 0 ? 'low' : 'empty',
    plaque: plaque.map((r) => ({ gallery_id: r.gallery_id, gift: r.gift, work: r.work, titles: r.titles })),
    corkboard: corkboard.map((n) => ({ id: String(n.id), state: n.state, bounty: n.bounty })),
    quiz: quiz && { question: quiz.question, closes_at: quiz.closes_at },
  };
}

export async function readWorld(db: D1Database, now = new Date()): Promise<Snapshot> {
  const t = now.getTime();
  const [visitors, said, keg, plaque, corkboard, quiz, oldWeights] = await db.batch([
    db
      .prepare(
        `SELECT gallery_id, handle, room, spot, prev_spot, moved_at, last_active_at, ${DRINK} FROM patrons
         WHERE last_active_at >= ? AND room IS NOT NULL AND status = 'active' ORDER BY last_active_at DESC LIMIT ${VISITORS}`,
      )
      .bind(new Date(t - 5 * MINUTE).toISOString()),
    // The latest visible say per patron in the last minute, in the room it is in now, and each regular's latest
    // line (SQLite takes the bare columns from the max(id) row).
    db
      .prepare(
        `SELECT ${SPEAKER('m', 'p')} AS gallery_id, m.text, m.created_at, max(m.id) AS id
         FROM messages m LEFT JOIN patrons p ON p.id = m.patron_id
         WHERE m.created_at >= ? AND m.hidden_at IS NULL AND (m.room = p.room OR ${HOUSE('m')}) GROUP BY m.patron_id`,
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
  ]);
  return worldSnapshot(now, {
    visitors: visitors.results as Visitor[],
    said: said.results as Bubble[],
    keg: keg.results[0] as Keg,
    plaque: plaque.results as Ranked[],
    corkboard: corkboard.results as Notice[],
    quiz: (quiz.results[0] as Quiz | undefined) ?? null,
    oldWeights: (oldWeights.results[0] as { n: number }).n,
  });
}
