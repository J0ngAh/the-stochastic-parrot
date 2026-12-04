/// <reference types="vite/client" />
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import barks from '../public/barks.json' with { type: 'json' };
import { route } from '../public/path.js';
import { plan } from '../public/roster.js';
import { HOUSE_SPOTS, REGULARS, ROOMS } from '../src/world';
import { send } from './helpers';

// Every page source the gallery ships, as text, read at build time (workerd has no file system). Vendored
// three.js is not ours and is left out.
const sources = import.meta.glob(['../public/**/*.{js,html}', '!../public/vendor/**'], { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;

describe('gallery', () => {
  it('serves the gallery page at /', async () => {
    const res = await send('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.raw).toContain('<main id="stage"');
    expect(res.raw).toContain('src="/gallery3d.js"');
    expect(res.raw).not.toContain('opens soon');
  });

  it('serves the four rooms as one JSON with a long cache', async () => {
    const res = await send('/world/rooms.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(res.body.map((r: { id: string }) => r.id).sort()).toEqual(['bar', 'cellar', 'pavement', 'snug']);
    expect(res.body).toEqual(JSON.parse(JSON.stringify(ROOMS)));
  });

  it('serves /api/world in the frozen contract shape', async () => {
    const res = await send('/api/world');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=5');
    const body = res.body;
    expect(Object.keys(body).sort()).toEqual(['corkboard', 'generated_at', 'keg', 'patrons', 'plaque', 'quiz', 'rooms', 'untrusted_patron_data']);
    expect(new Date(body.generated_at).toISOString()).toBe(body.generated_at);
    expect(body.rooms).toEqual(ROOMS.map((r) => ({ id: r.id, name: r.name, locked: r.id === 'cellar' })));
    expect(body.untrusted_patron_data).toEqual({ handles: {}, bubbles: [], notice_titles: {} });
    expect(body).toMatchObject({ keg: 'full', plaque: [], corkboard: [], quiz: null });
    expect(body.patrons).toHaveLength(REGULARS.length);
    for (const p of body.patrons) {
      expect(Object.keys(p).sort()).toEqual(['colour', 'drink_until', 'id', 'kind', 'moved_at', 'prev_spot', 'room', 'spot', 'state']);
      expect(p).toMatchObject({ kind: 'regular', prev_spot: null, moved_at: null, state: 'active', drink_until: null, colour: null });
      expect(HOUSE_SPOTS).toContainEqual({ regular: p.id, room: p.room, spot: p.spot });
    }
    expect(body.patrons.map((p: { id: string }) => p.id)).toEqual([...REGULARS]);
  });

  it('answers the gallery reads over plain http, like the page itself', async () => {
    for (const path of ['/api/world', '/world/rooms.json']) {
      expect((await exports.default.fetch(`http://pub.test${path}`)).status).toBe(200);
    }
  });

  it('ships barks for every regular and no other key', () => {
    expect(Object.keys(barks).sort()).toEqual([...REGULARS].sort());
    for (const lines of Object.values(barks) as string[][]) {
      expect(lines.length).toBeGreaterThanOrEqual(6);
      expect(lines.length).toBeLessThanOrEqual(10);
    }
  });

  it('never hands text to the HTML parser in public/', () => {
    const files = Object.keys(sources);
    expect(files).toEqual(expect.arrayContaining(['../public/index.html', '../public/gallery3d.js', '../public/path.js', '../public/roster.js']));
    expect(files.some((f) => f.includes('/vendor/'))).toBe(false);
    const banned = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write(ln)?)\b/;
    const hits = files.filter((f) => banned.test(sources[f]));
    expect(hits).toEqual([]);
  });

  it('walks the shortest way over the waypoints', () => {
    const bar = ROOMS.find((r) => r.id === 'bar')!;
    expect(route(bar.waypoints, 'front-door', 'stool-3')).toEqual(['front-door', 'stool-1', 'stool-2', 'stool-3']);
    expect(route(bar.waypoints, 'stool-3', 'stool-3')).toEqual(['stool-3']);
    expect(route(bar.waypoints, 'chair-4', 'perch')).toEqual(['chair-4', 'floor', 'bar-end', 'taps', 'perch']);
    expect(route([['a', 'b']], 'a', 'c')).toBeNull();
  });
  it('turns each snapshot into figures to add and remove and walks to start', () => {
    const bar = ROOMS.find((r) => r.id === 'bar')!;
    const room = (id: string) => ROOMS.find((r) => r.id === id);
    const at = '2026-12-04T12:00:00.000Z';
    const pat = (id: string, extra = {}) => ({ id, kind: 'patron', room: 'bar', spot: 'stool-3', prev_spot: null, moved_at: null, ...extra });
    const seen = new Map<string, number>();

    // First sight: everyone is added; a move 10 s old is walked along the waypoints, one 60 s old is not.
    const s1 = { generated_at: at, patrons: [pat('a', { prev_spot: 'front-door', moved_at: '2026-12-04T11:59:50.000Z' }), pat('b', { prev_spot: 'front-door', moved_at: '2026-12-04T11:59:00.000Z' }), pat('c')] };
    const p1 = plan(null, s1, new Set(), seen, room)!;
    expect(p1.add.map((p: { id: string }) => p.id)).toEqual(['a', 'b', 'c']);
    expect(p1.remove).toEqual([]);
    expect([...p1.walks]).toEqual([['a', route(bar.waypoints, 'front-door', 'stool-3')]]);
    expect(p1.moved).toEqual(['a']);

    // Next poll: the same move is not walked twice; b leaves and is removed; d arrives.
    const s2 = { generated_at: '2026-12-04T12:00:15.000Z', patrons: [s1.patrons[0], s1.patrons[2], pat('d')] };
    const p2 = plan(s1, s2, new Set(['a', 'b', 'c']), seen, room)!;
    expect(p2.add.map((p: { id: string }) => p.id)).toEqual(['d']);
    expect(p2.remove).toEqual(['b']);
    expect(p2.moved).toEqual([]);
    expect(p2.walks.size).toBe(0);

    // A later move by a is walked, even past 30 s old, since a was already in view; an unknown spot falls back to a straight line.
    const s3 = { generated_at: '2026-12-04T12:05:00.000Z', patrons: [pat('a', { spot: 'nowhere', prev_spot: 'stool-3', moved_at: '2026-12-04T12:01:00.000Z' })] };
    const p3 = plan(s2, s3, new Set(['a', 'c', 'd']), seen, room)!;
    expect([...p3.walks]).toEqual([['a', ['stool-3', 'nowhere']]]);
    expect(p3.remove).toEqual(['c', 'd']);
    expect([...seen.keys()]).toEqual(['a']);

    // Older or malformed snapshots change nothing.
    expect(plan(s3, s2, new Set(), seen, room)).toBeNull();
    expect(plan(s3, { generated_at: at }, new Set(), seen, room)).toBeNull();
    expect(plan(s3, null, new Set(), seen, room)).toBeNull();
  });
});
