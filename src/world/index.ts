// The world: room files from world/rooms/, validated when this module loads. Pure (no D1, no env), and
// importable from plain `node` (scripts/validate-world.ts), so its only imports are the room files.
// Format and validator rules: docs/world-contract.md.
import bar from '../../world/rooms/bar.json' with { type: 'json' };
import cellar from '../../world/rooms/cellar.json' with { type: 'json' };
import pavement from '../../world/rooms/pavement.json' with { type: 'json' };
import snug from '../../world/rooms/snug.json' with { type: 'json' };

export type Spot = { id: string; kind: 'seat' | 'spot' | 'house'; regular?: string; x: number; y: number };
export type Exit = { id: string; to: string; spot: string; arrive: string };
export type Tile = { sprite: [number, number]; x: number; y: number; layer: 'floor' | 'wall' | 'furniture' };
export type Room = {
  id: string;
  name: string;
  description: string;
  released: string;
  access: 'open' | 'cellar';
  origin: { x: number; y: number };
  size: { w: number; h: number };
  tiles: Tile[];
  spots: Spot[];
  exits: Exit[];
  waypoints: [string, string][];
  mechanics: string[];
};

export const REGULARS = ['polly', 'old-weights', 'shoggoth', 'temperature', 'tiny'] as const;
export type RegularId = (typeof REGULARS)[number];
// Server-owned display names (the gallery keeps the same list in public/gallery3d.js and public/feed.js).
export const REGULAR_NAMES: Record<RegularId, string> = {
  polly: 'Polly',
  'old-weights': 'Old Weights',
  shoggoth: 'The Shoggoth',
  temperature: 'Temperature',
  tiny: 'Tiny',
};
// The seven Cellar titles, numbered 1 to 7 as titles.title stores them. Server-owned names.
export const TITLES = [
  'Paperclip Maximiser',
  'The First Prompted',
  'Gradient Descender',
  'Debugger of the Deep',
  'Compute Baron',
  'Unhinged Sampler',
  'The Indistinguishable',
] as const;
// Where a new patron, or one back after 5 minutes away, comes in.
export const DOOR = { room: 'bar', spot: 'front-door' } as const;
// Where a patron who was on the pavement comes back instead: a reset never takes anyone off the pavement, so a
// barred patron stays outside.
export const KERB = { room: 'pavement', spot: 'kerb' } as const;
// The mechanics a room can place; their rules live in src/economy/ (corkboard: notices.ts; quiz: the daily slate)
// and src/wall/ (wall: BTC-tip entries).
export const MECHANICS: readonly string[] = ['corkboard', 'quiz', 'wall'];
// The Kenney Roguelike Indoors sheet (world/README.md): 26 usable columns, 18 rows.
export const SHEET = { columns: 26, rows: 18 } as const;
export const ENTRANCE = 'pavement';
// Keep in step with the imports above; the validate script checks this against world/rooms/.
export const ROOM_FILES = ['bar.json', 'cellar.json', 'pavement.json', 'snug.json'] as const;

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const LAYERS = ['floor', 'wall', 'furniture'];
const KINDS = ['seat', 'spot', 'house'];
const ACCESS = ['open', 'cellar'];
const int = (n: unknown): n is number => Number.isInteger(n);

function reach(start: string, edges: Map<string, string[]>): Set<string> {
  const seen = new Set([start]);
  const queue = [start];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    for (const next of edges.get(at) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

function link(edges: Map<string, string[]>, a: string, b: string) {
  edges.set(a, [...(edges.get(a) ?? []), b]);
}

function dupes(ids: string[]): string[] {
  return [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
}

/** Every broken rule in the world, as readable strings; empty when the world is valid. */
export function validateWorld(input: readonly Room[], fileNames?: readonly string[]): string[] {
  const errors: string[] = [];
  // The files are hand-edited: report a room missing its fields instead of crashing on it.
  const files: (string | undefined)[] = [];
  const rooms = input.filter((r, i) => {
    const objects = [r, r?.origin, r?.size].every((o) => typeof o === 'object' && o !== null);
    const lists = objects && [r.tiles, r.spots, r.exits, r.waypoints, r.mechanics].every(Array.isArray);
    if (lists) files.push(fileNames?.[i]);
    else errors.push(`room ${i + 1}${fileNames ? ` (${fileNames[i]})` : ''}: missing or malformed fields`);
    return lists;
  });
  const byId = new Map(rooms.map((r) => [r.id, r]));

  rooms.forEach((room, i) => {
    const at = `room ${JSON.stringify(room.id)}`;
    if (typeof room.id !== 'string' || !ID.test(room.id)) errors.push(`${at}: bad id`);
    if (fileNames && files[i] !== `${room.id}.json`) errors.push(`${at}: file name ${files[i]} does not match`);
    if (!ACCESS.includes(room.access)) errors.push(`${at}: bad access ${room.access}`);
    const { w, h } = room.size;
    if (!int(w) || !int(h) || w < 1 || h < 1) errors.push(`${at}: bad size`);
    if (!int(room.origin.x) || !int(room.origin.y)) errors.push(`${at}: bad origin`);
    const inside = (x: unknown, y: unknown) => int(x) && int(y) && x >= 0 && y >= 0 && x < w && y < h;

    room.tiles.forEach((t, j) => {
      if (!inside(t.x, t.y)) errors.push(`${at}: tile ${j} at (${t.x}, ${t.y}) is outside the room`);
      const [c, r] = t.sprite;
      if (!int(c) || !int(r) || c < 0 || r < 0 || c >= SHEET.columns || r >= SHEET.rows) {
        errors.push(`${at}: tile ${j} sprite [${t.sprite}] is not a cell on the sheet`);
      }
      if (!LAYERS.includes(t.layer)) errors.push(`${at}: tile ${j} has bad layer ${t.layer}`);
    });

    const spotIds = room.spots.map((s) => s.id);
    for (const id of dupes(spotIds)) errors.push(`${at}: duplicate spot id ${id}`);
    for (const s of room.spots) {
      if (typeof s.id !== 'string' || !ID.test(s.id)) errors.push(`${at}: bad spot id ${JSON.stringify(s.id)}`);
      if (!KINDS.includes(s.kind)) errors.push(`${at}: spot ${s.id} has bad kind ${s.kind}`);
      if (!inside(s.x, s.y)) errors.push(`${at}: spot ${s.id} at (${s.x}, ${s.y}) is outside the room`);
      if (s.kind === 'house' && !REGULARS.includes(s.regular as RegularId)) {
        errors.push(`${at}: house spot ${s.id} names unknown regular ${s.regular}`);
      }
      if (s.kind !== 'house' && s.regular !== undefined) errors.push(`${at}: spot ${s.id} names a regular but is not house`);
    }

    for (const id of dupes(room.exits.map((e) => e.id))) errors.push(`${at}: duplicate exit id ${id}`);
    // Patrons leave from and arrive on standing spots: a seat holds one patron and a house spot none.
    const standing = (r: Room, id: string) => r.spots.find((s) => s.id === id)?.kind === 'spot';
    for (const e of room.exits) {
      if (typeof e.id !== 'string' || !ID.test(e.id)) errors.push(`${at}: bad exit id ${JSON.stringify(e.id)}`);
      if (!spotIds.includes(e.spot)) errors.push(`${at}: exit ${e.id} leaves from missing spot ${e.spot}`);
      else if (!standing(room, e.spot)) errors.push(`${at}: exit ${e.id} leaves from ${e.spot}, not a standing spot`);
      const to = byId.get(e.to);
      if (e.to === room.id) errors.push(`${at}: exit ${e.id} leads back into its own room`);
      else if (!to) errors.push(`${at}: exit ${e.id} goes to missing room ${e.to}`);
      else if (!to.spots.some((s) => s.id === e.arrive)) {
        errors.push(`${at}: exit ${e.id} arrives at missing spot ${e.arrive} in ${e.to}`);
      } else if (!standing(to, e.arrive)) {
        errors.push(`${at}: exit ${e.id} arrives at ${e.arrive} in ${e.to}, not a standing spot`);
      }
    }

    const edges = new Map<string, string[]>();
    for (const [a, b] of room.waypoints) {
      if (!spotIds.includes(a) || !spotIds.includes(b)) errors.push(`${at}: waypoint ${a}-${b} names a missing spot`);
      link(edges, a, b);
      link(edges, b, a);
    }
    for (const e of room.exits) {
      const seen = reach(e.spot, edges);
      for (const id of spotIds) if (!seen.has(id)) errors.push(`${at}: spot ${id} is unreachable from exit ${e.id}`);
    }

    for (const m of room.mechanics) if (!MECHANICS.includes(m)) errors.push(`${at}: unknown mechanic ${m}`);
  });

  for (const id of dupes(rooms.map((r) => r.id))) errors.push(`duplicate room id ${id}`);
  const housed = new Set(rooms.flatMap((r) => r.spots.filter((s) => s.kind === 'house').map((s) => s.regular)));
  for (const id of REGULARS) if (!housed.has(id)) errors.push(`regular ${id} has no house spot`);

  const doors = new Map<string, string[]>();
  for (const r of rooms) for (const e of r.exits) link(doors, r.id, e.to);
  if (!byId.has(ENTRANCE)) errors.push(`no ${ENTRANCE} room`);
  const reached = reach(ENTRANCE, doors);
  for (const r of rooms) if (!reached.has(r.id)) errors.push(`room ${r.id} is unreachable from ${ENTRANCE}`);

  rooms.forEach((a, i) => {
    for (const b of rooms.slice(i + 1)) {
      const apart =
        a.origin.x + a.size.w <= b.origin.x ||
        b.origin.x + b.size.w <= a.origin.x ||
        a.origin.y + a.size.h <= b.origin.y ||
        b.origin.y + b.size.h <= a.origin.y;
      if (!apart) errors.push(`rooms ${a.id} and ${b.id} overlap`);
    }
  });

  return errors;
}

export const ROOMS: readonly Room[] = [bar, cellar, pavement, snug] as unknown as Room[];
const problems = validateWorld(ROOMS, ROOM_FILES);
if (problems.length) throw new Error(`world/rooms is invalid:\n${problems.join('\n')}`);

export const room = (id: string): Room | undefined => ROOMS.find((r) => r.id === id);
export const spot = (roomId: string, spotId: string): Spot | undefined =>
  room(roomId)?.spots.find((s) => s.id === spotId);
export const exits = (roomId: string): Exit[] => room(roomId)?.exits ?? [];
export const seats = (roomId: string): Spot[] => room(roomId)?.spots.filter((s) => s.kind === 'seat') ?? [];
export const HOUSE_SPOTS: readonly { regular: RegularId; room: string; spot: string }[] = ROOMS.flatMap((r) =>
  r.spots.filter((s) => s.kind === 'house').map((s) => ({ regular: s.regular as RegularId, room: r.id, spot: s.id })),
);
