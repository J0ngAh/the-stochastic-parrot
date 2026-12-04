# World data

One JSON file per place in `rooms/`, in the format of `docs/world-contract.md`. `src/world/index.ts` imports each
file by name and validates the set when it loads; `npm run validate:world` also checks that every file here is
imported. To add a room: add the file, add its import and its name to `ROOM_FILES`, and run the validator.

## Sprite sheet

Room tiles still name their furniture by a cell on this sheet, but the gallery no longer draws it: the 3D gallery
(`public/gallery3d.js`, `FURNITURE`) maps each cell to a prop in `public/assets/props/` or a primitive, so the sheet
is not shipped. Its layout is kept here because the validator checks cells against it.

| | |
|---|---|
| File | `roguelikeIndoor_transparent.png` (457 × 305, transparent background), no longer in the repo |
| Pack | Kenney *Roguelike Indoors*, CC0 |
| Tile | 16 × 16 px |
| Spacing | 1 px between tiles, 0 px margin |
| Cell `[column, row]` | source rectangle `x = column × 17`, `y = row × 17`, 16 × 16 |
| Usable cells | columns 0–25, rows 0–17 (the 15 px strip at the right edge is a cut-off column; the validator refuses it) |

Source: the copy in the Tiled project's resource repository (`mapeditor/tiled-resources`, `RPG/`, commit
`a299f56`), because kenney.nl only hands out signed download links to a browser. Not compared byte for byte
with the kenney.nl zip. sha256
`ab482e791c26bf7e483fbd9e2ead88d487502da362cc650b62ade3734c002b6c`.

Draw tiles by layer (`floor`, then `wall`, then `furniture`) and, within a layer, in file order: some cells sit on
top of another in the same cell (the candle on the Snug's table).

The sheet is furniture only: it has no floor, wall, door or fireplace tiles. The gallery fills each room's floor
and walls itself from `origin` and `size`, and these cells stand in for what the sheet lacks:

| Thing | Cells |
|---|---|
| Bar counter (front, with bottles) | `[0..6, 17]` |
| Back shelves, cellar racks | `[19..21, 17]` |
| Hearth (an iron range with a torch either side; drawn as an inglenook with candle sconces) | `[14, 14]`, `[15, 14]`, torch `[20, 6]` |
| Old Weights' seat (a padded chair on the sheet; drawn as a settle) | `[0, 7]` |
| Polly's perch (a brass candlestick) | `[17, 6]` |
| Bar stools | `[16, 3]` |
| Keg, cellar barrels | `[22, 4]`; water barrel `[21, 4]` |
| Stairs to the Cellar (a ladder on the sheet) | `[21, 8..11]` |
| Doors | none: doors are standing spots on the room's edge |
