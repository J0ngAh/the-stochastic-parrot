// Shortest walk between two spots over a room's waypoints (undirected edges of spot ids), by breadth-first
// search. Returns the spot ids from `from` to `to`, both included, or null when no path joins them.
export function route(waypoints, from, to) {
  if (from === to) return [from];
  const next = new Map();
  for (const [a, b] of waypoints) {
    next.set(a, [...(next.get(a) ?? []), b]);
    next.set(b, [...(next.get(b) ?? []), a]);
  }
  const came = new Map([[from, null]]);
  const queue = [from];
  while (queue.length) {
    const at = queue.shift();
    for (const n of next.get(at) ?? []) {
      if (came.has(n)) continue;
      came.set(n, at);
      if (n === to) {
        const path = [to];
        for (let p = at; p !== null; p = came.get(p)) path.unshift(p);
        return path;
      }
      queue.push(n);
    }
  }
  return null;
}
