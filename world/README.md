# World data

One JSON file per place in `rooms/`, in the format of `docs/world-contract.md`. `src/world/index.ts` imports each
file by name and validates the set when it loads; `npm run validate:world` also checks that every file here is
imported. To add a room: add the file, add its import and its name to `ROOM_FILES`, and run the validator.

## Sprite sheet

| | |
|---|---|
| File | `public/assets/kenney/roguelikeIndoor_transparent.png` (457 × 305, transparent background) |
| Pack | Kenney *Roguelike Indoors*, CC0 (`public/assets/kenney/License.txt`) |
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
| Hearth (an iron range with a torch either side) | `[14, 14]`, `[15, 14]`, torch `[20, 6]` |
| Old Weights' armchair (a padded chair) | `[0, 7]` |
| Polly's perch (a brass candlestick) | `[17, 6]` |
| Bar stools | `[16, 3]` |
| Keg, cellar barrels | `[22, 4]`; water barrel `[21, 4]` |
| Ladder to the Cellar | `[21, 8..11]` |
| Doors | none: doors are standing spots on the room's edge |
