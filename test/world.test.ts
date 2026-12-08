import { describe, expect, it } from 'vitest';
import { HOUSE_SPOTS, ROOM_FILES, ROOMS, REGULARS, type Room, validateWorld } from '../src/world';

const FILES = ROOMS.map((r) => `${r.id}.json`);

// Validate a broken copy of the real world.
function broken(edit: (rooms: Room[], byId: (id: string) => Room) => void, files: string[] = FILES): string[] {
  const rooms = structuredClone(ROOMS) as Room[];
  edit(rooms, (id) => rooms.find((r) => r.id === id)!);
  return validateWorld(rooms, files);
}

describe('world', () => {
  it('the real world validates clean, with every regular on a house spot', () => {
    expect(validateWorld(ROOMS, ROOM_FILES)).toEqual([]);
    const home = Object.fromEntries(HOUSE_SPOTS.map((h) => [h.regular, h.room]));
    expect(home).toEqual({ polly: 'bar', temperature: 'bar', 'old-weights': 'bar', tiny: 'pavement', shoggoth: 'snug' });
    expect(HOUSE_SPOTS).toHaveLength(REGULARS.length);
    expect(ROOMS.find((r) => r.id === 'bar')!.spots.filter((s) => s.kind === 'seat').length).toBeGreaterThanOrEqual(6);
    expect(ROOMS.find((r) => r.id === 'snug')!.spots.filter((s) => s.kind === 'seat').length).toBeGreaterThanOrEqual(4);
  });

  it('fails a bad id or a file name that does not match', () => {
    const errors = broken((_, room) => (room('cellar').id = 'Cellar!'));
    expect(errors).toContain('room "Cellar!": bad id');
    expect(errors).toContain('room "Cellar!": file name cellar.json does not match');
    expect(broken(() => {}, FILES.map((f) => (f === 'snug.json' ? 'snug2.json' : f)))).toEqual([
      'room "snug": file name snug2.json does not match',
    ]);
  });

  it('reports a room missing its fields instead of crashing on it', () => {
    expect(validateWorld([...ROOMS, {} as Room], [...FILES, 'garden.json'])).toEqual([
      'room 5 (garden.json): missing or malformed fields',
    ]);
  });

  it('fails duplicate room, spot and exit ids', () => {
    expect(
      broken((rooms) => rooms.push({ ...structuredClone(rooms[0]), origin: { x: 100, y: 100 } }), [...FILES, 'bar.json']),
    ).toContain('duplicate room id bar');
    expect(broken((_, room) => (room('snug').spots[1].id = 'seat-2'))).toContain('room "snug": duplicate spot id seat-2');
    expect(broken((_, room) => room('bar').exits.push({ ...room('bar').exits[1] }))).toContain(
      'room "bar": duplicate exit id snug',
    );
  });

  it('fails an exit to a missing room, from a missing spot or to a missing arrive spot', () => {
    expect(broken((_, room) => (room('snug').exits[0].to = 'garden'))).toContain(
      'room "snug": exit bar goes to missing room garden',
    );
    expect(broken((_, room) => (room('snug').exits[0].spot = 'window'))).toContain(
      'room "snug": exit bar leaves from missing spot window',
    );
    expect(broken((_, room) => (room('snug').exits[0].arrive = 'window'))).toEqual([
      'room "snug": exit bar arrives at missing spot window in bar',
    ]);
  });

  it('fails a room unreachable from the pavement', () => {
    expect(broken((_, room) => (room('bar').exits = room('bar').exits.filter((e) => e.to !== 'cellar')))).toEqual([
      'room cellar is unreachable from pavement',
    ]);
  });

  it('fails a coordinate outside the room', () => {
    expect(broken((_, room) => (room('snug').spots[0].x = 8))).toEqual([
      'room "snug": spot bar-door at (8, 5) is outside the room',
    ]);
    expect(broken((_, room) => (room('bar').tiles[0].y = -1))).toEqual([
      'room "bar": tile 0 at (1, -1) is outside the room',
    ]);
  });

  it('fails a negative sprite cell', () => {
    expect(broken((_, room) => (room('cellar').tiles[0].sprite = [-1, 3]))).toEqual([
      'room "cellar": tile 0 sprite [-1,3] is not a cell on the sheet',
    ]);
  });

  it('fails overlapping rooms on the shared grid', () => {
    expect(broken((_, room) => (room('snug').origin = { x: 17, y: 0 }))).toEqual(['rooms bar and snug overlap']);
  });

  it('fails a house spot naming an unknown regular', () => {
    expect(broken((_, room) => (room('snug').spots.find((s) => s.kind === 'house')!.regular = 'landlord'))).toEqual([
      'room "snug": house spot dark-corner names unknown regular landlord',
      'regular shoggoth has no house spot',
    ]);
  });

  it('fails a regular with no house spot, or a regular on a spot that is not house', () => {
    const errors = broken((_, room) => (room('bar').spots.find((s) => s.id === 'perch')!.kind = 'seat'));
    expect(errors).toEqual(['room "bar": spot perch names a regular but is not house', 'regular polly has no house spot']);
  });

  it('fails an exit that leaves from or arrives on a seat or house spot', () => {
    expect(broken((_, room) => (room('snug').exits[0].arrive = 'perch'))).toEqual([
      'room "snug": exit bar arrives at perch in bar, not a standing spot',
    ]);
    expect(broken((_, room) => (room('snug').exits[0].spot = 'seat-1'))).toEqual([
      'room "snug": exit bar leaves from seat-1, not a standing spot',
    ]);
  });

  it('fails a spot unreachable over the waypoints', () => {
    const errors = broken((_, room) => {
      room('bar').waypoints = room('bar').waypoints.filter(([a, b]) => !(a === 'taps' && b === 'perch'));
    });
    expect(errors).toContain('room "bar": spot perch is unreachable from exit pavement');
    expect(errors.every((e) => e.includes('spot perch is unreachable'))).toBe(true);
  });

  it('fails an unknown mechanic', () => {
    expect(broken((_, room) => (room('bar').mechanics = ['darts']))).toEqual(['room "bar": unknown mechanic darts']);
  });
});
