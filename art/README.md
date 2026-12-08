# Art pipeline (milestone 3, slice 3)

How the regulars and props in `public/assets/regulars/` and `public/assets/props/` are made. Provenance and the
notes the gallery needs are in `public/assets/regulars/PROVENANCE.md`. Only the prompts and scripts are committed:
the reference images, raw meshes, KayKit source and renders stay local (`.gitignore`).

1. **Reference:** `gemini-api image "<prompt>" --out references/<asset>-v1.jpg` (a paid-tier key), prompt in
   `references/<asset>.prompt.txt`. Characters also get a back view: `-i <front>.jpg` with `<asset>-back.prompt.txt`.
2. **Cut-out:** `uv run --with pillow cutout.py <in.jpg> <out-rgba.png> [tolerance] [--islands]` (props only use
   `--islands`; pale figures need tolerance 8).
3. **Mesh:** TripoSG on a RunPod secure RTX 4090. `runpodctl pod create --image
   runpod/pytorch:1.0.3-cu1281-torch291-ubuntu2404 --gpu-id "NVIDIA GeForce RTX 4090" --ports 22/tcp
   --container-disk-in-gb 40 --wait`, copy `pod/setup.sh`, `pod/run.py` and the cut-outs over SSH, `bash setup.sh`,
   `SEEDS=42,7 python run.py in/*.png`, copy back `out/*-20k.glb` into `raw20k/` (Tiny, the first test, uses its
   full-size `out/*-raw.glb` from `raw/`). Then stop and delete the Pod and
   check `runpodctl pod list` is `[]`.
4. **Colour and size:** `blender -b -P blender/build.py -- assets.json <asset> [--glb <out.glb>]` (unrigged assets
   export with `--glb`). Palettes come from `palette.py` (k-means suggestions), named and merged by hand in
   `assets.json`.
5. **Rig:** humanoids: `blender -b renders/build/<asset>.blend -P blender/rig.py -- assets.json <asset>
   kaykit/Knight.glb <out.glb>`, with joint landmarks in `assets.json` read off `blender/grid.py` renders
   (`gridlines.py` draws the grid). Polly: `blender/polly.py`. KayKit's Knight.glb:

   ```
   curl -fL -o kaykit/Knight.glb https://raw.githubusercontent.com/KayKit-Game-Assets/KayKit-Character-Pack-Adventures-1.0/672074b73ba276876a19e8816ecdc5241817ab47/addons/kaykit_character_pack_adventures/Characters/gltf/Knight.glb
   echo "60428e3abc09ba83e595d256e3af8c5c976b46cdae599f0802fc82b4a3445168  kaykit/Knight.glb" | sha256sum -c
   ```
6. **Check:** `python3 glbinfo.py <glb>...` (triangles, bytes, clips); serve the repo root on 127.0.0.1:8123 and
   `./shot.sh <out.png> <w> <h> 'glb=<path>&t=0.3'` renders `viewer.html` in headless Chrome with the gallery's own
   three.js. `contact.py` makes the contact sheets.

`blender` is your Blender 5.1 install. A Windows build called from WSL needs its paths converted with `wslpath -w`.

## Hero still (`public/og.png`)

A render of the gallery's own `?demo` scene, so it shows the pub as the code draws it today. With `npm run dev`
running (any port), export the whole-pub view, then render a preset from `hero/presets.json` (A: the gallery's
angle; B: street level; C: raised three-quarter, the one shipped). Paths are from `art/`:

```
PLAYWRIGHT_CORE=<dir of playwright-core> GLTF_EXPORTER=<three 0.187.0's examples/jsm/exporters/GLTFExporter.js> \
  node hero/export.mjs http://127.0.0.1:8787 <out>
blender -b --factory-startup -P hero/render.py -- <out> hero/presets.json C <out>/hero.png 512
```

Cycles uses the GPU when Blender finds one (about 10 s on an RTX 3060 Ti). The shipped file is that render reduced
to a 192-colour palette with libimagequant (`uv run --with pillow --with imagequant`) to stay under 300 KB.
