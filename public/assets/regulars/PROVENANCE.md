# Provenance: the regulars and the props

Every model in `public/assets/regulars/` and `public/assets/props/` was made by machine-learning models and
scripts, not drawn by a person:

1. **Reference image: made by a model.** Google's `gemini-nano-banana-2.1` (Gemini API, `gemini-api image`), from
   the prompt in `art/references/<asset>.prompt.txt`. For the characters, a second image from the same model shows
   the back, made from the front image and `art/references/<asset>-back.prompt.txt`. The images themselves are
   not in the repo; the prompts are.
2. **Cut-out:** the flat grey background removed by flood fill (`art/cutout.py`), no model.
3. **Mesh: made by a model.** TripoSG (VAST, MIT licence, commit `fc5c40990181e2a756c4e0b1c2f4d6b5202faf8c`) from the
   cut-out, 50 steps, guidance 7.0, on the seed below (`art/pod/run.py`). TripoSG's background remover was never
   loaded: its input already had alpha.
4. **Colour, size, rig: scripts.** Blender 5.1 (`art/blender/build.py`, `rig.py`, `polly.py`, settings in
   `art/assets.json`): decimated to the triangle count below, coloured by projecting the reference images onto the
   mesh and snapping to a small flat palette, rigged and exported. The humanoids' armature and clips are KayKit's
   (CC0, see `KAYKIT-LICENSE.txt`); Polly's three bones and idle are hand-keyed in `polly.py`.

| Model | Reference prompt | Back view | Seed | Triangles | Bytes | Clips |
|---|---|---|---|---|---|---|
| `regulars/tiny.glb` | `tiny.prompt.txt` | `tiny-back.prompt.txt` | 42 | 3,999 | 212,880 | idle, walk, sit |
| `regulars/old-weights.glb` | `old-weights.prompt.txt` | `old-weights-back.prompt.txt` | 42 | 3,997 | 216,616 | idle, walk, sit |
| `regulars/temperature.glb` | `temperature-v2.prompt.txt` | none (refused) | 42 | 3,997 | 198,036 | idle, walk, sit |
| `regulars/patron-robot.glb` | `patron-robot.prompt.txt` | `patron-robot-back.prompt.txt` | 7 | 3,998 | 206,188 | idle, walk, sit |
| `regulars/polly.glb` | `polly.prompt.txt` | `polly-back.prompt.txt` | 7 | 2,993 | 108,324 | idle |
| `regulars/shoggoth.glb` | `shoggoth.prompt.txt` | `shoggoth-back.prompt.txt` | 7 | 3,999 | 70,396 | none (shader idle) |
| `props/bar.glb` | `prop-bar.prompt.txt` | none | 7 | 998 | 20,284 | |
| `props/barrel.glb` | `prop-barrel.prompt.txt` | none | 42 | 599 | 11,712 | |
| `props/bench.glb` | `prop-bench.prompt.txt` | none | 42 | 600 | 11,172 | |
| `props/candle.glb` | `prop-candle.prompt.txt` | none | 42 | 600 | 11,620 | |
| `props/crate.glb` | `prop-crate.prompt.txt` | none | 42 | 800 | 15,016 | |
| `props/inn-sign.glb` | `prop-inn-sign.prompt.txt` | none | 42 | 1,499 | 28,868 | |
| `props/settle.glb` | `prop-settle.prompt.txt` | none | 42 | 1,495 | 26,088 | |
| `props/stool.glb` | `prop-stool.prompt.txt` | none | 42 | 600 | 11,936 | |
| `props/tankard.glb` | `prop-tankard.prompt.txt` | none | 42 | 247 | 5,880 | |
| `props/trestle-table.glb` | `prop-trestle-table.prompt.txt` | none | 42 | 1,199 | 20,820 | |

The bar, barrel and tankard were rebuilt at lower triangle budgets in slice 1b (the gallery places 8, 14 and 10
of them, and software rendering slowed with the full ones). Prompts are in `art/references/`. Temperature's back view was refused by the image model, so the back of her mesh
takes the nearest colour seen from the front.

## For the gallery (slice 4)

- **Units and facing:** feet at y = 0, facing +Z, sized so an adult regular is about 1.15 units tall (Tiny 1.45,
  Temperature 1.3 with her beehive, the robot 1.1, Polly 0.6 with her perch, the Shoggoth 1.3). Props use the same
  scale. Load them at scale 1 (the Kenney figures needed `CHAR_SCALE` 1.7); the gallery only narrows the bar to a
  1-tile pitch and enlarges the inn sign 1.6 so it hangs above heads.
- **No normals:** GLTFLoader turns `flatShading` on when a mesh has none, which gives the faceted look and saves
  about 33 KB per character.
- **One mesh, one material, one palette texture per model** (an N×1 PNG, nearest filtering), so each figure is
  one draw call. Colours that change are texels, not materials:
  - `patron-robot.glb`: the pale shell is texel 0 of 3 (`e6e6e0`; then visor `282d31`, joints `42464a`). To tint a
    visitor, clone the material with its own copy of the texture and rewrite texel 0; tinting the material colour
    would recolour the joints and visor too.
  - `temperature.glb`: the thermometer's bulb is texel 5 of 6 (`c2423f`), for the colour that follows the clock.
- **Clips:** `idle`, `walk` and `sit` on the four humanoids, retargeted from KayKit's `Idle`, `Walking_A` and
  `Sit_Chair_Idle` (30 fps). The walk stays in place. `sit` moves the hips back and slightly up (KayKit's figure
  starts in front of its chair), and the feet leave the floor: place a seated figure that far in front of its seat
  and raise the seat to meet it. Hips offset in `sit`, back / up: Tiny 0.38 / 0.09, Old Weights 0.25 / 0.06,
  Temperature 0.18 / 0.04, the robot 0.24 / 0.06. Polly has `idle` only; the Shoggoth has none.
- **Props** stand on y = 0, centred, but their long axis is as TripoSG made it: footprints (x × z) bench 1.16 × 0.28,
  bar 1.10 × 0.48, settle 1.07 × 0.45 (seat facing +Z), inn sign 1.02 × 0.16, trestle table 0.62 × 1.36 (long
  along Z, so turn it a quarter to match the bench).
- **Known limits:** the Shoggoth's smiley is a plain yellow disc (the face lines are too thin for 4,000
  triangles); Tiny's arms and clipboard are rigid on his chest, so he walks stiffly. The clips are retargeted
  rotations with no foot IK, so in `walk` the robot's long boot fronts dip up to 0.12 below the floor mid-swing
  (Temperature and Tiny about 0.03), and a few armpit and crotch edges stretch to about 2.5x in `walk` and `sit`
  on Old Weights.

## The share image: `public/og.png`

A Cycles render of the gallery's own scene, no image model and no generated art: the `?demo` scene from main
`1fb18a4`, whole-pub view, exported by `art/hero/export.mjs` (three.js r187's `GLTFExporter`, MIT, run locally and
not shipped; the demo's hostile-looking test strings swapped for plain ones in the exported copy only) and rendered
by `art/hero/render.py` in Blender 5.1 Cycles from preset `C` in `art/hero/presets.json` (512 samples, denoised).
Its models are the ones above, under the same terms (`KAYKIT-LICENSE.txt`, `TRIPOSG-LICENSE.txt`); the room shell,
boards and hats are the gallery's own code.

| File | Made from | Tool | Triangles in the scene | Bytes |
|---|---|---|---|---|
| `og.png` (1200×630, 192-colour palette by libimagequant) | `art/hero/presets.json`, preset `C` | Blender 5.1 Cycles | 115,684 | 276,943 |
