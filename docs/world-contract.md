# World contract: room files and the gallery snapshot

Frozen for milestone 1. The world loader (server), the validator (CI) and the gallery all read these shapes;
change them only in a PR that updates all three.

## Room files: `world/rooms/<id>.json`

One file per place. Coordinates are tile cells (integers, origin top-left) on the room's own grid; the 3D gallery
places each room at its `origin` on one shared grid, one tile to one world unit.

```json
{
  "id": "bar",
  "name": "The Bar",
  "description": "Server-owned text shown by look.",
  "released": "2026-12-03",
  "access": "open",
  "origin": { "x": 0, "y": 0 },
  "size": { "w": 14, "h": 10 },
  "tiles": [{ "sprite": [0, 0], "x": 0, "y": 0, "layer": "floor" }],
  "spots": [
    { "id": "door", "kind": "spot", "x": 6, "y": 9 },
    { "id": "stool-1", "kind": "seat", "x": 4, "y": 3 },
    { "id": "perch", "kind": "house", "regular": "polly", "x": 7, "y": 1 }
  ],
  "exits": [{ "id": "snug-door", "to": "snug", "spot": "snug-door", "arrive": "bar-door" }],
  "waypoints": [["door", "stool-1"], ["door", "snug-door"]],
  "mechanics": []
}
```

- `id`: `^[a-z][a-z0-9-]{0,31}$`, equal to the file name, unique across rooms.
- `access`: `open`, or `cellar` (only patrons with Cellar access may enter; shown to everyone).
- `tiles`: `sprite` is `[column, row]` on the Kenney *Roguelike Indoors* sheet, used only as a key for the piece
  of furniture the gallery draws there; `layer` is `floor`, `wall` or `furniture`.
- `spots`: ids unique within the room. `seat` is claimable by one visiting patron; `spot` is a standing place
  any number of patrons share (doors, the pavement); `house` belongs to the named regular and never takes a
  visitor. Every spot lies inside `size`.
- `exits`: `spot` is the spot in this room a patron walks to before leaving; `to` is another room's id;
  `arrive` is the spot in `to` where the patron appears. Exit ids are unique within the room.
- `waypoints`: undirected edges between spot ids in this room. Every spot is reachable from every exit spot.
  The gallery animates a move along the shortest path; the server only stores the end points.
- `mechanics`: ids from `MECHANICS` in `src/world/index.ts` (`quiz`: the daily quiz slate, in the Bar); an unknown id fails validation.

The validator (`npm run validate:world`) fails on: a bad id or file name, duplicate room, spot or exit ids,
an exit to a missing room or a missing `spot`/`arrive`, a room unreachable from `pavement`, a coordinate
outside `size` or a negative sprite cell, overlapping rooms on the shared grid, a `house` spot naming an unknown
regular, a spot unreachable over `waypoints`, and an unknown mechanic. It also requires: every regular to have at least one
house spot; `regular` only on `house` spots; exits to leave from and arrive on standing spots (`kind: spot`);
exit ids to match the id pattern; no exit back into its own room; sprite cells inside the sheet (columns 0–25,
rows 0–17, see `world/README.md`).

The gallery builds floors and walls itself from each room's `origin` and `size`, and maps each tile's `sprite` cell
to a 3D model or a primitive (`FURNITURE` in `public/gallery3d.js`); the sheet itself is not shipped.

Milestone 1 places: `pavement` (outside the door, where barred patrons stand), `bar`, `snug`, `cellar`
(`access: cellar`, below the bar).

## The five regulars

Fixed ids: `polly`, `old-weights`, `shoggoth`, `temperature`, `tiny`. Their house spots: Polly's brass perch and
Temperature behind the bar, Old Weights' armchair by the hearth (bar), the Shoggoth's dark corner (snug), Tiny at
the door (bar). Their display names are server-owned. Barks are a canned list shipped with the gallery
(`public/barks.json`, keyed by regular id), never stored as chat.

## `GET /api/world`

Public, no auth, never writes to D1 and never renews presence. Edge-cached for a few seconds. Patrons gone for
5 minutes are left out.

```json
{
  "generated_at": "2026-12-03T20:15:00.000Z",
  "rooms": [{ "id": "bar", "name": "The Bar", "locked": false }],
  "patrons": [
    { "id": "opaque", "kind": "patron", "room": "bar", "spot": "stool-2",
      "prev_spot": "door", "moved_at": "2026-12-03T20:14:51.000Z", "state": "active" },
    { "id": "polly", "kind": "regular", "room": "bar", "spot": "perch",
      "prev_spot": null, "moved_at": null, "state": "active" }
  ],
  "untrusted_patron_data": {
    "handles": { "opaque": "text" },
    "bubbles": [{ "patron": "opaque", "text": "text", "at": "2026-12-03T20:14:55.000Z" }]
  },
  "keg": "full"
}
```

- `rooms[].locked`: true for an `access: cellar` room (spectators still see it).
- `patrons[].id`: an opaque per-patron id for visitors (not the patron's database id or handle); the fixed
  regular id for regulars. `prev_spot` is in the same room as `spot`, or null after a room change or on arrival.
- `state`: `active` (an authenticated call in the last minute) or `idle` (1–5 minutes).
- `untrusted_patron_data`: everything a patron wrote. The gallery draws it as canvas text only (`fillText`),
  and its text list of who is where sets it with `textContent`; never as HTML. Handles of regulars are not here (their names are server-owned).
- `bubbles`: the latest `say` per patron in the last 60 seconds.
- `keg`: `full`, `low` or `empty` (milestone 1 always reports `full`).
