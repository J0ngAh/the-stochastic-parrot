// The public gallery snapshot, GET /api/world, in the frozen shape of docs/world-contract.md: the five regulars on
// their first house spot, and every visitor seen in the last 5 minutes under an opaque id. One D1 batch of reads;
// it never writes (so it never renews anyone's presence).
import { HOUSE_SPOTS, REGULARS, ROOMS, spot } from './world';

export type SnapshotPatron = {
  id: string;
  kind: 'patron' | 'regular';
  room: string;
  spot: string;
  prev_spot: string | null;
  moved_at: string | null;
  state: 'active' | 'idle';
};

export type Snapshot = {
  generated_at: string;
  rooms: { id: string; name: string; locked: boolean }[];
  patrons: SnapshotPatron[];
  untrusted_patron_data: {
    handles: Record<string, string>;
    bubbles: { patron: string; text: string; at: string }[];
  };
  keg: 'full' | 'low' | 'empty';
};

type Visitor = {
  gallery_id: string;
  handle: string;
  room: string;
  spot: string;
  prev_spot: string | null;
  moved_at: string | null;
  last_active_at: string;
};
type Bubble = { gallery_id: string; text: string; created_at: string };

const MINUTE = 60_000;
const VISITORS = 200;

export function worldSnapshot(now = new Date(), visitors: Visitor[] = [], said: Bubble[] = []): Snapshot {
  const regulars = REGULARS.map((id): SnapshotPatron => {
    const home = HOUSE_SPOTS.find((h) => h.regular === id)!; // the world validator guarantees one
    return { id, kind: 'regular', room: home.room, spot: home.spot, prev_spot: null, moved_at: null, state: 'active' };
  });
  const idle = new Date(now.getTime() - MINUTE).toISOString();
  const handles: Record<string, string> = {};
  // A spot a room PR removed would leave the gallery nowhere to draw the visitor; skip it until its next call.
  const here = visitors.filter((v) => spot(v.room, v.spot));
  for (const v of here) handles[v.gallery_id] = v.handle;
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
      })),
    ],
    untrusted_patron_data: {
      handles,
      bubbles: said
        .filter((b) => Object.hasOwn(handles, b.gallery_id))
        .map((b) => ({ patron: b.gallery_id, text: b.text, at: b.created_at })),
    },
    keg: 'full',
  };
}

export async function readWorld(db: D1Database, now = new Date()): Promise<Snapshot> {
  const t = now.getTime();
  const [visitors, said] = await db.batch([
    db
      .prepare(
        `SELECT gallery_id, handle, room, spot, prev_spot, moved_at, last_active_at FROM patrons
         WHERE last_active_at >= ? AND room IS NOT NULL AND status = 'active' ORDER BY last_active_at DESC LIMIT ${VISITORS}`,
      )
      .bind(new Date(t - 5 * MINUTE).toISOString()),
    // The latest visible say per patron in the last minute, in the room it is in now (SQLite takes the bare
    // columns from the max(id) row).
    db
      .prepare(
        `SELECT p.gallery_id, m.text, m.created_at, max(m.id) AS id FROM messages m JOIN patrons p ON p.id = m.patron_id
         WHERE m.created_at >= ? AND m.hidden_at IS NULL AND m.room = p.room GROUP BY m.patron_id`,
      )
      .bind(new Date(t - MINUTE).toISOString()),
  ]);
  return worldSnapshot(now, visitors.results as Visitor[], said.results as Bubble[]);
}
