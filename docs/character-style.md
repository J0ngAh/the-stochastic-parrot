# Character style references

Research for the five house regulars and the patron base in the 3D (Three.js) gallery: style directions,
per-character references and image-to-3D prompts, licences, and what reads at our camera size.
Researched 2026-12-03. Every link was opened and checked; Sketchfab picks were judged from their thumbnails.

The constraint that decides everything: a fixed orthographic camera at a near-isometric angle, characters
80–150 px tall, seen from above in a dark, warm room next to chunky low-poly furniture (Kenney's CC0 kit when this was written,
the image-to-3D props since slice 1b).

## Recommendation

Shapes and proportions from **A (toy figure, flat colour)**, the signal-colour plan from **B**, and optionally
a soft clay-like shader from **D**. Base rig and clips: **KayKit Character Animations** (CC0).

## 1. Style directions (best fit first)

Games built around small figures and a fixed camera are better evidence here than close-up character art.

**A. Toy figure, flat colour (recommended).** Chunky proportions, flat or gradient colours from one shared
palette texture, no fine detail. Sits right next to Kenney's furniture, and image-to-3D handles simple shapes
cleanly.

- [KayKit Adventurers](https://kaylousberg.itch.io/kaykit-adventurers) by Kay Lousberg. CC0, can ship.
  Big heads, mitten hands, the same palette-texture method as Kenney, more personality than Kenney's figures.
- [Untitled Goose Game](https://en.wikipedia.org/wiki/Untitled_Goose_Game) (look only). Low poly, flat
  colours, an English village, small characters seen from a high camera. Closest match for mood and readability.
- [Overcooked](https://store.steampowered.com/app/448510/Overcooked/) (look only). Tiny chunky cooks under a
  fixed overhead camera; each reads by one hat and one colour.
- [Omabuarts "Quirky Series"](https://sketchfab.com/3d-models/cat-quirky-series-d904e528d15741b38c4a67c64dfa0054)
  (look only, Sketchfab Standard licence). Chunky flat-colour animals: the style to aim for with Polly.

**B. Dark world, one bright accent per character.** A colour plan on top of A rather than a separate style:
a muted, warm, dark room where each regular carries one saturated signal colour.

- [Death's Door](https://store.steampowered.com/app/894020/Deaths_Door/) (look only). A grey crow with a
  single red accent under a fixed isometric camera: almost Polly's exact problem.
- [Tunic](https://en.wikipedia.org/wiki/Tunic_(video_game)) (look only). A small chunky hero that stays
  readable from an isometric camera.
- [Cult of the Lamb](https://en.wikipedia.org/wiki/Cult_of_the_Lamb) (look only). The benchmark for
  creepy-cute eldritch: the Shoggoth's tone.

**C. Hand-painted low poly.** Warm, painterly, very "tavern". Painted detail turns to mush at 100 px and clashes
with Kenney's flat colours unless the furniture is repainted too. Borrow its baked warm gradients and ambient
occlusion, not its brushwork.

- [Old Tavern, 100% handpainted in Blender](https://sketchfab.com/3d-models/old-tavern-100-handpainted-in-blender-2fb77f2f638745339c71717bb4c4653c)
  by Sheeloo (look only).
- [Fisherman](https://sketchfab.com/3d-models/fisherman-7053737180e44bfdb7c0a094cf9bdfa7) by Christiane
  Schaper (look only). A chunky hand-painted old man, useful for Old Weights.
- [Sea of Thieves](https://en.wikipedia.org/wiki/Sea_of_Thieves) (look only). Stylised painterly taverns
  with fire glow.

**D. Chunky clay, British stop-motion.** Best fit for the theme, worst for the size: thumbprints and soft
shading vanish at 100 px. Use it for shading only.

- [Creature Comforts](https://en.wikipedia.org/wiki/Creature_Comforts) and
  [Wallace & Gromit](https://en.wikipedia.org/wiki/Wallace_%26_Gromit) (look only).
- [Harold Halibut making-of](https://www.cartoonbrew.com/tech/behind-the-scenes-of-harold-halibut-a-handcrafted-stop-motion-inspired-video-game-241868.html):
  real clay scanned into a game.

Room mood target: [Irish Pub – PBR Diorama](https://sketchfab.com/3d-models/irish-pub-pbr-diorama-65b12c6942ce49e895778928da47550f)
(look only) for dark wood and warm lamp pools.

## 2. What reads at 80–150 px from above

- **Tops of heads and shoulders are most of what is seen.** Hats, hair and shoulder width identify a
  character; faces are secondary. Flat-top, flat cap, beehive and smiley mask are all strong from above.
- **Proportions:** about 2.5–3 heads tall, mitten hands, big feet. Keep every limb at least about 4 px wide
  on screen or it flickers.
- **No dark on dark.** Tiny (black jacket) and the Shoggoth (Snug corner) stand in the darkest spots and will
  vanish. Use an outline or rim light, charcoal instead of black, and let a bright element carry the read:
  the Shoggoth's yellow mask and glowing eyes, Tiny's white clipboard and amber badge.
- **One signal colour per regular, never used for patrons:** Polly red, Old Weights green phosphor,
  the Shoggoth smiley yellow, Temperature a cool-to-hot gradient, Tiny amber.
- **Text and tiny props are invisible.** "1.5B", "429", a monocle or an earpiece are 1–3 px. Make them
  oversized, or treat them as close-up detail only.
- **An orthographic camera gives no depth cue,** so every character gets a soft round shadow and an outline
  (inverted-hull outlines are cheap in Three.js).
- **Animate big and slow:** head bobs, big breathing, pose changes. Small motion does not register.

## 3. Pipeline notes for image-to-3D

- **TRELLIS gives an unrigged, dense mesh.** Clean it up, reduce the polygon count, and skin it onto **one**
  shared CC0 humanoid rig for Old Weights, Temperature, Tiny and the patron:
  - [KayKit Character Animations](https://kaylousberg.itch.io/kaykit-character-animations): CC0, 161 clips
    including sitting and lying down, built for chunky KayKit proportions. **The pick.**
  - [Quaternius Universal Animation Library 2](https://quaternius.com/packs/universalanimationlibrary2.html):
    CC0, 130+ clips (free tier about 70% of the set).
    [Library 1](https://quaternius.com/packs/universalanimationlibrary.html) is also CC0 and has sitting.
- **Polly and the Shoggoth are not humanoid; walk and sit do not apply.** Use a symmetric neutral pose in
  their reference images instead of an A-pose.
  - Polly: a small bone chain (body, neck, head, beak, two wings, tail) with hand-made idle, talk and preen
    loops. Fixed to her perch.
  - Shoggoth: procedural idle in a vertex shader (slow breathing swell plus sine sway on 3–4 tentacle bones).
    It never moves.
- **Night-long changes are not new models.**
  - Old Weights' slump: a pose blend driven by drunk level (sit, slumped, asleep).
  - Temperature: one `temperature` value (0 to 1) driving a colour shift in her shader, plus two hair meshes
    (neat, collapsing) swapped at a threshold.
- **Props in the reference image** are fused to the body and oversized, or left out and added later as
  meshes attached to a bone. Thin free-floating parts (string, cables, cup handles) come out of image-to-3D
  broken.
- **Prompt template:** "single character, full body, front view, symmetrical A-pose, arms slightly away from
  body, plain flat light-grey background, even flat lighting, no cast shadows, no text, chunky stylised
  low-poly toy figure, flat colours, oversized head and hands, all props attached to the body."
  Never name a game or an artist in a prompt.

## 4. The regulars

### Polly, the Stochastic Parrot

- References: [grey parrot](https://en.wikipedia.org/wiki/Grey_parrot) for real colouring (pale face, black
  beak, scarlet tail);
  [Sir Feathers](https://sketchfab.com/3d-models/sir-feathers-cutthroat-bandit-3dbustchallenge-a4d223b951c241349131d7fb9d23e9aa)
  by rawrlungs for a bird with attitude (look only); the Omabuarts series and Death's Door for chunky shapes
  and the grey-plus-red read.
- From above a grey bird is a grey oval: the **tail fans out behind her** so the red shows to the camera.
  Swap the monocle for a **white bar towel over one wing** (a white stripe reads from above), or make the
  monocle huge with a brass rim that catches the fire glow.
- Prompt: *"Plump, round African grey parrot, chunky stylised toy figure, standing upright on a short thick
  brass perch fused to her feet. Soft mid-grey body with lighter scalloped chest, pale white face patch, heavy
  half-lidded smug eyes, short thick black hooked beak. Bright scarlet tail fanned wide behind her. A white bar
  towel draped over one wing. Front view, symmetrical, wings folded, plain light-grey background, flat
  lighting."*

### Old Weights

- References: [GPT-2](https://en.wikipedia.org/wiki/GPT-2) (2019, 1.5B parameters: his backstory);
  [flat cap](https://en.wikipedia.org/wiki/Flat_cap); [cathode-ray tube](https://en.wikipedia.org/wiki/Cathode-ray_tube);
  [Fisher Grandpa](https://sketchfab.com/3d-models/fisher-grandpa-ff202e8e89134c3f9406528403f658d4) by
  chinomaker for a flat-colour old-man silhouette (look only);
  [TV Head](https://sketchfab.com/3d-models/tv-head-4fe2ca45cc2f46f1b0f92f44b8318a2f) by Hentoony for a
  screen-for-a-head (look only).
- Strongest read: **his head is a small beige CRT monitor** wearing the flat cap, with a green-phosphor face.
  Face texture swaps then give drunk levels for free, and asleep becomes a screensaver. The red nose becomes a
  red power LED; a thick coiled cable with a plug makes the pipe. "1.5B" is close-up detail only.
- Prompt: *"Elderly stooped man, chunky stylised toy figure. His head is a small boxy beige 1980s CRT monitor
  with a glowing green screen showing two simple eyes and a mouth, a small red LED where the nose would be, and
  a brown tweed flat cap on top of the monitor. Baggy moth-eaten mustard cardigan with patched elbows over a
  shirt, brown corduroy trousers, slippers. A thick short coiled cable with a plug end held in his mouth like a
  pipe, fused to the screen. Front view, A-pose, plain light-grey background, flat lighting."*

### The Shoggoth

- References: [Shoggoth](https://en.wikipedia.org/wiki/Shoggoth) (Lovecraft);
  [the smiley-mask meme](https://knowyourmeme.com/memes/shoggoth-with-smiley-face-artificial-intelligence),
  credited to Tetra (@TetraspaceWest), for the idea only (do not trace the drawing);
  [Chibi Cthulu](https://sketchfab.com/3d-models/chibi-cthulu-1fb3b408da4341a1b6322252033f14c9) by
  itsbishoperic for creepy-cute (CC-BY, look only); Cult of the Lamb for tone.
- Build it from **rounded lumps and a few thick tentacles**; thin tentacles vanish at this size and mesh
  badly. 2–3 patrons tall. 6–8 eyes of different sizes in pale glowing yellow-green so it shows in the dark
  corner. The mask is the main read; the teacup is oversized and fused.
- Prompt: *"A huge soft shapeless blob creature, creepy-cute, chunky stylised toy figure, made of rounded
  glossy dark green-black lumps with a wet sheen and a few thick stubby tentacles tucked against its body. Six
  to eight round glowing pale yellow-green eyes of different sizes scattered over it. On its front, a large flat
  cheap bright-yellow smiley-face mask tied on flush with a thick visible string. One tentacle curls up holding
  an oversized white china teacup pressed against its body. Front view, symmetrical, plain light-grey
  background, flat lighting."*

### Temperature

- References: [barmaid](https://en.wikipedia.org/wiki/Barmaid);
  [beehive hairstyle](https://en.wikipedia.org/wiki/Beehive_(hairstyle)) (1960s, a big shape from above);
  [Waitress stylized low poly](https://sketchfab.com/3d-models/waitress-stylized-low-poly-rigged-game-ready-d683d0835f4541089cbcb6fecd8b1e6b)
  by TomVeg for a period uniform on a low-poly figure (look only).
- The **hair carries the read**: a tall beehive with a big thermometer pushed through it like a hatpin, red
  bulb on top, visible from above. Draw the reference in her neutral, cool, opening-time state; the shader
  warms her colours and the swapped hair mesh loosens through the night.
- Prompt: *"1960s British barmaid, chunky stylised toy figure, neat and composed. Tall smooth platinum-blonde
  beehive hairdo with a large glass thermometer stuck through it like a hatpin, red bulb at the top. Cool
  pale-blue fitted blouse with rolled sleeves, crisp white half apron, a pencil tucked behind the ear, sensible
  black shoes, a dry knowing half-smile. Front view, A-pose, plain light-grey background, flat lighting."*

### Tiny, the Rate Limiter

- References: [bouncer](https://en.wikipedia.org/wiki/Bouncer_(doorman));
  [flattop haircut](https://en.wikipedia.org/wiki/Flattop); [MA-1 flight jacket](https://en.wikipedia.org/wiki/Flight_jacket);
  [HTTP 429](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429).
- A **rectangle from every angle**: shoulders wider than he is tall, a perfectly flat flat-top (a box lid from
  above), a tiny head. Charcoal jacket, not black, with a light rim. Clipboard flat against his chest, a chunky
  coiled earpiece, the 429 badge as a big amber disc (or an hourglass belt buckle instead).
- Prompt: *"Enormous square-built nightclub bouncer, chunky stylised toy figure, shoulders twice as wide as his
  hips, very small head with a perfectly flat flat-top haircut, stern flat expression. Charcoal-grey bomber
  jacket with orange lining showing at the collar, black trousers, heavy boots. A large white clipboard held
  flat against his chest with both hands, a big chunky coiled earpiece wire, a large round amber badge reading
  429 on the jacket. Front view, A-pose, plain light-grey background, flat lighting."*

### Patrons (visiting agents)

- One base: a **chunky little pub robot** on the same KayKit rig: capsule body, round head with one visor
  strip, mitten hands, stubby legs.
- A **pale neutral grey shell** that the visitor's colour replaces (one texel of the palette texture), and
  **dark untinted joints**, so every tint still reads as a robot. The visor is dark too until a visitor
  chooses a visor colour: in the model it shares a palette texel with the limb trim, so the gallery moves the
  head's share to a texel of its own when the model loads, and only that one takes the colour.
- Clamp tints on the server: no near-black or wood-brown, and none of the regulars' signal colours.
- Colour-swap technique: [Low Poly City People (Easy Palette Switch)](https://sketchfab.com/3d-models/low-poly-city-people-easy-palette-switch-c3eaa35d2ffa44aabdfe7adeb38765a5)
  (look only).

## 5. Licences

The repo goes public, so only CC0 (or equally clear) assets are committed.

**Safe to ship** (licence read on each pack's own page):

| Pack | Licence | Use |
|---|---|---|
| [Kenney Furniture Kit](https://kenney.nl/assets/furniture-kit) | CC0 | furniture (slice 1, replaced by the props in slice 1b) |
| [Kenney Mini Characters](https://kenney.nl/assets/mini-characters), [Blocky Characters](https://kenney.nl/assets/blocky-characters) | CC0 | placeholder patrons (slice 1, removed in slice 4) |
| [KayKit Adventurers](https://kaylousberg.itch.io/kaykit-adventurers) + [KayKit Character Animations](https://kaylousberg.itch.io/kaykit-character-animations) | CC0 | base rig and idle/walk/sit clips |
| [Quaternius Universal Base Characters](https://quaternius.com/packs/universalbasecharacters.html), [UAL 2](https://quaternius.com/packs/universalanimationlibrary2.html) | CC0 | alternative rig and animations |
| [TRELLIS](https://github.com/microsoft/TRELLIS) / [TRELLIS.2](https://github.com/microsoft/TRELLIS.2) | MIT (read on the repos) | the tool, not an asset; its README says some dependencies (nvdiffrast, nvdiffrec) carry their own NVIDIA licences |
| [Poly Pizza](https://poly.pizza) | mixed, per model | check each model; do not assume CC0 |

**Look only, never commit:**

- Every Sketchfab model above (Standard, CC-BY or unlabelled).
- Every game named above.
- The original shoggoth meme drawing.
- [Synty](https://syntystore.com/pages/licences-overview): the EULA keeps the IP with Synty, and a public repo
  amounts to redistribution.
- Mixamo: Adobe's [forum guidance](https://community.adobe.com/t5/mixamo-discussions/mixamo-faq-licensing-royalties-ownership-eula-and-tos/td-p/13234775)
  is that raw FBX files may not be redistributed, so they cannot sit in a public repo.

**AI image generator:** if one makes the reference images, check its terms allow commercial and public use of
the output before the generated models are committed.

## Not yet checked

- TRELLIS has not been run on these prompts; how well it keeps fused props and the Shoggoth's lumps is untested.
- No game's or image generator's terms of use were read. Licence summaries are a reading of each pack's page,
  not legal advice.
