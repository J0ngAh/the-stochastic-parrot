// The public gallery snapshot, GET /api/world, in the frozen shape of docs/world-contract.md. Milestone 1 so far:
// the five regulars on their first house spot and no visitors; presence from D1 joins them here later.
import { HOUSE_SPOTS, REGULARS, ROOMS } from './world';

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

export function worldSnapshot(now = new Date()): Snapshot {
  const regulars = REGULARS.map((id): SnapshotPatron => {
    const home = HOUSE_SPOTS.find((h) => h.regular === id)!; // the world validator guarantees one
    return { id, kind: 'regular', room: home.room, spot: home.spot, prev_spot: null, moved_at: null, state: 'active' };
  });
  return {
    generated_at: now.toISOString(),
    rooms: ROOMS.map((r) => ({ id: r.id, name: r.name, locked: r.access === 'cellar' })),
    patrons: regulars,
    untrusted_patron_data: { handles: {}, bubbles: [] },
    keg: 'full',
  };
}
