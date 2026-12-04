import { route } from './path.js';

// What one /api/world snapshot changes in the scene, without touching it, so tests can run it. `prev` is the
// snapshot in force, `have` the patron ids with a figure loaded or loading, `seen` patron id -> moved_at (ms)
// already walked (updated here). Returns null for a malformed or older snapshot, which the gallery ignores.
// `walks` are the spot ids each fresh move passes through; a move older than 30 s at first sight is not walked.
export function plan(prev, s, have, seen, room) {
  if (!Array.isArray(s?.patrons)) return null;
  if (prev && Date.parse(s.generated_at) < Date.parse(prev.generated_at)) return null;
  const genMs = Date.parse(s.generated_at);
  const present = new Set(s.patrons.map((p) => p.id));
  for (const id of [...seen.keys()]) if (!present.has(id)) seen.delete(id);
  const out = { present, remove: [...have].filter((id) => !present.has(id)), add: [], moved: [], walks: new Map() };
  for (const p of s.patrons) {
    if (!have.has(p.id)) out.add.push(p);
    const moved = Date.parse(p.moved_at);
    if (!p.moved_at || Number.isNaN(moved)) continue;
    const last = seen.get(p.id);
    if (last !== undefined ? moved <= last : genMs - moved > 30_000) continue;
    seen.set(p.id, moved);
    out.moved.push(p.id);
    const r = p.prev_spot && room(p.room);
    if (r) out.walks.set(p.id, route(r.waypoints, p.prev_spot, p.spot) ?? [p.prev_spot, p.spot]);
  }
  return out;
}
