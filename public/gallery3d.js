// The spectator gallery in 3D: draws the rooms from /world/rooms.json and the people in them from /api/world
// (docs/world-contract.md). Everything a patron wrote (handles, bubbles, plaque names, notice titles) reaches the
// page only through canvas fillText (CanvasTexture sprites and boards) or textContent, never as markup. Snapshot fields it does not know are ignored.
import * as THREE from 'three';
import { GLTFLoader } from './vendor/three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from './vendor/three/addons/utils/BufferGeometryUtils.js';
import { clone as cloneRig } from './vendor/three/addons/utils/SkeletonUtils.js';
import { ambient, assignSlots, viewTarget, bandOf, bubbleFor, bulb, cardAt, corkCards, cover, crowdSlots, cut, slotPool, drinking, noticeCards, pickFigure, plaqueRows, quizSlate, roomView, seated, slide, wallBricks, within, wrap } from './boards.js';
import { plan } from './roster.js';
import { VISORS, changed, dressOf } from './looks.js';
import { copyLink, renderFeed } from './feed.js';

const POLL_MS = 15_000;
// A client-side fixture for checking walks and bubbles without a server: no network, no writes.
const DEMO = new URLSearchParams(location.search).has('demo');
const CROWD = Math.min(40, Number(new URLSearchParams(location.search).get('crowd')) || 0); // ?demo&crowd=20: that many visitors in the Bar instead
const SPEED = DEMO ? 1.2 : 4; // tiles per second
const FONT = 'ui-monospace, Menlo, Consolas, monospace';
const PX = 96; // text canvas pixels per world unit (one tile)
const MAX_SHADOWS = 256;
const BPX = 160; // board canvas pixels per world unit
const KEG_FILL = { full: 1, low: 0.3, empty: 0 };
const CANDLE_TOP = 0.18; // the candle prop's height, where its flame sits
const BOTTLES = [0x2f5d3a, 0x8a4a12, 0xc9d6c4, 0x4a1c14]; // green, amber, clear, claret glass
const HEX = /^#[0-9a-f]{6}$/i;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
// A room view draws at least this many CSS px per world unit, so a standing figure is over 80 px tall at any size; a
// room bigger than that view opens around its focus (in tiles from the room's corner), where its people gather, and a
// drag either way reaches the rest of it.
const ROOM_PX = 90;
const ROOM_FOCUS = { bar: [8, 2], snug: [3, 4], cellar: [5.5, 2], pavement: [2.5, 5.5] };
// Where the view is big enough, it opens on this whole part of the room instead (tile corners): the Snug's seats with
// the Shoggoth's corner.
const ROOM_BOTH = { snug: [[1.5, 0], [8, 6]] };
// A board a room view keeps whole where it can hold it, panning no further than that: on a phone, the Bar's cork board.
const ROOM_BOARD = { bar: 'cork' };

// Server-owned display names of the house regulars. Each one's figure is assets/regulars/<id>.glb.
const REGULARS = {
  polly: { name: 'Polly' },
  'old-weights': { name: 'Old Weights' },
  shoggoth: { name: 'The Shoggoth' },
  temperature: { name: 'Temperature' },
  tiny: { name: 'Tiny' },
};
const PATRON_MODEL = 'patron-robot'; // every visitor, its shell (palette texel 0) painted in the visitor's colour
// The figures load at scale 1, feet at y 0, facing +z (assets/regulars/PROVENANCE.md). Per humanoid: how far the sit
// clip moves the hips back, and its seat height above the feet, measured from the clip.
const SIT = { 'patron-robot': [0.24, 0.19], tiny: [0.38, 0.465], 'old-weights': [0.25, 0.34], temperature: [0.18, 0.19] };
// Seat heights of the props as FURNITURE places them (measured from their vertices): stool, bench, settle.
const SEAT_TOP = { '16,3': 0.38, '0,2': 0.32, '1,2': 0.32, '0,7': 0.29 };
const BULB = 5; // Temperature's thermometer bulb, in her palette
const WALL = 0.14; // wall thickness, centred on the room's edge
const PERCH_TOP = 1.3; // Polly's model stands on the brass stand behind the bar
const SHELF = [0.8, 1.15]; // heights of the back shelves (the Cellar's racks too, so they and the tankards on the lower
// one stay under the street)
// Rooms sunk below the street, by how far: the Cellar, seen through the cut-away front of the Bar's floor.
const SUNK = { cellar: 1.2 };
const FLOORS = { pavement: 'cobbles', bar: 'flags', snug: 'boards', cellar: 'cellar' };
const MANTEL = 1.43; // the top of the hearth's oak bressummer
const OAK = 0x2e1c0f; // posts, beams, knee walls
const PLASTER = 0xd9c6a0;
const BRICK = 0x8a4630;
// Rooms' sprite cells (world/README.md) mapped to props (assets/props/, scale 1, PROVENANCE.md) and primitives.
// `m`: a prop, `turn`: quarter turns, `sx`: stretch along x, `at`: [dx, y, dz] placements in the cell (default its
// centre on the floor); `p`: a primitive drawn as well; null: drawn by a neighbouring cell.
const FURNITURE = {
  // `bottles`: where spirit bottles stand along the lower shelf, clear of the tankard.
  '19,17': { p: 'shelf', m: 'tankard', at: [[-0.2, SHELF[0], -0.22]], bottles: [-0.42, 0.02, 0.12, 0.22, 0.38] },
  '20,17': { p: 'shelf', m: 'tankard', at: [[0.15, SHELF[0], -0.22]], bottles: [-0.4, -0.3, -0.2, -0.06, 0.36] },
  '21,17': { p: 'shelf', m: 'tankard', at: [[0.25, SHELF[0], -0.22]], bottles: [-0.38, -0.28, -0.1, 0, 0.42] },
  '0,17': { m: 'bar', sx: 1 / 1.1 }, '1,17': { m: 'bar', sx: 1 / 1.1 }, '2,17': { m: 'bar', sx: 1 / 1.1 },
  '3,17': { m: 'bar', sx: 1 / 1.1 }, '4,17': { m: 'bar', sx: 1 / 1.1 }, '5,17': { m: 'bar', sx: 1 / 1.1 },
  '6,17': { m: 'bar', sx: 1 / 1.1 },
  '16,3': { m: 'stool' },
  '0,7': { m: 'settle' },
  '0,2': { m: 'bench' }, '1,2': { m: 'bench' },
  '0,11': { m: 'trestle-table', turn: 1 },
  '4,4': { m: 'trestle-table', turn: 1, at: [[0.32, 0, 0]] }, '5,4': null, // the Snug's long table: two end to end
  '6,4': { m: 'trestle-table', turn: 1, at: [[-0.32, 0, 0]] },
  '4,8': { m: 'bench', at: [[0.5, 0, 0]] }, '5,8': null, '6,8': { m: 'bench', at: [[0.5, 0, 0]] }, '7,8': null,
  '16,0': { m: 'crate' }, '17,0': { m: 'crate' },
  '19,4': { m: 'inn-sign', s: 1.6 }, '19,5': null,
  '22,4': { m: 'barrel' }, '21,4': { m: 'barrel' },
  '17,6': { p: 'perch' },
  // The hearth spans this cell and the next; on its mantel shelf, a candle at each end and two tankards by the clock.
  '14,14': { p: 'hearth', m: 'candle', at: [[-0.3, MANTEL, 0.12], [1.3, MANTEL, 0.12]] },
  '15,14': { m: 'tankard', at: [[-0.88, MANTEL, 0.12], [-0.12, MANTEL, 0.12]] },
  '20,6': { p: 'bracket', m: 'candle', at: [[0, 1.3, -0.3]] },
  '16,6': { m: 'candle', at: [[0, 0.55, 0]] },
  '21,8': null, '21,9': null, '21,10': { p: 'stairs' }, '21,11': null, // steps in the Cellar up to the Bar's open south edge
};
// The Bar's keg (the Cellar uses the same sprite for its rows of barrels): a stack of them behind the counter, three,
// two, one on a low stillage, reaching into the empty cell east of it. The keg level thins it (KEG_COUNT: the first
// that many placements, bottom row first), down to the bare stillage.
const STILLAGE = 0.07;
const KEG_STACK = (() => {
  const k = 0.85;
  const d = 0.46 * k; // the barrel's width
  const rise = d * 0.866; // a barrel resting in the dip between two below it
  const cx = 0.17;
  const at = [];
  for (const [row, n] of [[0, 3], [1, 2], [2, 1]]) for (let i = 0; i < n; i++) at.push([cx + (i - (n - 1) / 2) * d, STILLAGE + row * rise, 0]);
  return { m: 'barrel', group: 'keg', p: 'stillage', s: k, at, top: STILLAGE + 2 * rise + 0.55 * k, cx, w: 3 * d };
})();
const KEG_COUNT = { full: 6, low: 2, empty: 0 }; // an unknown level shows the full stack
const kegCount = (level) => (Object.hasOwn(KEG_COUNT, level) ? KEG_COUNT[level] : KEG_STACK.at.length);
const kegMeshes = [];

const stage = document.getElementById('stage');
let renderer = null;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  stage.appendChild(renderer.domElement);
} catch (err) {
  console.warn('gallery: no WebGL, showing the list only', err);
}

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0e0a07);
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
const sun = new THREE.DirectionalLight(0xffe2b0, 1.6);
sun.position.set(-6, 14, 8);
scene.add(new THREE.HemisphereLight(0xffe7c4, 0x2a1d12, 1.6), sun);
const hearthLights = [];
const flames = [];
const HEARTH = 10; // the fire's light: strong enough to pool on the brick and flags against the even daylight fill
const statics = new THREE.Group(); // boxes and primitives, merged by material once built

const loader = new GLTFLoader();
const models = new Map(); // name -> gltf
let rooms = [];
let WT = 0; // world size in tiles
let HT = 0;
const P = (x, z) => new THREE.Vector3(x - WT / 2, 0, z - HT / 2); // tile coords -> scene
const findRoom = (id) => rooms.find((r) => r.id === id);
const findSpot = (room, id) => room?.spots.find((s) => s.id === id);
const floorY = (room) => -(SUNK[room.id] ?? 0);
const at = (room, s) => P(room.origin.x + s.x + 0.5, room.origin.y + s.y + 0.5).setY(floorY(room));

async function load(name, dir) {
  if (!models.has(name)) {
    const job = loader.loadAsync(`/assets/${dir}/${name}.glb`).catch((err) => {
      models.delete(name); // a transient failure is retried on the next snapshot
      throw err;
    });
    models.set(name, job);
  }
  return models.get(name);
}

const mats = new Map();
function mat(colour, extra = {}) {
  const key = JSON.stringify([colour, extra]);
  if (!mats.has(key)) mats.set(key, new THREE.MeshStandardMaterial({ color: colour, roughness: 0.85, ...extra }));
  return mats.get(key);
}
function box(w, h, d, colour, x, y, z) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), typeof colour === 'number' ? mat(colour) : colour);
  m.position.set(x, y, z);
  return m;
}

// One mesh per material for everything in `statics`: walls, floors and primitives cost a draw call per colour.
function bakeStatics() {
  statics.updateMatrixWorld(true);
  const byMat = new Map();
  statics.traverse((o) => {
    if (o.isMesh) byMat.set(o.material, [...(byMat.get(o.material) ?? []), o.geometry.clone().applyMatrix4(o.matrixWorld)]);
  });
  for (const [material, geos] of byMat) scene.add(new THREE.Mesh(mergeGeometries(geos), material));
}

// ---- Text as canvas pixels: the only way patron text reaches the screen.
const probe = document.createElement('canvas').getContext('2d');
function textSprite(draw, w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  draw(c.getContext('2d'), w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.renderOrder = 10;
  s.scale.set(w / PX, h / PX, 1);
  return s;
}
function disposeSprite(s) {
  scene.remove(s);
  s.material.map.dispose();
  s.material.dispose();
}

const LABEL_FONT = `28px ${FONT}`;
const LABEL_MAX = 388; // text width cap, so a label fits its atlas slot
// A local's mark: a brass pip in a gutter left of the name's plate, where no handle's glyphs are drawn.
const PIP = 34;
function labelWidth(text, pip) {
  probe.font = LABEL_FONT;
  return Math.min(Math.ceil(probe.measureText(text).width), LABEL_MAX - (pip ? PIP : 0)) + 16 + (pip ? PIP : 0);
}
function drawLabel(g, text, colour, w, pip) {
  const x = pip ? PIP : 0;
  if (pip) {
    g.fillStyle = '#d9a84a';
    g.strokeStyle = '#3a2610';
    g.lineWidth = 3;
    g.beginPath();
    g.arc(PIP / 2 - 2, 19, 11, 0, Math.PI * 2);
    g.fill();
    g.stroke();
  }
  g.fillStyle = 'rgba(16,10,6,0.78)';
  g.beginPath();
  g.roundRect(x, 0, w - x, 38, 8);
  g.fill();
  g.save();
  g.beginPath();
  g.rect(x, 0, w - x, 38);
  g.clip();
  g.font = LABEL_FONT;
  g.fillStyle = colour;
  g.textBaseline = 'middle';
  g.fillText(text, x + 8, 20, LABEL_MAX - x);
  g.restore();
}
function labelSprite(text, colour, pip) {
  const w = labelWidth(text, pip);
  return textSprite((g) => drawLabel(g, text, colour, w, pip), w, 38);
}

// ---- Figure names: every label drawn into one atlas texture and shown as quads of one mesh, one draw call for
// all of them. A label past the atlas's 255 slots falls back to its own sprite.
const ATLAS = 2048;
const SLOT_W = 408; // 5 slots across
const SLOT_H = 40; // 51 rows: 38 px labels with a 1 px gap above and below
const SLOT_COLS = Math.floor(ATLAS / SLOT_W);
const SLOTS = SLOT_COLS * Math.floor(ATLAS / SLOT_H);
// shortcut: any name change re-uploads the whole atlas (16 MB); upload just the slot if arrivals ever stutter.
let tags = null;
function makeTags() {
  const c = document.createElement('canvas');
  c.width = c.height = ATLAS;
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = false; // mip levels would bleed neighbouring slots into each other
  tex.minFilter = THREE.LinearFilter;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(SLOTS * 12), 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(SLOTS * 8), 2).setUsage(THREE.DynamicDrawUsage));
  geo.setIndex(Array.from({ length: SLOTS }, (_, i) => [0, 2, 1, 2, 3, 1].map((k) => i * 4 + k)).flat());
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false }));
  mesh.renderOrder = 10.5; // over room labels, under bubbles: as one mesh it can't be depth-sorted per name
  mesh.frustumCulled = false;
  return { g: c.getContext('2d'), tex, geo, mesh, pool: slotPool(SLOTS), quads: 0, dirty: false };
}

// A figure's name tag: a slot in the atlas, or its own sprite when the atlas is full.
function makeTag(text, colour, pip) {
  const w = labelWidth(text, pip);
  const slot = tags.pool.take();
  if (slot === null) {
    const sprite = labelSprite(text, colour, pip);
    scene.add(sprite);
    return { sprite };
  }
  const x = (slot % SLOT_COLS) * SLOT_W;
  const y = Math.floor(slot / SLOT_COLS) * SLOT_H;
  tags.g.clearRect(x, y, SLOT_W, SLOT_H);
  tags.g.save();
  tags.g.translate(x, y + 1);
  tags.g.beginPath();
  tags.g.rect(0, -1, SLOT_W, SLOT_H); // a name's glyphs (stacked combining marks) never reach a neighbour's slot
  tags.g.clip();
  drawLabel(tags.g, text, colour, w, pip);
  tags.g.restore();
  tags.dirty = true;
  return { slot, w, u0: x / ATLAS, u1: (x + w) / ATLAS, v0: 1 - (y + 39) / ATLAS, v1: 1 - (y + 1) / ATLAS };
}
function freeTag(t) {
  if (t?.sprite) disposeSprite(t.sprite);
  else if (t) tags.pool.give(t.slot);
}
const right = new THREE.Vector3();
const up = new THREE.Vector3();
const corner = new THREE.Vector3();
const TAG_BELOW = new THREE.Vector3(0, -0.15, 0.45); // a name sits just below and in front of its figure
const tagAt = new THREE.Vector3();
const bubbleAt = new THREE.Vector3();
// Names and bubbles drawn this frame at `textScale` of their size in the world: up close (a room view, following) they
// shrink so their letters stay at most TEXT_MAX of their canvas size on screen, and a bubble fits a phone.
const TEXT_MAX = 0.55;
let textScale = 1;
const signs = new Set(); // the scene's own text sprites (room names, the Cellar's lock, the keg), sized the same way
function sizeText(s) {
  const { width, height } = s.material.map.image;
  s.scale.set((width / PX) * textScale, (height / PX) * textScale, 1);
}
// Shows a tag this frame at `pos`, anchored at `center` like Sprite.center, facing the camera; `t.at` keeps where, for a tap.
function placeTag(t, pos, cx, cy) {
  t.at = Object.assign(t.at ?? { pos: new THREE.Vector3() }, { cx, cy });
  t.at.pos.copy(pos);
  if (t.sprite) {
    t.sprite.visible = true;
    t.sprite.center.set(cx, cy);
    t.sprite.position.copy(pos);
    sizeText(t.sprite);
    [t.at.w, t.at.h, t.at.order] = [t.sprite.scale.x, t.sprite.scale.y, -1]; // drawn under the atlas's names
    return;
  }
  const w = (t.w / PX) * textScale;
  const h = (38 / PX) * textScale;
  [t.at.w, t.at.h, t.at.order] = [w, h, tags.quads]; // one mesh: a name placed later is drawn over the earlier
  const p = tags.geo.attributes.position;
  const uv = tags.geo.attributes.uv;
  const i = tags.quads++ * 4;
  [[0, 1], [1, 1], [0, 0], [1, 0]].forEach(([u, v], k) => {
    corner.copy(pos).addScaledVector(right, (u - cx) * w).addScaledVector(up, (v - cy) * h);
    p.setXYZ(i + k, corner.x, corner.y, corner.z);
    uv.setXY(i + k, u ? t.u1 : t.u0, v ? t.v1 : t.v0);
  });
}

// `tail`: where along the bubble its tail points down, 0 to 1; the sprite is anchored at the tail's tip.
function bubbleSprite(text, house, tail = 0.5) {
  const font = `30px ${FONT}`;
  const max = 440;
  probe.font = font;
  const fitted = wrap(text, max, (l) => probe.measureText(l).width, 3);
  const w = Math.ceil(Math.max(...fitted.map((l) => probe.measureText(l).width))) + 32;
  const h = fitted.length * 38 + 40;
  const tx = Math.min(w - 26, Math.max(26, Math.round(tail * w))); // clear of the rounded corners
  const s = textSprite((g) => {
    g.fillStyle = house ? '#f6ecd3' : '#ffffff';
    g.strokeStyle = '#24160d';
    g.lineWidth = 3;
    g.beginPath();
    g.roundRect(2, 2, w - 4, h - 20, 14);
    g.moveTo(tx - 10, h - 19);
    g.lineTo(tx, h - 3);
    g.lineTo(tx + 10, h - 19);
    g.fill();
    g.stroke();
    g.font = font;
    g.fillStyle = '#1a120c';
    g.textBaseline = 'top';
    fitted.forEach((l, i) => g.fillText(l, 16, 12 + i * 38));
  }, w, h);
  s.center.set(tx / w, 0);
  s.renderOrder = 11; // over the name tags
  return s;
}

// ---- The building.
// Floors drawn in code, so they cost nothing to download: one 256 px texture covers 2×2 tiles and repeats.
const floorMats = new Map();
function floorMat(kind) {
  if (floorMats.has(kind)) return floorMats.get(kind);
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const shade = (base, spread) => `hsl(${base[0]}, ${base[1]}%, ${base[2] + (rnd() - 0.5) * spread}%)`;
  const stones = (rows, base, grout, round) => {
    g.fillStyle = grout;
    g.fillRect(0, 0, 256, 256);
    const h = 256 / rows;
    for (let row = 0; row < rows; row++) {
      // widths that sum to 256 per row, so the texture tiles seamlessly
      const n = round ? 6 : 2 + Math.floor(rnd() * 2);
      const cuts = Array.from({ length: n - 1 }, () => rnd()).sort((a, b) => a - b);
      const xs = [0, ...cuts.map((t, i) => Math.round(256 * ((i + 1 + (t - 0.5) * 0.6) / n))), 256];
      const shift = round ? (row % 2) * (128 / n) : rnd() * 256;
      for (let i = 0; i < n; i++) {
        g.fillStyle = shade(base, 10);
        for (const wrapX of [-256, 0]) {
          g.beginPath();
          g.roundRect(xs[i] + shift + wrapX + 3, row * h + 3, xs[i + 1] - xs[i] - 6, h - 6, round ? h / 2.5 : 5);
          g.fill();
        }
      }
    }
  };
  if (kind === 'flags') stones(4, [34, 8, 44], '#3b352e', false);
  else if (kind === 'cellar') stones(4, [30, 6, 26], '#1d1a17', false);
  else if (kind === 'cobbles') stones(10, [220, 5, 42], '#26272a', true);
  else {
    for (let row = 0; row < 8; row++) {
      g.fillStyle = shade([24, 42, 24], 6);
      g.fillRect(0, row * 32, 256, 32);
      g.fillStyle = '#1e120a';
      g.fillRect(0, row * 32, 256, 2); // seams between boards, and a butt joint per board
      g.fillRect(Math.floor(rnd() * 256), row * 32, 2, 32);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  floorMats.set(kind, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95 }));
  return floorMats.get(kind);
}

function buildRooms() {
  for (const r of rooms) {
    const geo = new THREE.PlaneGeometry(r.size.w, r.size.h);
    const uv = geo.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, (uv.getX(i) * r.size.w) / 2, (uv.getY(i) * r.size.h) / 2); // one texture per 2×2 tiles
    const floor = new THREE.Mesh(geo, floorMat(FLOORS[r.id] ?? FLOORS.bar));
    floor.rotation.x = -Math.PI / 2;
    floor.position.copy(P(r.origin.x + r.size.w / 2, r.origin.y + r.size.h / 2)).setY(floorY(r));
    statics.add(floor);
    if (r.id !== 'pavement') walls(r);
    else statics.add(box(0.22, 0.1, r.size.h, 0x6d6860, P(r.origin.x + 0.11, 0).x, 0.05, P(0, r.origin.y + r.size.h / 2).z)); // the kerb
    const name = labelSprite(r.name, 'rgba(241,227,200,0.9)');
    name.center.set(0, 0);
    name.position.copy(P(r.origin.x + 0.2, r.origin.y + r.size.h - 0.2)).setY(floorY(r) + 0.05);
    scene.add(name);
    signs.add(name);
    if (r.access === 'cellar') {
      const lid = new THREE.Mesh(new THREE.PlaneGeometry(r.size.w, r.size.h), new THREE.MeshBasicMaterial({ color: 0x08060a, transparent: true, opacity: 0.45 }));
      lid.rotation.x = -Math.PI / 2;
      lid.position.copy(P(r.origin.x + r.size.w / 2, r.origin.y + r.size.h / 2)).setY(0.01); // at street level, over the pit
      scene.add(lid);
      const note = labelSprite('Locked: Cellar access only', '#e8d49a');
      note.position.copy(P(r.origin.x + r.size.w * 0.65, r.origin.y + r.size.h - 0.4)).setY(0.3); // clear of its spots, so it never hides a visitor
      scene.add(note);
      signs.add(note);
    }
  }
}

// Dollhouse walls: tall and half-timbered along the building's back (north) edge, knee-high oak elsewhere so the
// camera sees in. Runs of wall cells merge into one box; exit spots on an edge leave a gap, framed in oak on a
// room's west side (the front door, and the low doorway into the Snug).
function walls(r) {
  const exits = r.exits.map((e) => [e, findSpot(r, e.spot)]).filter(([, s]) => s);
  const doors = new Set(exits.map(([, s]) => `${s.x},${s.y}`));
  const wallMat = mat(OAK);
  const plaster = mat(PLASTER);
  const edge = (n, cellAt, place) => {
    let start = -1;
    for (let i = 0; i <= n; i++) {
      const solid = i < n && cellAt(i) !== null && !doors.has(cellAt(i));
      if (solid && start < 0) start = i;
      if (!solid && start >= 0) {
        place(start, i);
        start = -1;
      }
    }
  };
  const { x: ox, y: oy } = r.origin;
  const { w, h } = r.size;
  const t = WALL;
  const X = (i) => P(ox + i, 0).x;
  const Z = (j) => P(0, oy + j).z;
  // Only the building's back wall stands tall; a room with another room north of it gets a low wall. A sunk room's
  // walls are stone, its back wall up to the street, and the room above it has no wall on that edge: a cut-away.
  const base = floorY(r);
  const sunk = -base;
  const low = sunk ? mat(0x4a4540) : wallMat;
  const lowBox = (bw, bd, x, z) => statics.add(box(bw, 0.35, bd, low, x, base + 0.175, z));
  const over = (i) => rooms.some((o) => SUNK[o.id] && o.origin.y === oy + h && ox + i >= o.origin.x && ox + i < o.origin.x + o.size.w);
  const timbered = oy === 0;
  const tall = timbered ? 2.2 : sunk ? sunk - 0.01 : 0.35; // a sunk back wall stops just under the floor above it
  edge(w, (i) => `${i},0`, (a, b) => {
    statics.add(box(b - a, tall, t, timbered ? plaster : low, X((a + b) / 2), base + tall / 2, Z(0)));
    if (timbered) for (const y of [0.15, 1.1, 2.13]) statics.add(box(b - a, y > 2 ? 0.16 : 0.2, t + 0.02, wallMat, X((a + b) / 2), y, Z(0))); // sill, rail, plate
  });
  if (timbered) {
    // Posts at the corners and every two tiles, kept off the hung boards and the hearth.
    const clear = [...Object.values(BOARDS).filter(([id, , z]) => id === r.id && z === 0).map(([, x, , bw]) => [x - bw / 2, x + bw / 2]),
      ...r.tiles.filter((c) => FURNITURE[c.sprite.join(',')]?.p === 'hearth').map((c) => [c.x, c.x + 2])];
    for (const i of new Set([...Array.from({ length: Math.floor(w / 2) + 1 }, (_, k) => k * 2), w])) {
      if (clear.some(([lo, hi]) => i > lo - 0.15 && i < hi + 0.15)) continue;
      statics.add(box(0.16, 2.2, t + 0.02, wallMat, X(i), 1.1, Z(0)));
    }
  }
  edge(w, (i) => (over(i) ? null : `${i},${h - 1}`), (a, b) => lowBox(b - a, t, X((a + b) / 2), Z(h)));
  edge(h, (j) => `0,${j}`, (a, b) => lowBox(t, b - a, X(0), Z((a + b) / 2)));
  edge(h, (j) => `${w - 1},${j}`, (a, b) => lowBox(t, b - a, X(w), Z((a + b) / 2)));
  for (const [e, s] of exits) {
    if (s.x !== 0) continue;
    const top = e.to === 'pavement' ? 1.8 : 1.45; // the street door, else a low doorway
    for (const j of [s.y, s.y + 1]) statics.add(box(0.16, top, 0.16, wallMat, X(0), top / 2, Z(j)));
    statics.add(box(0.2, 0.16, 1.16, wallMat, X(0), top + 0.08, Z(s.y + 0.5)));
  }
}

function primitive(kind, pos, spec) {
  const g = new THREE.Group();
  g.position.copy(pos);
  if (kind === 'perch') {
    const brass = mat(0xc9a54a, { metalness: 0.6, roughness: 0.4 });
    g.add(box(0.06, 1.3, 0.06, brass, 0, 0.65, 0), box(0.5, 0.05, 0.05, brass, 0, 1.3, 0), box(0.4, 0.04, 0.4, 0x6b5330, 0, 0.02, 0));
  } else if (kind === 'hearth') {
    // A brick inglenook across two cells against the back wall: cheeks, an oak bressummer, the stack, the fire.
    const soot = 0x1a100b;
    g.add(box(0.35, 1.25, 0.6, BRICK, -0.33, 0.625, -0.15), box(0.35, 1.25, 0.6, BRICK, 1.33, 0.625, -0.15));
    g.add(box(2.05, 0.18, 0.64, OAK, 0.5, 1.34, -0.13));
    g.add(box(2.0, 0.8, 0.5, BRICK, 0.5, 1.83, -0.2), box(1.0, 0.45, 0.4, BRICK, 0.5, 2.45, -0.25));
    g.add(box(1.3, 1.25, 0.05, soot, 0.5, 0.625, -0.42), box(2.3, 0.04, 0.55, 0x6d6860, 0.5, 0.02, 0.38));
    // A mantel clock in the middle of the shelf: an oak case, a cream face, two hands at ten to two.
    g.add(box(0.22, 0.26, 0.1, OAK, 0.5, MANTEL + 0.13, 0.11), box(0.15, 0.15, 0.01, 0xf1e3c8, 0.5, MANTEL + 0.15, 0.165));
    const hand = (len, angle) => {
      const h = box(0.016, len, 0.006, 0x1a100b, 0, 0, 0);
      h.geometry.translate(0, len / 2, 0);
      h.position.set(0.5, MANTEL + 0.15, 0.172);
      h.rotation.z = angle;
      return h;
    };
    g.add(hand(0.06, 1.05), hand(0.045, -1.05));
    // Firedogs, a bed of embers, and three logs laid across them.
    const iron = 0x221d1a;
    for (const x of [0.12, 0.88]) g.add(box(0.05, 0.2, 0.05, iron, x, 0.1, -0.02), box(0.05, 0.04, 0.4, iron, x, 0.06, -0.2));
    g.add(box(0.85, 0.04, 0.36, mat(0xc2410c, { emissive: 0xff4a08, emissiveIntensity: 1.4 }), 0.5, 0.03, -0.2));
    const bark = mat(0x3b2414);
    for (const [y, z, turn] of [[0.11, -0.3, 0], [0.11, -0.09, 0.08], [0.23, -0.2, -0.22]]) {
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.8, 7), bark);
      log.rotation.set(0, turn, Math.PI / 2);
      log.position.set(0.5, y, z);
      g.add(log);
    }
    // Flames: tapered cones licking up from the logs, glowing over them, each with its own flicker (see frame()).
    for (const [x, z, r, h, colour] of [
      [0.24, -0.24, 0.1, 0.34, 0xff5a14], [0.76, -0.2, 0.1, 0.3, 0xff5a14], [0.5, -0.26, 0.15, 0.52, 0xff7a1c],
      [0.36, -0.14, 0.09, 0.4, 0xff9a2a], [0.64, -0.14, 0.09, 0.36, 0xff9a2a], [0.5, -0.17, 0.08, 0.34, 0xffd65a],
      [0.32, -0.28, 0.07, 0.24, 0xffd65a],
    ]) {
      const geo = new THREE.ConeGeometry(r, h, 6).translate(0, h / 2, 0);
      const flame = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false }));
      flame.position.copy(pos).add(new THREE.Vector3(x, 0.2, z));
      flame.userData.phase = flames.length * 1.7;
      scene.add(flame);
      flames.push(flame);
    }
    const light = new THREE.PointLight(0xff9a40, HEARTH, 6, 1.5);
    light.position.copy(pos).add(new THREE.Vector3(0.5, 0.6, 0.8));
    scene.add(light);
    hearthLights.push(light);
    sparksFor(pos);
  } else if (kind === 'bracket') {
    g.add(box(0.06, 0.3, 0.06, 0x2a1a0e, 0, 1.2, -0.42), box(0.2, 0.04, 0.24, 0x2a1a0e, 0, 1.28, -0.32));
  } else if (kind === 'shelf') {
    for (const y of SHELF) g.add(box(1, 0.05, 0.3, 0x3d2614, 0, y - 0.025, -0.3));
    // Spirit bottles: a body and a neck, the glass colour varying along the shelves.
    (spec.bottles ?? []).forEach((x, i) => {
      const glass = mat(BOTTLES[(((i + Math.round(pos.x * 3)) % BOTTLES.length) + BOTTLES.length) % BOTTLES.length], { roughness: 0.35 });
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.17, 7), glass);
      const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.016, 0.07, 6), glass);
      body.position.set(x, SHELF[0] + 0.085, -0.3);
      neck.position.set(x, SHELF[0] + 0.205, -0.3);
      g.add(body, neck);
    });
  } else if (kind === 'stillage') {
    // Two oak rails the keg stack rests on.
    for (const z of [-0.17, 0.17]) g.add(box(spec.w + 0.1, STILLAGE, 0.07, OAK, spec.cx, STILLAGE / 2, z));
  } else if (kind === 'stairs') {
    // Stone steps up the cell and the one south of it, from this room's floor to the street-level floor to the north.
    const rise = -floorY({ id: 'cellar' });
    for (let k = 0; k < 6; k++) g.add(box(0.9, (rise * (6 - k)) / 6, 2 / 6, 0x6d6860, 0, (rise * (6 - k)) / 12, -0.5 + (k + 0.5) / 3));
  } else {
    g.add(box(0.5, 0.5, 0.5, 0x888888, 0, 0.25, 0));
  }
  statics.add(g);
}

// Every candle's flame, one instanced mesh with no light of its own; frame() flickers it.
let candles = null;
function candleFlames(wicks) {
  if (!wicks.length) return;
  const geo = new THREE.ConeGeometry(0.022, 0.075, 6).translate(0, 0.0375, 0);
  const flame = new THREE.MeshBasicMaterial({ color: 0xffc860, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false });
  candles = new THREE.InstancedMesh(geo, flame, wicks.length);
  candles.userData.wicks = wicks;
  candles.frustumCulled = false; // its instances move each frame; the bounding sphere would go stale
  scene.add(candles);
  flicker(0, true);
}
// Sparks: a few embers at a time rising from the fire and fading into the flue. Hidden under reduced motion.
const SPARKS = 10;
let sparks = null;
function sparksFor(pos) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(SPARKS * 3), 3));
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(SPARKS * 3), 3));
  const material = new THREE.PointsMaterial({ size: 3 * (renderer?.getPixelRatio() ?? 1), sizeAttenuation: false, vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
  sparks = new THREE.Points(geo, material);
  sparks.position.copy(pos);
  sparks.frustumCulled = false;
  scene.add(sparks);
}
const lifted = new THREE.Object3D();
function flicker(s, still) {
  if (candles) {
    candles.userData.wicks.forEach((w, i) => {
      const lick = still ? 0 : Math.sin(s * 11 + i * 2.1) * 0.15 + Math.sin(s * 17.3 + i) * 0.08;
      lifted.position.copy(w);
      lifted.scale.set(1 - lick * 0.3, 1 + lick, 1 - lick * 0.3);
      lifted.updateMatrix();
      candles.setMatrixAt(i, lifted.matrix);
    });
    candles.instanceMatrix.needsUpdate = true;
  }
  if (!sparks) return;
  sparks.visible = !still;
  if (still) return;
  const { position, color } = sparks.geometry.attributes;
  for (let i = 0; i < SPARKS; i++) {
    const period = 2.4 + (i % 4) * 0.55;
    const t = (s + i * 0.83) % period; // each rises for 1.1 s, then waits its turn
    const glow = t < 1.1 ? 1 - t / 1.1 : 0;
    position.setXYZ(i, 0.3 + ((i * 0.37) % 0.4) + Math.sin(t * 6 + i) * 0.05, 0.3 + t * 0.9, -0.22);
    color.setXYZ(i, glow, glow * 0.55, glow * 0.15);
  }
  position.needsUpdate = true;
  color.needsUpdate = true;
}

// Props are drawn as one InstancedMesh per mesh of each prop, however many times the rooms place it.
async function buildFurniture() {
  const placed = new Map(); // instance group (the prop's name unless its spec names one) -> { name, list: matrices }
  const wicks = [];
  for (const r of rooms) {
    for (const t of r.tiles) {
      const key = t.sprite.join(',');
      const spec = r.id === 'bar' && key === '22,4' ? KEG_STACK : Object.hasOwn(FURNITURE, key) ? FURNITURE[key] : { p: 'unknown' };
      if (!spec) continue;
      const pos = P(r.origin.x + t.x + 0.5, r.origin.y + t.y + 0.5).setY(floorY(r));
      if (spec.p) primitive(spec.p, pos, spec);
      if (!spec.m) continue;
      const k = spec.s ?? 1;
      for (const [dx, y, dz] of spec.at ?? [[0, 0, 0]]) {
        const m = new THREE.Matrix4()
          .makeTranslation(pos.x + dx, pos.y + y, pos.z + dz)
          .multiply(new THREE.Matrix4().makeRotationY(((spec.turn ?? 0) * Math.PI) / 2))
          .multiply(new THREE.Matrix4().makeScale(k * (spec.sx ?? 1), k, k));
        const group = spec.group ?? spec.m;
        if (!placed.has(group)) placed.set(group, { name: spec.m, list: [] });
        placed.get(group).list.push(m);
        if (spec.m === 'candle') wicks.push(new THREE.Vector3(pos.x + dx, pos.y + y + CANDLE_TOP * k, pos.z + dz));
      }
    }
  }
  candleFlames(wicks);
  await Promise.all([...placed].map(async ([group, { name, list }]) => {
    const inner = (await load(name, 'props')).scene;
    inner.updateMatrixWorld(true);
    inner.traverse((o) => {
      if (!o.isMesh) return;
      const inst = new THREE.InstancedMesh(o.geometry, o.material, list.length);
      list.forEach((m, i) => inst.setMatrixAt(i, m.clone().multiply(o.matrixWorld)));
      inst.computeBoundingSphere();
      scene.add(inst);
      if (group === 'keg') {
        kegMeshes.push(inst);
        if (kegGauge) inst.count = kegCount(kegGauge.level); // a snapshot (a tab coming back) can beat the model's load
      }
    });
  }));
}

// ---- People.
const people = new Map(); // patron id -> figure, once its model has loaded
const loading = new Set(); // patron ids whose model is still loading
const ooze = { value: 0 }; // the Shoggoth's clock in seconds, still under reduced motion

// A figure's own copy of its N×1 palette texture, so one texel (a visitor's shell, Temperature's bulb) can change
// without touching the rest of the figure or any other figure. Returns paint(texel, '#rrggbb'); a null colour puts back
// the model's own. `twin`: one more texel on the end, starting as a copy of that one (see splitVisor).
function ownPalette(material, twin) {
  const src = material.map;
  const c = document.createElement('canvas');
  c.width = src.image.width + (twin === undefined ? 0 : 1);
  c.height = src.image.height;
  const g = c.getContext('2d');
  g.drawImage(src.image, 0, 0);
  if (twin !== undefined) g.drawImage(src.image, twin, 0, 1, c.height, src.image.width, 0, 1, c.height);
  const own = g.getImageData(0, 0, c.width, 1).data;
  const tex = new THREE.CanvasTexture(c);
  Object.assign(tex, { colorSpace: src.colorSpace, flipY: src.flipY, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter, generateMipmaps: false });
  material.map = tex;
  const shown = [];
  return (texel, colour) => {
    colour ??= `rgb(${own[texel * 4]}, ${own[texel * 4 + 1]}, ${own[texel * 4 + 2]})`;
    if (shown[texel] === colour) return;
    shown[texel] = colour;
    g.fillStyle = colour;
    g.fillRect(texel, 0, 1, c.height);
    tex.needsUpdate = true;
  };
}

// The Shoggoth's idle: a slow swell and lean in the vertex shader, more towards the top, the base kept on the floor.
function oozing(material) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.ooze = ooze;
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nuniform float ooze;').replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      float k = clamp(position.y / 1.3, 0.0, 1.0);
      transformed.xz *= 1.0 + 0.08 * k * sin(ooze * 0.9 - position.y * 4.0);
      transformed.x += 0.1 * k * k * sin(ooze * 0.45);
      transformed.z += 0.05 * k * k * sin(ooze * 0.33 + 1.0);`,
    );
  };
}

// The robot's visor shares palette texel 1 with the trim on its limbs. Once per loaded model, the head's share moves
// to a texel of its own on the end of the palette (ownPalette adds it), so a visor colour leaves the joints dark as
// docs/character-style.md asks. Returns that texel's index.
const VISOR_TWIN = 1;
function splitVisor(gltf) {
  gltf.scene.traverse((o) => {
    if (!o.isSkinnedMesh || o.geometry.userData.visor !== undefined) return;
    const head = o.skeleton.bones.findIndex((b) => b.name === 'head');
    const { uv, skinIndex, skinWeight } = o.geometry.attributes;
    const n = o.material.map.image.width;
    for (let i = 0; i < uv.count; i++) {
      let texel = Math.min(n - 1, Math.floor(uv.getX(i) * n));
      let bone = 0;
      for (let k = 1; k < 4; k++) if (skinWeight.getComponent(i, k) > skinWeight.getComponent(i, bone)) bone = k;
      if (texel === VISOR_TWIN && skinIndex.getComponent(i, bone) === head) texel = n;
      uv.setX(i, (texel + 0.5) / (n + 1));
    }
    uv.needsUpdate = true;
    o.geometry.userData.visor = gltf.visor = n;
  });
  return gltf.visor;
}

async function person(p) {
  const model = p.kind === 'regular' && Object.hasOwn(REGULARS, p.id) ? p.id : PATRON_MODEL;
  const gltf = await load(model, 'regulars');
  const rig = cloneRig(gltf.scene);
  const root = new THREE.Group();
  root.add(rig);
  const entry = { root, mixer: null, actions: {}, current: null, tag: null, labelText: null, bubble: null, bubbleText: null };
  const bounds = new THREE.Box3().setFromObject(gltf.scene);
  entry.top = bounds.max.y;
  entry.half = bounds.max.clone().sub(bounds.min).multiplyScalar(0.5); // footprint, to keep a big figure off the walls
  entry.sit = SIT[model];
  entry.hand = rig.getObjectByName('handr'); // GLTFLoader drops the dot from hand.r
  entry.head = rig.getObjectByName('head');
  entry.arm = rig.getObjectByName('upperarmr');
  entry.fore = rig.getObjectByName('lowerarmr');
  entry.posed = [entry.head, entry.arm, entry.fore].filter(Boolean); // the bones ambient motion turns
  entry.clipPose = null; // their poses before last frame's turns, put back before the mixer runs
  entry.paints = []; // a visitor's palettes, painted by dress()
  if (model === PATRON_MODEL) entry.visor = splitVisor(gltf);
  entry.hatH = 0; // how far its hat rises above its head
  rig.traverse((o) => {
    if (!o.isMesh) return;
    o.material = o.material.clone(); // per figure, for its palette and idle dimming
    if (model === PATRON_MODEL) entry.paints.push(ownPalette(o.material, VISOR_TWIN)); // every robot: its UVs count the twin
    if (p.id === 'temperature') entry.bulb = ownPalette(o.material);
    if (p.id === 'shoggoth') oozing(o.material);
  });
  if (p.kind === 'patron' && entry.head) {
    // From the head bone to the crown of the head, in the rest pose: a hat rides the bone through idle, walk and sit.
    rig.updateMatrixWorld(true);
    entry.hatAt = entry.head.matrixWorld.clone().invert().multiply(new THREE.Matrix4().makeTranslation(0, entry.top - HAT_SINK, 0));
  }
  if (gltf.animations.length) {
    entry.mixer = new THREE.AnimationMixer(rig);
    for (const name of ['idle', 'walk', 'sit']) {
      const clip = THREE.AnimationClip.findByName(gltf.animations, name);
      if (clip) entry.actions[name] = entry.mixer.clipAction(clip);
    }
  }
  return entry;
}

// A visitor's shell, visor, hat and local mark (the mark is drawn with its name), from the snapshot in force: run
// whenever they differ from what the figure wears, so it changes in place, a late-loading one included.
function dress(e, p) {
  const d = dressOf(p);
  const shell = `#${new THREE.Color(HEX.test(d.colour ?? '') ? d.colour : hueFor(p.id)).getHexString()}`;
  for (const paint of e.paints) {
    paint(0, shell);
    paint(e.visor, VISORS[d.visor]);
  }
  if (e.hatAt && d.hat !== (e.drawn?.hat ?? 0)) {
    if (d.hat && !e.hat) {
      e.hat = new THREE.Mesh(hatGeometry(d.hat), hatMaterial.clone()); // its own material, for idle dimming and removeFigure
      e.hat.matrixAutoUpdate = false;
      e.hat.matrix.copy(e.hatAt);
      e.head.add(e.hat);
      e.dim = null; // dimmed again if idle, the hat with it
    }
    e.hat.visible = d.hat > 0;
    if (d.hat) e.hat.geometry = hatGeometry(d.hat);
    e.hatH = d.hat ? Math.max(0, e.hat.geometry.boundingBox.max.y - HAT_SINK) : 0;
  }
  e.drawn = d;
}

// Hats from primitives, each one merged vertex-coloured geometry, built on first use and shared: y 0 at the hat's
// base, the figure's front to +z.
const HAT_SINK = 0.1; // how far a hat's base sits below the top of the head, over the dome
const hatMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, flatShading: true });
const hatGeos = [];
function hatGeometry(id) {
  if (hatGeos[id]) return hatGeos[id];
  const cyl = (r0, r1, h, y, hex, x = 0, z = 0) => tinted(new THREE.CylinderGeometry(r0, r1, h, 14).translate(x, y + h / 2, z), hex);
  const dome = (r, y, hex, squash = 1) => tinted(new THREE.SphereGeometry(r, 14, 7, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, squash, 1).translate(0, y, 0), hex);
  const ball = (r, x, y, z, hex) => tinted(new THREE.SphereGeometry(r, 8, 6).translate(x, y, z), hex);
  const block = (w, h, d, x, y, z, hex, rz = 0) => tinted(new THREE.BoxGeometry(w, h, d).rotateZ(rz).translate(x, y, z), hex);
  // Half a ring of wire in the xy plane, its ends down (or up, flipped), for the paperclip.
  const bend = (r, x, y, hex, flip) => tinted(new THREE.TorusGeometry(r, 0.016, 5, 10, Math.PI).rotateZ(flip ? Math.PI : 0).translate(x, y, 0), hex);
  const wire = (x, y0, y1, hex) => cyl(0.016, 0.016, y1 - y0, y0, hex, x);
  const cone = (r, h, hex, rx, rz, x, y, z) => tinted(new THREE.ConeGeometry(r, h, 8).translate(0, h / 2, 0).rotateX(rx).rotateZ(rz).translate(x, y, z), hex);
  const tip = (h, rx, rz, x, y, z) => new THREE.Vector3(0, h, 0).applyEuler(new THREE.Euler(rx, 0, rz)).add(new THREE.Vector3(x, y, z));
  const parts = {
    1: () => [cyl(0.25, 0.26, 0.05, 0, 0x7d7262), dome(0.26, 0.05, 0x7d7262, 0.32), block(0.36, 0.025, 0.2, 0, 0.035, 0.3, 0x5c5246)], // flat cap
    2: () => [cyl(0.27, 0.27, 0.025, 0, 0x2f5a3c), dome(0.21, 0.02, 0x2f5a3c)], // bowler
    3: () => [cyl(0.28, 0.28, 0.025, 0, 0x1d1b1a), cyl(0.19, 0.2, 0.36, 0.02, 0x1d1b1a), cyl(0.205, 0.205, 0.06, 0.04, 0xa8323a)], // top hat
    4: () => [cyl(0.33, 0.33, 0.02, 0, 0xe0c27a), cyl(0.2, 0.2, 0.13, 0.015, 0xe0c27a), cyl(0.205, 0.205, 0.045, 0.03, 0x24356e)], // boater
    5: () => [cyl(0.15, 0.2, 0.25, 0, 0xa8323a), cyl(0.03, 0.03, 0.02, 0.25, 0x151518), block(0.15, 0.018, 0.018, 0.075, 0.26, 0, 0x151518), cyl(0.025, 0.045, 0.13, 0.12, 0x151518, 0.16)], // the locals' fez
    6: () => [dome(0.24, 0, 0xf2c230, 0.85), cyl(0.27, 0.27, 0.02, 0, 0xf2c230), block(0.3, 0.02, 0.16, 0, 0.01, 0.3, 0xc99a18), block(0.05, 0.05, 0.3, 0, 0.19, 0, 0xe0b020)], // builder's hard hat
    7: () => {
      // a paperclip stood on a skullcap: up the outside, over, down, round the foot, back up inside, ending short
      const [w, y] = [0xd4d8de, 0.08];
      return [dome(0.22, 0, 0x42464a, 0.5), wire(0.09, y + 0.12, y + 0.42, w), bend(0.09, 0, y + 0.42, w), wire(-0.09, y, y + 0.42, w), bend(0.07, -0.02, y, w, true), wire(0.05, y, y + 0.34, w), bend(0.05, 0, y + 0.34, w), wire(-0.05, y + 0.12, y + 0.34, w)];
    },
    8: () => [
      // a little CRT with a prompt on its green screen
      block(0.36, 0.28, 0.3, 0, 0.14, 0, 0xd9cfb4), block(0.24, 0.12, 0.12, 0, 0.12, -0.18, 0xc4b998), block(0.29, 0.21, 0.01, 0, 0.15, 0.152, 0x0f2a14),
      block(0.07, 0.022, 0.01, -0.08, 0.176, 0.158, 0x58f080, -Math.PI / 4), block(0.07, 0.022, 0.01, -0.08, 0.126, 0.158, 0x58f080, Math.PI / 4), block(0.06, 0.03, 0.01, 0.02, 0.11, 0.158, 0x58f080),
    ],
    9: () => [
      // steps shading from dark at the foot to light at the top, a brass ball on its way down
      cyl(0.27, 0.27, 0.06, 0, 0x5a2614), cyl(0.21, 0.21, 0.06, 0.06, 0x9a4a22), cyl(0.15, 0.15, 0.06, 0.12, 0xd08a3a), cyl(0.09, 0.09, 0.06, 0.18, 0xf6d48a), ball(0.04, 0.2, 0.16, 0.06, 0xc9a24a),
    ],
    10: () => [
      // a brass diving helmet with a porthole, and a bug's two feelers
      dome(0.27, -0.03, 0xb8862e, 1.05), cyl(0.29, 0.29, 0.05, -0.04, 0x8a6420), tinted(new THREE.TorusGeometry(0.1, 0.025, 6, 16).translate(0, 0.1, 0.25), 0x8a6420), tinted(new THREE.CircleGeometry(0.09, 16).translate(0, 0.1, 0.255), 0x1e3a44),
      cone(0.015, 0.22, 0x151518, -0.3, 0.45, -0.06, 0.24, 0), cone(0.015, 0.22, 0x151518, -0.3, -0.45, 0.06, 0.24, 0), ball(0.035, ...tip(0.22, -0.3, 0.45, -0.06, 0.24, 0).toArray(), 0xa8323a), ball(0.035, ...tip(0.22, -0.3, -0.45, 0.06, 0.24, 0).toArray(), 0xa8323a),
    ],
    11: () => [
      // a baron's coronet: velvet cap, gold band with pearls, a chip set in front
      dome(0.2, 0.02, 0x8a1f2a, 0.8), cyl(0.235, 0.235, 0.09, 0, 0xc9a24a), ...Array.from({ length: 8 }, (_, k) => ball(0.035, 0.235 * Math.sin((k * Math.PI) / 4), 0.12, 0.235 * Math.cos((k * Math.PI) / 4), 0xf6efdc)),
      block(0.09, 0.06, 0.02, 0, 0.045, 0.24, 0x2f8a4c),
    ],
    12: () => [
      // a jester's cap of three points, dice for bells
      dome(0.23, 0, 0xa8323a, 0.6), cyl(0.24, 0.24, 0.05, 0, 0xd9a62a),
      cone(0.08, 0.32, 0x2f5a3c, 0, 1.05, -0.08, 0.08, 0), cone(0.08, 0.32, 0xd9a62a, 0, -1.05, 0.08, 0.08, 0), cone(0.08, 0.3, 0x24356e, -0.85, 0, 0, 0.1, -0.05),
      ...[[0, 1.05, -0.08, 0.08, 0], [0, -1.05, 0.08, 0.08, 0], [-0.85, 0, 0, 0.1, -0.05]].map(([rx, rz, x, y, z], k) => block(0.07, 0.07, 0.07, ...tip(k < 2 ? 0.32 : 0.3, rx, rz, x, y, z).toArray(), 0xf6efdc)),
    ],
    13: () => [
      // a mop of human curls, for passing as one
      dome(0.24, -0.02, 0x5a3a22, 0.75),
      ...Array.from({ length: 14 }, (_, k) => {
        const a = k * 2.4; // round the head, a golden angle apart
        const up = 0.25 + 0.6 * ((k * 7) % 14) / 14;
        return ball(0.085, 0.23 * Math.cos(up) * Math.sin(a), 0.02 + 0.2 * Math.sin(up), 0.23 * Math.cos(up) * Math.cos(a), k % 3 ? 0x5a3a22 : 0x6e4a2c);
      }),
    ],
  };
  hatGeos[id] = mergeGeometries(parts[id]());
  hatGeos[id].computeBoundingBox();
  return hatGeos[id];
}

function removeFigure(e) {
  freeTag(e.tag);
  if (e.bubble) disposeSprite(e.bubble);
  scene.remove(e.root);
  // Each figure owns its cloned material, skeleton and any palette copy; the loaded model's own stay for the next.
  e.root.traverse((o) => {
    if (!o.isMesh) return;
    if (o.material.map?.isCanvasTexture) o.material.map.dispose();
    o.material.dispose();
    o.skeleton?.dispose();
  });
}

// A seat faces the furniture next to it: a table or the counter just south (+z) or north (-z) of it.
function seatFacing(room, s) {
  const has = (y) => room.tiles.some((t) => t.x === s.x && t.y === y && !Object.hasOwn(SEAT_TOP, t.sprite.join(',')));
  return has(s.y + 1) ? 0 : has(s.y - 1) ? Math.PI : 0;
}

// How high a figure sits on this spot: the seat furniture on its tile, or a chair's height for a seat with none; null
// to stand.
function seatTop(room, s) {
  const t = room.tiles.find((c) => c.x === s.x && c.y === s.y && Object.hasOwn(SEAT_TOP, c.sprite.join(',')));
  return t ? SEAT_TOP[t.sprite.join(',')] : s.kind === 'seat' ? SEAT_TOP['0,2'] : null;
}

function hueFor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return new THREE.Color().setHSL((h % 360) / 360, 0.45, 0.72).getHex();
}

// Turns a bone about an axis given in world space, on top of its current pose.
const side = new THREE.Vector3();
const local = new THREE.Vector3();
const parentTurn = new THREE.Quaternion();
const turn = new THREE.Quaternion();
function bend(bone, axis, angle) {
  if (!bone || !angle) return;
  bone.parent.getWorldQuaternion(parentTurn);
  bone.quaternion.premultiply(turn.setFromAxisAngle(local.copy(axis).applyQuaternion(parentTurn.invert()), angle));
}

function play(entry, name) {
  if (entry.current === name || !entry.actions[name]) return;
  const next = entry.actions[name].reset().play();
  if (entry.current) {
    if (reducedMotion.matches) entry.actions[entry.current].stop();
    else entry.actions[entry.current].crossFadeTo(next, 0.25, false);
  }
  entry.current = name;
}

// One instanced draw for every figure's soft round shadow.
function blobShadows() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(0,0,0,0.55)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const geo = new THREE.PlaneGeometry(0.8, 0.8).rotateX(-Math.PI / 2);
  const m = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false }), MAX_SHADOWS);
  m.count = 0;
  m.frustumCulled = false;
  scene.add(m);
  return m;
}
let shadows = null;

function tinted(g, hex) {
  const c = new THREE.Color(hex);
  g.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: g.attributes.position.count }, () => [c.r, c.g, c.b]).flat(), 3));
  return g;
}

// One pint per figure with a drink in hand, all in one instanced draw.
function pints() {
  const glass = new THREE.CylinderGeometry(0.055, 0.045, 0.16, 10).translate(0, 0.08, 0);
  const head = new THREE.CylinderGeometry(0.057, 0.057, 0.035, 10).translate(0, 0.175, 0);
  const m = new THREE.InstancedMesh(mergeGeometries([tinted(glass, 0xd98a1c), tinted(head, 0xf6efdc)]), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4 }), MAX_SHADOWS);
  m.count = 0;
  m.frustumCulled = false;
  scene.add(m);
  return m;
}
let drinks = null;
let corkNow = []; // the cards on the cork board, for a tap
let crowdHeld = new Map(); // room/spot -> patron id -> slot, from the last frame
const slotCache = new Map(); // room/spot/count -> offsets
const HAND = new THREE.Vector3(-0.04, -0.08, 0.03); // a pint's base from the robot's right hand bone: the mitten closes round the glass
const handAt = new THREE.Vector3();

// ---- Boards: the Tab plaque on the Snug's wall, the corkboard and the Wall on the Bar's (where read_corkboard and
// read_wall are), and the quiz slate on an A-frame on the Bar floor. Each is one canvas texture, redrawn only when what it shows changes.
const boards = {};
// [room, x, z, w, h, y, lean] for board(); the walls keep their posts clear of the hung ones.
const BOARDS = {
  plaque: ['snug', 3.8, 0, 2.9, 1.7, 1.2, 0.25],
  cork: ['bar', 9, 0, 1.9, 1.6, 1.2, 0.25],
  slate: ['bar', 3.0, 9.2, 1.7, 1.1, 0.65, -0.45],
  wall: ['bar', 4.4, 0, 5.2, 0.8, 1.68, 0.25], // above the back shelves
};
// `x`, `z`: the board's centre in room tiles (z 0 is the back wall); `lean` > 0 tilts a hung board's top out from
// the wall, < 0 tips a standing one back.
function board(roomId, x, z, w, h, y, lean) {
  const r = findRoom(roomId);
  if (!r) return null;
  const c = document.createElement('canvas');
  c.width = Math.round(w * BPX);
  c.height = Math.round(h * BPX);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex }));
  m.rotation.x = lean;
  m.position.copy(P(r.origin.x + x, r.origin.y + z)).setY(y);
  if (lean > 0) m.position.z += 0.09 + (h / 2) * Math.sin(lean); // hung: the bottom edge rests on the wall
  else statics.add(box(0.06, y + 0.1, 0.06, 0x4a3420, P(r.origin.x + x - w / 2 + 0.1, 0).x, (y + 0.1) / 2, m.position.z - 0.2), box(0.06, y + 0.1, 0.06, 0x4a3420, P(r.origin.x + x + w / 2 - 0.1, 0).x, (y + 0.1) / 2, m.position.z - 0.2));
  scene.add(m);
  return { g: c.getContext('2d'), w: c.width, h: c.height, tex, key: null, mesh: m };
}
function paint(b, content, draw) {
  const key = JSON.stringify(content);
  if (!b || b.key === key) return;
  b.key = key;
  draw(b.g, b.w, b.h, content);
  b.tex.needsUpdate = true;
}
function buildBoards() {
  for (const [name, spec] of Object.entries(BOARDS)) boards[name] = board(...spec);
}
function frameBoard(g, w, h, fill, edge) {
  g.fillStyle = edge;
  g.fillRect(0, 0, w, h);
  g.fillStyle = fill;
  g.fillRect(8, 8, w - 16, h - 16);
}
function fit1(g, text, max) {
  let t = text;
  while (g.measureText(t).width > max && Array.from(t).length > 1) t = `${Array.from(t).slice(0, -2).join('')}…`;
  return t;
}
function drawPlaque(g, w, h, rows) {
  frameBoard(g, w, h, '#3a2414', '#c9a54a');
  g.fillStyle = '#f4d58a';
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  g.font = `bold 30px ${FONT}`;
  g.fillText('THE TAB', w / 2, 32);
  g.textAlign = 'left';
  g.font = `26px ${FONT}`;
  if (!rows.length) {
    g.textAlign = 'center';
    g.fillText('Nobody on the Tab yet', w / 2, h / 2);
    return;
  }
  const colW = (w - 32) / 2;
  const rowH = (h - 64) / 5;
  g.font = `22px ${FONT}`;
  rows.forEach((r, i) => {
    const x = 16 + Math.floor(i / 5) * colW;
    const y = 64 + ((i % 5) + 0.5) * rowH;
    const tab = String(r.tab);
    const tabW = g.measureText(tab).width;
    // Titles held sit before the Tab, smaller and dimmer: a count beside it, never part of it.
    const held = r.titles ? `${r.titles}/7` : '';
    g.font = `16px ${FONT}`;
    const heldW = held ? g.measureText(held).width + 8 : 0;
    g.fillStyle = '#c9a54a';
    if (held) g.fillText(held, x + colW - tabW - 8 - heldW, y);
    g.font = `22px ${FONT}`; // rows a size down from the heading, so a title-holder's name keeps room beside the count
    g.fillStyle = '#f4d58a';
    g.fillText(fit1(g, `${r.rank}. ${r.name}`, colW - tabW - heldW - 22), x + 4, y);
    g.fillText(tab, x + colW - tabW - 8, y);
  });
}
function drawCork(g, w, h, cards) {
  frameBoard(g, w, h, '#a7784a', '#5a3a1e');
  g.textBaseline = 'middle';
  g.font = `bold 26px ${FONT}`;
  g.fillStyle = '#2a1a0c';
  g.textAlign = 'center';
  g.fillText('NOTICES', w / 2, 30);
  g.font = `22px ${FONT}`;
  if (!cards.length) {
    g.fillText('Nothing pinned', w / 2, h / 2);
    return;
  }
  g.textAlign = 'left';
  corkCards(w, h, cards.length).forEach((r, i) => {
    const c = cards[i];
    g.save();
    g.translate(r.x + r.w / 2, r.y + r.h / 2);
    g.rotate((i % 2 ? 1 : -1) * 0.015);
    g.fillStyle = c.state === 'open' ? '#f3ead0' : '#cdbf98';
    g.fillRect(-r.w / 2, -r.h / 2, r.w, r.h);
    g.fillStyle = '#c0392b';
    g.beginPath();
    g.arc(-r.w / 2 + 12, 0, 6, 0, Math.PI * 2);
    g.fill();
    const bounty = c.state === 'open' ? String(c.bounty) : c.state;
    g.fillStyle = '#1a120c';
    const bw = g.measureText(bounty).width;
    g.fillText(fit1(g, c.title, r.w - 70 - bw), -r.w / 2 + 26, 0);
    g.fillText(bounty, r.w / 2 - 8 - bw, 0);
    g.restore();
  });
}
function drawSlate(g, w, h, quiz) {
  frameBoard(g, w, h, '#22282a', '#6b4a2a');
  g.fillStyle = '#eef0ea';
  g.textBaseline = 'top';
  g.textAlign = 'center';
  g.font = `bold 26px ${FONT}`;
  g.fillText('QUIZ', w / 2, 18);
  g.font = `22px ${FONT}`;
  if (!quiz) {
    g.fillText('No quiz today', w / 2, h / 2 - 11);
    return;
  }
  const lines = Math.max(1, Math.floor((h - 96) / 26)); // as many as fit between the heading and the closing time
  wrap(quiz.question, w - 40, (l) => g.measureText(l).width, lines).forEach((l, i) => g.fillText(l, w / 2, 54 + i * 26));
  if (quiz.closes) {
    g.font = `18px ${FONT}`;
    g.fillStyle = '#b9c2bd';
    g.fillText(`closes ${quiz.closes}`, w / 2, h - 34);
  }
}
// The Wall's newest entries as bricks, as many as fit: message and name, both stranger-written, as canvas text.
function drawWall(g, w, h, bricks) {
  frameBoard(g, w, h, '#3a2216', '#5a3a1e');
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  g.fillStyle = '#f4b860';
  g.font = `bold 24px ${FONT}`;
  g.fillText('THE WALL', w / 2, 28);
  g.font = `18px ${FONT}`;
  if (!bricks.length) {
    g.fillStyle = '#f1e3c8';
    g.fillText('Nothing on the Wall yet', w / 2, (h + 44) / 2);
    return;
  }
  const cols = Math.max(1, Math.floor((w - 24) / 250));
  const rows = Math.max(1, Math.floor((h - 56) / 64));
  const bw = (w - 24) / cols;
  const bh = (h - 56) / rows;
  const lines = Math.max(1, Math.floor((bh - 34) / 20));
  g.textAlign = 'left';
  g.textBaseline = 'top';
  bricks.slice(0, cols * rows).forEach((b, i) => {
    const x = 12 + (i % cols) * bw + 3;
    const y = 46 + Math.floor(i / cols) * bh + 3;
    g.fillStyle = (i + Math.floor(i / cols)) % 2 ? '#8a4630' : '#7a3c28';
    g.fillRect(x, y, bw - 6, bh - 6);
    g.fillStyle = '#f6ead2';
    g.font = `17px ${FONT}`;
    wrap(b.message, bw - 26, (l) => g.measureText(l).width, lines).forEach((l, k) => g.fillText(l, x + 10, y + 6 + k * 20));
    g.fillStyle = '#f4d58a';
    g.font = `bold 15px ${FONT}`;
    g.fillText(fit1(g, b.name, bw - 26), x + 10, y + bh - 28);
  });
}

// The keg level, drawn as a small gauge over the keg behind the bar.
let kegGauge = null;
function showKeg(level) {
  const bar = findRoom('bar');
  const cell = bar?.tiles.find((t) => t.sprite.join(',') === '22,4');
  if (!cell || kegGauge?.level === level) return;
  if (kegGauge) {
    disposeSprite(kegGauge.sprite);
    signs.delete(kegGauge.sprite);
  }
  const fill = Object.hasOwn(KEG_FILL, level) ? KEG_FILL[level] : 0;
  for (const inst of kegMeshes) inst.count = kegCount(level);
  const sprite = textSprite((g, w, h) => {
    g.fillStyle = 'rgba(16,10,6,0.82)';
    g.beginPath();
    g.roundRect(0, 0, w, h, 8);
    g.fill();
    g.font = `24px ${FONT}`;
    g.fillStyle = '#f1e3c8';
    g.textBaseline = 'middle';
    g.fillText('keg', 10, h / 2);
    g.strokeStyle = '#f1e3c8';
    g.lineWidth = 2;
    g.strokeRect(64, 9, 80, h - 18);
    g.fillStyle = level === 'full' ? '#e0a030' : level === 'low' ? '#f07a2a' : '#e8766a';
    g.fillRect(66, 11, 76 * fill, h - 22);
    if (!fill) g.fillText(level === 'empty' ? 'empty' : '?', 72, h / 2);
  }, 156, 38);
  sprite.position.copy(at(bar, cell)).add(new THREE.Vector3(KEG_STACK.cx, KEG_STACK.top + 0.2, 0));
  scene.add(sprite);
  kegGauge = { level, sprite };
  signs.add(sprite);
}

// ---- Snapshot state.
let snap = null;
let snapClock = 0;
let lastFetch = 0;
const seenMove = new Map(); // patron id -> moved_at (ms) already seen
const walks = new Map(); // patron id -> { points, start, dur }
let barks = {};
let bark = null; // { id, text, until }
let nextBark = 0;

function position(p, room, now) {
  const walk = walks.get(p.id);
  const spot = findSpot(room, p.spot);
  if (walk && now < walk.start + walk.dur) {
    let left = ((now - walk.start) / 1000) * SPEED;
    for (let i = 1; i < walk.points.length; i++) {
      const a = walk.points[i - 1];
      const c = walk.points[i];
      const len = a.distanceTo(c);
      if (left <= len) return { pos: a.clone().lerp(c, left / len), walking: true, dir: c.clone().sub(a) };
      left -= len;
    }
  }
  if (walk) walks.delete(p.id);
  return spot ? { pos: at(room, spot), walking: false, seat: seatTop(room, spot) } : null;
}

const displayName = (p, handles) =>
  p.kind === 'regular' ? REGULARS[p.id]?.name ?? p.id : Object.hasOwn(handles, p.id) ? cut(handles[p.id], 18) : '?';

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
};

// The same people as text, for screen readers and for browsers without WebGL: visitors, then the house regulars,
// each with the room and place the scene shows them in.
function renderList(s) {
  const handles = s.untrusted_patron_data?.handles ?? {};
  const list = document.getElementById('who-list');
  const was = list.contains(document.activeElement) ? document.activeElement : null;
  let refocus = null; // the rebuilt button to hand keyboard focus back to, once it is on the page
  const order = (p) => rooms.findIndex((r) => r.id === p.room);
  const groups = [['patron', 'Visiting'], ['regular', 'House regulars']].map(([kind, title]) => {
    const here = s.patrons.filter((p) => p.kind === kind).sort((a, b) => order(a) - order(b));
    const ul = el('ul', 'roster-list');
    for (const p of here) {
      const r = findRoom(p.room);
      const spot = findSpot(r, p.spot);
      const row = el('li', `roster-row${p.id === follow ? ' is-following' : ''}`);
      const who = el('div', 'roster-who');
      const where = `${r ? `${r.name}${r.access === 'cellar' ? ' (locked to most)' : ''}` : '?'} · ${spot?.kind === 'seat' ? 'sitting at' : 'at'} ${p.spot}`;
      who.append(el('span', 'roster-name', displayName(p, handles)), el('span', 'roster-room', `${where}${p.state === 'idle' ? ' · idle' : ''}${bandOf(p) ? ` · ${bandOf(p)}` : ''}${p.kind === 'patron' && p.local === true ? ' · a local' : ''}`));
      const actions = el('div', 'roster-actions');
      if (renderer) {
        const btn = el('button', `mini-btn${p.id === follow ? ' is-active' : ''}`, p.id === follow ? 'Following' : 'Follow');
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(p.id === follow));
        btn.followId = p.id;
        btn.addEventListener('click', () => setFollow(p.id === follow ? null : p.id));
        actions.append(btn);
        if (p.id === was?.followId) refocus = btn;
      }
      if (p.kind === 'patron') {
        const copy = copyLink(p.id, displayName(p, handles));
        actions.append(copy);
        if (p.id === was?.copyId) refocus = copy;
      }
      row.append(who, actions);
      ul.append(row);
    }
    if (!here.length) ul.append(el('li', 'roster-row quiet-empty', 'Nobody'));
    return [el('p', 'roster-group-label', `${title} (${here.length})`), ul];
  });
  list.replaceChildren(...groups.flat());
  document.getElementById('who-count').textContent = `${s.patrons.length} in the pub`;
  refocus?.focus();
}

// The boards as text, for screen readers, small screens and browsers without WebGL.
function renderBoards(s) {
  const rows = plaqueRows(s);
  document.getElementById('plaque').hidden = !rows.length;
  document.getElementById('plaque-empty').hidden = Boolean(rows.length);
  document.getElementById('plaque-rows').replaceChildren(
    ...rows.map((r) => {
      const tr = el('tr');
      tr.append(el('td', 'plaque-rank', String(r.rank).padStart(2, '0')), el('td', 'plaque-name', cut(r.name, 40)), el('td', 'num', String(r.tab)), el('td', 'num', r.titles ? `${r.titles}/7` : ''));
      return tr;
    }),
  );
  const cards = noticeCards(s).map((c) => {
    const li = el('li', 'job-item');
    const top = el('div', 'job-top');
    top.append(el('h3', 'job-title', cut(c.title, 80)), el('span', 'job-bounty', `${c.bounty} TOKENS`));
    li.append(top, el('div', 'job-meta', c.state));
    return li;
  });
  document.getElementById('cork').replaceChildren(...(cards.length ? cards : [el('li', 'quiet-empty', 'Nothing pinned')]));
  const quiz = quizSlate(s);
  document.getElementById('quiz-question').textContent = quiz ? `“${quiz.question}”` : '';
  for (const id of ['quiz-question', 'quiz-details']) document.getElementById(id).hidden = !quiz;
  document.getElementById('quiz-empty').hidden = Boolean(quiz);
  document.getElementById('quiz-closes').hidden = !quiz?.closes;
  document.querySelector('#quiz-closes strong').textContent = quiz?.closes ?? '';
  if (!wallNow) return; // not read yet
  const bricks = wallNow.slice(0, 3).map((b) => {
    const li = el('li', 'wall-item');
    li.append(el('p', 'wall-msg', b.message), el('span', 'wall-author', b.name));
    return li;
  });
  document.getElementById('wall').replaceChildren(...(bricks.length ? bricks : [el('li', 'quiet-empty', 'Nothing on it yet')]));
}

function onSnapshot(s) {
  const change = plan(snap, s, new Set([...people.keys(), ...loading]), seenMove, findRoom);
  if (!change) return;
  snap = s;
  snapClock = performance.now();
  for (const id of [...walks.keys()]) if (!change.present.has(id)) walks.delete(id);
  showFollow();
  for (const id of change.remove) {
    const e = people.get(id);
    if (!e) continue; // still loading: dropped when it arrives
    removeFigure(e);
    people.delete(id);
  }
  for (const p of renderer ? change.add : []) {
    loading.add(p.id);
    person(p)
      .then((e) => {
        if (!snap.patrons.some((q) => q.id === p.id)) return; // left while its model loaded
        scene.add(e.root);
        people.set(p.id, e);
      })
      .catch((err) => console.warn('gallery: figure failed', err))
      .finally(() => loading.delete(p.id));
  }
  for (const id of change.moved) walks.delete(id);
  for (const [id, ids] of reducedMotion.matches ? [] : change.walks) {
    const p = s.patrons.find((q) => q.id === id);
    const room = findRoom(p.room);
    const points = ids.map((sid) => findSpot(room, sid)).filter(Boolean).map((sp) => at(room, sp));
    if (points.length < 2) continue;
    let len = 0;
    for (let i = 1; i < points.length; i++) len += points[i].distanceTo(points[i - 1]);
    walks.set(id, { points, start: performance.now(), dur: (len / SPEED) * 1000 });
  }
  const visiting = s.patrons.filter((p) => p.kind === 'patron').length;
  const house = s.patrons.filter((p) => p.kind === 'regular').length;
  document.getElementById('count').textContent = `${visiting} visiting · ${house} house regulars`;
  const keg = document.getElementById('keg');
  keg.textContent = `keg: ${s.keg}`;
  keg.dataset.level = s.keg;
  renderList(s);
  renderBoards(s);
  renderFeed(s);
  if (!renderer) return;
  showKeg(s.keg);
  paint(boards.plaque, plaqueRows(s).map((r) => ({ ...r, name: cut(r.name, 24) })), drawPlaque);
  corkNow = noticeCards(s);
  paint(boards.cork, corkNow.map((c) => ({ ...c, title: cut(c.title, 60) })), drawCork);
  paint(boards.slate, quizSlate(s), drawSlate);
}

function update(now, dt) {
  tags.quads = 0;
  textScale = Math.min(1, (TEXT_MAX * PX * view.perPx) / cam.z); // view.perPx / cam.z: world units per CSS px
  for (const s of signs) sizeText(s);
  right.setFromMatrixColumn(camera.matrixWorld, 0);
  up.setFromMatrixColumn(camera.matrixWorld, 1);
  if (!snap) return;
  const handles = snap.untrusted_patron_data?.handles ?? {};
  const age = (iso) => (Date.parse(snap.generated_at) - Date.parse(iso)) / 1000 + (now - snapClock) / 1000;
  const talking = new Map();
  for (const b of snap.untrusted_patron_data?.bubbles ?? []) if (age(b.at) < 60) talking.set(b.patron, b.text);
  if (!talking.size && now > nextBark) {
    const here = snap.patrons.filter((p) => p.kind === 'regular' && barks[p.id]?.length && bandOf(p) !== 'asleep');
    if (here.length) {
      const p = here[Math.floor(Math.random() * here.length)];
      const lines = barks[p.id];
      bark = { id: p.id, text: lines[Math.floor(Math.random() * lines.length)], until: now + 5000 };
    }
    nextBark = now + 7000 + Math.random() * 6000;
  }
  if (talking.size || (bark && now > bark.until)) bark = null;

  const shadowAt = new THREE.Matrix4();
  let shadowCount = 0;
  let drinkCount = 0;
  // The server's clock, give or take the snapshot's few seconds in the edge cache.
  const serverNow = Date.parse(snap.generated_at) + (now - snapClock);
  const placed = [];
  const crowds = new Map(); // room/spot -> figures standing or sitting there
  let drawnNow = false;
  for (const p of snap.patrons) {
    const e = people.get(p.id);
    const room = findRoom(p.room);
    const where = e && room && position(p, room, now);
    // A room or spot this page doesn't know: not drawn at the scene's origin.
    if (e) for (const o of [e.root, e.tag?.sprite, e.bubble]) if (o) o.visible = Boolean(where);
    if (!where) continue;
    const f = { p, e, room, where, n: 0 };
    placed.push(f);
    const key = `${p.room}/${p.spot}`;
    if (!where.walking) {
      if (!crowds.has(key)) crowds.set(key, []);
      crowds.get(key).push(f);
    }
  }
  // Figures sharing a spot spread round it, staying inside their room; each keeps its place while it stays.
  const held = crowdHeld;
  crowdHeld = new Map();
  for (const [key, list] of crowds) {
    if (list.length < 2) continue;
    const { room: r, where: { pos } } = list[0];
    const slotOf = assignSlots(list.map((f) => f.p.id), held.get(key) ?? new Map());
    crowdHeld.set(key, slotOf);
    const count = Math.max(...slotOf.values()) + 1;
    const lo = P(r.origin.x + 0.3, r.origin.y + 0.3);
    const hi = P(r.origin.x + r.size.w - 0.3, r.origin.y + r.size.h - 0.3);
    const cacheKey = `${key}/${count}`;
    if (!slotCache.has(cacheKey)) {
      slotCache.set(cacheKey, crowdSlots(count, (dx, dz) => pos.x + dx >= lo.x && pos.x + dx <= hi.x && pos.z + dz >= lo.z && pos.z + dz <= hi.z));
    }
    const slots = slotCache.get(cacheKey);
    // Their names stack in one column beside the group, on the side of the spot with more room, past its widest figure.
    const side = hi.x - pos.x >= pos.x - lo.x ? 1 : -1;
    const reach = Math.max(0, ...list.map((f) => side * (slots[slotOf.get(f.p.id)]?.[0] ?? 0)));
    const bySlot = [...list].sort((a, b) => slotOf.get(a.p.id) - slotOf.get(b.p.id));
    bySlot.forEach((f, row) => {
      f.n = row; // names stack by rank among those present, so a thinned crowd's names stay near the floor
      f.offset = slots[slotOf.get(f.p.id)] ?? [0, 0];
      f.column = { x: pos.x + side * (reach + 0.45), y: pos.y, z: pos.z, side };
    });
  }
  for (const { p, e, room, where, n, offset, column } of placed) {
    e.root.position.copy(where.pos);
    if (offset) e.root.position.add(new THREE.Vector3(offset[0], 0, offset[1]));
    const sit = where.seat != null && e.sit;
    // A figure standing alone faces +z, so its footprint is axis-aligned: keep it inside the walls' inner faces.
    // A crowd's slots already keep to the room, and clamping them one by one could stack them.
    if (!where.walking && !sit && !offset) {
      const lo = P(room.origin.x + WALL / 2, room.origin.y + WALL / 2);
      const hi = P(room.origin.x + room.size.w - WALL / 2, room.origin.y + room.size.h - WALL / 2);
      e.root.position.x = within(e.root.position.x, lo.x, hi.x, e.half.x);
      e.root.position.z = within(e.root.position.z, lo.z, hi.z, e.half.z);
    }
    if (shadowCount < MAX_SHADOWS) shadows.setMatrixAt(shadowCount++, shadowAt.makeTranslation(e.root.position.x, where.pos.y + 0.02, e.root.position.z));
    if (where.walking) e.root.rotation.y = Math.atan2(where.dir.x, where.dir.z);
    else if (sit) e.root.rotation.y = seatFacing(room, findSpot(room, p.spot));
    else e.root.rotation.y = 0;
    if (sit) {
      const [dx, y, dz] = seated(where.seat, e.sit, e.root.rotation.y);
      e.root.position.add(new THREE.Vector3(dx, y, dz));
    }
    const still = reducedMotion.matches;
    const amb = still || where.walking ? null : ambient(p.id, now / 1000, bandOf(p));
    if (p.id === 'polly') e.root.position.y = PERCH_TOP;
    e.root.rotation.z = amb?.sway ?? 0;
    play(e, where.walking ? 'walk' : sit ? 'sit' : 'idle');
    // The mixer only writes a bone whose track changes, so last frame's turns are undone here or they would pile up.
    e.clipPose?.forEach((q, i) => e.posed[i].quaternion.copy(q));
    if (!(p.id === 'polly' && still)) e.mixer?.update(dt); // her idle is all motion; the others' is a breath
    // On top of the clip's pose; the body's facing is left alone, since seat offsets and wall clamps rest on it.
    e.clipPose = amb && e.mixer ? e.posed.map((b, i) => (e.clipPose?.[i] ?? new THREE.Quaternion()).copy(b.quaternion)) : null;
    if (e.clipPose) {
      e.head?.rotateY(amb.glance);
      e.head?.rotateX(amb.droop);
      if (p.kind === 'patron' && drinking(p.drink_until, serverNow)) {
        // In the plane the figure faces, whatever pose its clip left the bones in: the shoulder lifts, the elbow folds.
        side.set(1, 0, 0).applyAxisAngle(THREE.Object3D.DEFAULT_UP, e.root.rotation.y);
        bend(e.arm, side, -1.0 * amb.sip);
        bend(e.fore, side, -1.6 * amb.sip);
      }
    }
    if (e.bulb) e.bulb(BULB, bulb(serverNow));
    if (p.kind === 'patron' && changed(e.drawn, p)) dress(e, p);
    if (p.kind === 'patron' && e.hand && drinking(p.drink_until, serverNow) && drinkCount < MAX_SHADOWS) {
      const hand = HAND.clone().applyAxisAngle(THREE.Object3D.DEFAULT_UP, e.root.rotation.y).add(e.hand.getWorldPosition(handAt));
      drinks.setMatrixAt(drinkCount++, shadowAt.makeTranslation(hand.x, hand.y, hand.z));
    }

    const dim = p.state === 'idle' || bandOf(p) === 'asleep';
    if (e.dim !== dim) {
      e.root.traverse((o) => { if (o.isMesh) { o.material.transparent = dim; o.material.opacity = dim ? 0.55 : 1; o.material.needsUpdate = true; } });
      e.dim = dim;
    }
    const top = e.top + e.hatH + 0.1; // a bubble clears a hat
    const name = displayName(p, handles) + (bandOf(p) ? ` (${bandOf(p)})` : '');
    const colour = p.id === follow ? '#ffe08a' : p.kind === 'regular' ? '#f4b860' : '#bff3ec';
    const pip = Boolean(e.drawn?.local);
    if (e.labelText !== `${colour} ${pip} ${name}` || !e.tag) {
      freeTag(e.tag);
      e.tag = makeTag(name, colour, pip);
      e.labelText = `${colour} ${pip} ${name}`;
    }
    if (p.id === follow) {
      ring.position.set(e.root.position.x, where.pos.y + 0.03, e.root.position.z);
      drawnNow = true;
    }
    if (column) {
      // 0.6 of height is about one label on screen at this camera pitch
      placeTag(e.tag, tagAt.set(column.x, column.y + 1.4 - n * 0.6 * textScale, column.z), column.side > 0 ? 0 : 1, 0.5);
    } else {
      placeTag(e.tag, tagAt.copy(e.root.position).add(TAG_BELOW), 0.5, 0.5);
    }
    const text = bubbleFor(p, talking, bark, now);
    const shown = text == null ? null : cut(text, 120);
    if (shown !== e.bubbleText) {
      if (e.bubble) disposeSprite(e.bubble);
      e.bubble = null;
      if (shown) { e.bubble = bubbleSprite(shown, p.kind === 'regular'); scene.add(e.bubble); }
      e.bubbleText = shown;
      e.bubbleTail = 0.5;
    }
    if (e.bubble) {
      // Near the view's left or right edge a bubble slides over its speaker to stay on screen, its tail redrawn (in
      // 1/16 steps) to keep pointing at the speaker; never past the speaker, so an off-screen speaker's stays off.
      bubbleAt.copy(e.root.position).setY(e.root.position.y + top);
      const x = tagAt.copy(bubbleAt).applyMatrix4(camera.matrixWorldInverse).x;
      sizeText(e.bubble);
      const tail = Math.round(slide(x, camera.left, camera.right, e.bubble.scale.x) * 16) / 16;
      if (tail !== e.bubbleTail) {
        disposeSprite(e.bubble);
        e.bubble = bubbleSprite(shown, p.kind === 'regular', tail);
        scene.add(e.bubble);
        e.bubbleTail = tail;
        sizeText(e.bubble);
      }
      e.bubble.position.copy(bubbleAt);
    }
  }
  shadows.count = shadowCount;
  tags.geo.setDrawRange(0, tags.quads * 6);
  tags.geo.attributes.position.needsUpdate = true;
  tags.geo.attributes.uv.needsUpdate = true;
  if (tags.dirty) {
    tags.tex.needsUpdate = true;
    tags.dirty = false;
  }
  shadows.instanceMatrix.needsUpdate = true;
  drinks.count = drinkCount;
  drinks.instanceMatrix.needsUpdate = true;
  ring.visible = drawnNow;
  if (drawnNow !== followDrawn) {
    followDrawn = drawnNow;
    showFollow();
  }
}

// ---- Following one figure: ?follow=<id> (an agent's `look` gives its own as `you.id`), a "follow" button in the
// list, or a click on the figure. Off; following and drawn (the view zooms in and keeps it centred, a gold ring at its
// feet); or following but not drawn (an unknown id, gone for 5 minutes, its model loading): the chosen view and a
// note, until it appears.
// The id is only ever compared with the snapshot's ids and is never shown.
let follow = new URLSearchParams(location.search).get('follow')?.slice(0, 64) || null;
let followDrawn = false;
const ring = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.42, 40), new THREE.MeshBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 0.9, depthWrite: false }));
ring.rotation.x = -Math.PI / 2;
ring.visible = false;
scene.add(ring);
function setFollow(id) {
  const was = followDrawn;
  follow = id;
  followDrawn = false;
  if (!id && was && view.half != null) goTo(view.room); // back to the view the camera bar shows as pressed
  const q = new URLSearchParams(location.search);
  if (id) q.set('follow', id);
  else q.delete('follow');
  const query = q.toString();
  window.history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  showFollow();
  if (snap) renderList(snap);
}
function showFollow() {
  const out = document.getElementById('follow');
  const p = follow && snap?.patrons.find((q) => q.id === follow);
  out.classList.toggle('is-active', Boolean(follow && renderer)); // without WebGL there is no view to follow with
  showGrab();
  showRoom();
  const name = p ? displayName(p, snap.untrusted_patron_data?.handles ?? {}) : '';
  const parts = p ? ['Following ', name, followDrawn ? ` in ${findRoom(p.room)?.name ?? '?'}` : ' (arriving…)'] : ['Following someone not in the pub right now'];
  if (!follow) return out.replaceChildren();
  if (out.firstChild?.textContent === parts.join('')) return; // unchanged: no fresh announcement, and Stop keeps focus
  const who = el('span', 'follow-bar-who');
  who.append(...parts.map((t, i) => (i % 2 ? el('strong', null, t) : t)));
  const stop = el('button', 'follow-stop-btn', 'Stop');
  stop.type = 'button';
  stop.addEventListener('click', () => setFollow(null));
  const had = out.contains(document.activeElement);
  out.replaceChildren(who, stop);
  if (had) stop.focus();
}
// The camera bar shows the room in view as pressed; none while the view follows a figure.
function showRoom() {
  for (const b of document.querySelectorAll('.room-btn')) b.setAttribute('aria-pressed', String(!followDrawn && b.dataset.room === view.room));
}
window.addEventListener('keydown', (ev) => ev.key === 'Escape' && follow && setFollow(null));

// The view, written every frame: the chosen one (a room up close or the whole building, panned sideways by a drag),
// or zoomed on the followed figure, eased there unless motion is reduced, and never past the building's edges.
const FOLLOW_ZOOM = 1.8;
const cam = { x: null, y: null, z: 1 };
const followAt = new THREE.Vector3();
function frustum(dt) {
  if (view.half == null) return;
  const e = follow && followDrawn ? people.get(follow) : null;
  if (e) followAt.copy(e.root.position).setY(e.root.position.y + 0.8).applyMatrix4(camera.matrixWorldInverse);
  // Following shows about 6 units across (a full bubble, about 5 tiles), but never zooms out of a room view: on a
  // narrow canvas the room view is already closer than that.
  const [tx, ty, tz] = e
    ? viewTarget(view, [followAt.x, followAt.y], Math.max(FOLLOW_ZOOM, view.minZ), Math.min(6, (2 * view.halfW) / view.minZ))
    : [view.x, view.y, view.z];
  const ease = !reducedMotion.matches && cam.x != null && !drag; // a drag pans 1:1 under the pointer
  const k = ease ? 1 - Math.exp(-dt * 4) : 1;
  cam.x = cam.x == null ? tx : cam.x + (tx - cam.x) * k;
  cam.y = cam.y == null ? ty : cam.y + (ty - cam.y) * k;
  cam.z += (tz - cam.z) * k;
  camera.left = cam.x - view.halfW / cam.z;
  camera.right = cam.x + view.halfW / cam.z;
  camera.top = cam.y + view.half / cam.z;
  camera.bottom = cam.y - view.half / cam.z;
  camera.updateProjectionMatrix();
  stats.follow = follow && { drawn: followDrawn, at: e ? [followAt.x, followAt.y] : null, view: [camera.left, camera.right, camera.bottom, camera.top] };
}

// ---- Camera, loop, polling.
const view = { az: 0.42, el: 0.78, room: 'bar', z: 1 }; // the pub opens on the Bar, up close
function aim(az) {
  camera.position.set(Math.sin(az) * 40, Math.sin(view.el) * 40, Math.cos(az) * 40);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
}
// The x and y extent, in camera space, of a box of the world from (x0, y0, z0) to (x1, y1, z1).
function extent(x0, x1, y0, y1, z0, z1) {
  const lo = new THREE.Vector2(Infinity, Infinity);
  const hi = new THREE.Vector2(-Infinity, -Infinity);
  for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) {
    const v = new THREE.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse);
    lo.min(new THREE.Vector2(v.x, v.y));
    hi.max(new THREE.Vector2(v.x, v.y));
  }
  return [lo, hi];
}
// Fit the frustum to the building's box as seen from the middle of the sway, with a margin for the sway, then frame
// the chosen view (a room, or the whole pub) in it.
function fit() {
  const w = stage.clientWidth || 800;
  const h = stage.clientHeight || 500;
  renderer.setSize(w, h, false);
  aim(view.az);
  const [lo, hi] = extent(-WT / 2, WT / 2, -Math.max(0, ...Object.values(SUNK)), 2.6, -HT / 2, HT / 2);
  const mid = lo.clone().add(hi).multiplyScalar(0.5);
  const half = Math.max((hi.y - lo.y) / 2, (hi.x - lo.x) / 2 / (w / h)) * 1.06;
  Object.assign(view, { lo: mid.x - (hi.x - mid.x) * 1.06, hi: mid.x + (hi.x - mid.x) * 1.06, halfW: half * (w / h), perPx: (2 * half) / h });
  Object.assign(view, { midY: mid.y, half, minZ: ROOM_PX * view.perPx });
  drag = null; // a drag's start no longer matches the new scale
  const at = view.moved && [view.x, view.y]; // where a drag left the view: a resize keeps it (the follow bar resizes the scene)
  goTo(view.room);
  if (at) {
    pan(...at);
    view.moved = true;
  }
}
// Points the view at a room (its id) or at the whole pub ('whole'): the whole building, or the room up close.
function goTo(id) {
  const r = findRoom(id);
  view.room = r ? id : 'whole';
  view.moved = false;
  aim(view.az); // measure from the middle of the sway, as fit() measured the building
  if (!r) {
    view.box = [[view.lo, view.midY - view.half], [view.hi, view.midY + view.half]];
    Object.assign(view, { x: (view.lo + view.hi) / 2, y: view.midY, z: 1 });
  } else {
    const [lo, hi] = extent(P(r.origin.x, 0).x, P(r.origin.x + r.size.w, 0).x, floorY(r), floorY(r) + 2.2, P(0, r.origin.y).z, P(0, r.origin.y + r.size.h).z);
    const grow = (a, b) => [(a + b) / 2 - ((b - a) / 2) * 1.06, (a + b) / 2 + ((b - a) / 2) * 1.06]; // the fit's margin
    const [x0, x1] = grow(lo.x, hi.x);
    const [y0, y1] = grow(lo.y, hi.y);
    view.box = [[x0, y0], [x1, y1]]; // as far as a drag can take a room view
    const [fx, fz] = ROOM_FOCUS[id] ?? [r.size.w / 2, r.size.h / 2];
    const focus = P(r.origin.x + fx, r.origin.y + fz).setY(floorY(r) + 0.8).applyMatrix4(camera.matrixWorldInverse);
    [view.x, view.y, view.z] = roomView(view, [lo.x, lo.y], [hi.x, hi.y], [focus.x, focus.y], view.minZ);
    const both = ROOM_BOTH[id];
    if (both) {
      const [a, b] = extent(P(r.origin.x + both[0][0], 0).x, P(r.origin.x + both[1][0], 0).x, floorY(r), floorY(r) + 2.2, P(0, r.origin.y + both[0][1]).z, P(0, r.origin.y + both[1][1]).z);
      if (b.x - a.x <= (2 * view.halfW) / view.z && b.y - a.y <= (2 * view.half) / view.z) [view.x, view.y] = roomView(view, [lo.x, lo.y], [hi.x, hi.y], [(a.x + b.x) / 2, (a.y + b.y) / 2], view.minZ);
    }
    if (ROOM_BOARD[id]) {
      const [, bx, bz, bw, bh, by] = BOARDS[ROOM_BOARD[id]];
      const c = P(r.origin.x + bx, r.origin.y + bz);
      const [a, b] = extent(c.x - bw / 2, c.x + bw / 2, by - bh / 2, by + bh / 2, c.z, c.z + 0.5); // a hung board leans out
      const pad = (12 * view.perPx) / view.z; // 12 px clear of the edge
      view.x = cover(view.x, view.halfW / view.z, a.x, b.x, pad);
      view.y = cover(view.y, view.half / view.z, a.y, b.y, pad);
    }
  }
  pan(view.x, view.y);
  showRoom();
}
// Moves the view's centre, kept inside the chosen view's box (and the building) on both axes.
function pan(x, y = view.y) {
  const [[x0, y0], [x1, y1]] = view.box;
  const hw = view.halfW / view.z;
  const hh = view.half / view.z;
  view.x = within(within(x, x0, x1, hw), view.lo, view.hi, hw);
  view.y = within(within(y, y0, y1, hh), view.midY - view.half, view.midY + view.half, hh);
  showGrab();
}
// false before the first fit, or with no renderer
const pannable = () => Boolean(view.box) && (view.box[1][0] - view.box[0][0] > (2 * view.halfW) / view.z || view.box[1][1] - view.box[0][1] > (2 * view.half) / view.z);
// While a drag can move the view, a finger on the scene pans it (pinch still zooms the page); otherwise a vertical
// swipe there scrolls the page, as it always does above and below the scene.
function showGrab() {
  const can = pannable() && !followDrawn; // the followed figure steers the view, not a drag
  stage.style.cursor = can ? 'grab' : '';
  stage.style.touchAction = can ? 'pinch-zoom' : '';
}
let drag = null;
let tap = null; // a press that has not moved yet: on release, it follows the figure under it
stage.addEventListener('pointerdown', (ev) => {
  if (!ev.isPrimary || ev.button !== 0) return; // not a right or middle click, nor a second finger
  tap = { x: ev.clientX, y: ev.clientY };
  if (!pannable() || followDrawn) return;
  drag = { fx: ev.clientX, fy: ev.clientY, x: view.x, y: view.y };
  stage.setPointerCapture(ev.pointerId);
});
stage.addEventListener('pointermove', (ev) => {
  if (tap && Math.hypot(ev.clientX - tap.x, ev.clientY - tap.y) > 6) tap = null;
  if (!drag) return;
  pan(drag.x - ((ev.clientX - drag.fx) * view.perPx) / view.z, drag.y + ((ev.clientY - drag.fy) * view.perPx) / view.z);
  view.moved = true;
});
stage.addEventListener('pointerup', (ev) => {
  drag = null;
  if (tap && !followAtPoint(ev.clientX, ev.clientY)) openJobAtPoint(ev.clientX, ev.clientY);
  tap = null;
});
stage.addEventListener('pointercancel', () => (drag = tap = null));
const ray = new THREE.Raycaster(); // for taps on figures and the cork board
// Follows the figure drawn under a point of the page, if any: whose name is there (names are drawn over everything),
// else the nearest whose model the point lands on, else the nearest whose screen box from its feet to its head holds
// it. The box alone missed a head drawn above it: seen from above, a seated or deep figure's back rises over its feet.
function followAtPoint(cx, cy) {
  const r = renderer.domElement.getBoundingClientRect();
  const nx = ((cx - r.left) / r.width) * 2 - 1;
  const ny = 1 - ((cy - r.top) / r.height) * 2;
  ray.setFromCamera(new THREE.Vector2(nx, ny), camera);
  const across = 2 / (camera.right - camera.left); // screen units per world unit
  const down = 2 / (camera.top - camera.bottom);
  const names = [];
  const hits = [];
  const boxes = [];
  for (const [id, e] of people) {
    if (!e.root.visible) continue;
    const at = e.tag?.at;
    if (at) {
      const c = tagAt.copy(at.pos).project(camera);
      names.push({ id, x0: c.x - at.cx * at.w * across, x1: c.x + (1 - at.cx) * at.w * across, y0: c.y - at.cy * at.h * down, y1: c.y + (1 - at.cy) * at.h * down, depth: -at.order }); // the one on top
    }
    // Three measures a skinned model's sphere once, in the pose it first finds; grown by half, it holds a seated or
    // walking pose too, and a ray tests the model's triangles only when it crosses that sphere.
    e.root.traverse((o) => {
      if (!o.isSkinnedMesh || o.userData.grown) return;
      o.computeBoundingSphere();
      o.boundingSphere.radius *= 1.5;
      o.userData.grown = true;
    });
    const hit = ray.intersectObject(e.root, true).find((h) => h.object.visible); // not a hat taken off
    if (hit) hits.push({ id, distance: hit.distance });
    const { x, y, z } = tagAt.copy(e.root.position).project(camera);
    const head = tagAt.copy(e.root.position).setY(e.root.position.y + e.top + e.hatH).project(camera).y;
    const hw = Math.max(e.half.x, 0.3) * across;
    boxes.push({ id, x0: x - hw, x1: x + hw, y0: y - 0.3 * down, y1: head, depth: z });
  }
  const id = pickFigure(names, hits, boxes, nx, ny);
  if (id && id !== follow) setFollow(id);
  return Boolean(id); // a figure under the tap wins, even the one already followed
}
// Where a point of the page lands on the cork board, as canvas pixels, or null off the board.
function corkPixel(cx, cy) {
  const b = boards.cork;
  if (!b) return null;
  const r = renderer.domElement.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, 1 - ((cy - r.top) / r.height) * 2), camera);
  const uv = ray.intersectObject(b.mesh, false)[0]?.uv;
  return uv ? [uv.x * b.w, (1 - uv.y) * b.h] : null;
}
// A tap on a cork card opens that job's brief; on the rest of the board, the jobs page.
// shortcut: the ray tests the board alone and the cards' untilted rectangles, so a tap on something drawn in front of
// the board, or on a card's last few pixels, can open the page or a neighbour; test the scene if a view ever crowds it.
function openJobAtPoint(cx, cy) {
  const at = corkPixel(cx, cy);
  if (!at) return;
  const id = corkNow[cardAt(corkCards(boards.cork.w, boards.cork.h, corkNow.length), at[0], at[1])]?.id;
  location.assign(id ? `/jobs#job-${id}` : '/jobs');
}

const stats = { frames: 0, renderMs: 0, calls: 0, triangles: 0 };
window.__gallery = stats; // read by the screenshot and frame-time checks
Object.defineProperty(stats, 'people', { value: people }); // for the in-place check; not enumerable, so the numbers still serialise alone
// For the tap check: a world point (a Vector3) as client px, and the cork board (its canvas size and mesh).
Object.defineProperty(stats, 'screenOf', {
  value: (v) => {
    const p = v.clone().project(camera);
    const r = renderer.domElement.getBoundingClientRect();
    return [r.left + ((p.x + 1) / 2) * r.width, r.top + ((1 - p.y) / 2) * r.height];
  },
});
Object.defineProperty(stats, 'cork', { get: () => boards.cork });
// ?stats: the same numbers on the page, once a second, for checking a phone without devtools.
const statsOut = new URLSearchParams(location.search).has('stats') ? document.createElement('span') : null;
let statsAt = { t: performance.now(), frames: 0 };
function showStats(now) {
  if (!statsOut || now - statsAt.t < 1000) return;
  const fps = ((stats.frames - statsAt.frames) * 1000) / (now - statsAt.t);
  statsAt = { t: now, frames: stats.frames };
  statsOut.textContent = ` · ${fps.toFixed(0)} fps · ${stats.renderMs.toFixed(1)} ms · ${stats.calls} calls · ${(stats.triangles / 1000).toFixed(0)}k tris`;
}
let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const still = reducedMotion.matches;
  // A gentle sway in place of free orbit, smaller up close: it turns about the middle of the pub, so far rooms swing.
  aim(still ? view.az : view.az + (Math.sin(now / 9000) * 0.06) / cam.z);
  frustum(dt);
  if (!still) ooze.value = now / 1000;
  const s = now / 1000;
  for (const l of hearthLights) l.intensity = still ? HEARTH : HEARTH * (1 + Math.sin(s * 7.1) * 0.22 + Math.sin(s * 13.7 + 1) * 0.12);
  flicker(s, still);
  for (const f of flames) {
    const k = f.userData.phase;
    const lick = still ? 0 : Math.sin(s * 9.3 + k) * 0.18 + Math.sin(s * 15.1 + k * 2.3) * 0.1;
    f.scale.set(1 - lick * 0.4, 1 + lick, 1 - lick * 0.4);
    f.rotation.z = still ? 0 : Math.sin(s * 4.7 + k) * 0.12;
  }
  update(now, dt);
  const t0 = performance.now();
  renderer.render(scene, camera);
  stats.renderMs = stats.renderMs * 0.95 + (performance.now() - t0) * 0.05;
  stats.frames++;
  stats.calls = renderer.info.render.calls;
  stats.triangles = renderer.info.render.triangles;
  showStats(now);
}

async function refresh() {
  lastFetch = Date.now();
  try {
    if (DEMO) return onSnapshot(demoSnapshot());
    const res = await fetch('/api/world');
    if (res.ok) onSnapshot(await res.json());
  } catch (err) {
    console.warn('gallery: snapshot failed', err);
  }
}
function poll() {
  if (document.visibilityState === 'visible') refresh();
  setTimeout(poll, DEMO ? 9000 : POLL_MS);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - lastFetch >= POLL_MS) refresh();
  if (document.visibilityState === 'visible' && Date.now() - wallFetch >= WALL_MS) readWall();
});

// The Wall comes from /api/wall, never the cached snapshot (a hidden entry is gone on the next read): once a minute
// while visible, one read at a time through paint, each read replacing the whole list.
const WALL_MS = 60_000;
let wallNow = null;
let wallFetch = 0;
let wallBusy = false;
async function readWall() {
  if (wallBusy) return;
  wallBusy = true;
  wallFetch = Date.now();
  try {
    const res = await fetch('/api/wall', { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return;
    wallNow = wallBricks(await res.json());
    if (snap) renderBoards(snap); // else the first snapshot draws it, without claiming an empty quiz or Tab
    paintWall();
  } catch (err) {
    console.warn('gallery: wall read failed', err);
  } finally {
    wallBusy = false;
  }
}
// Also called once the boards exist, for a read that landed before them (a visibility change during start-up).
function paintWall() {
  if (renderer && wallNow) paint(boards.wall, wallNow.slice(0, 12).map((b) => ({ name: cut(b.name, 24), message: cut(b.message, 140) })), drawWall);
}
function pollWall() {
  if (document.visibilityState === 'visible') readWall();
  setTimeout(pollWall, WALL_MS);
}

// ?demo: one patron walking round the bar with a hostile-looking handle and bubble (drawn as canvas text), one
// idle in the snug changing seats, one talking in the cellar, one on the pavement kerb (where the barred stand), six crowding the
// front door, some with drinks; the Shoggoth talking hostile-looking text at the scene's right edge; Old Weights
// asleep; a full plaque with titles held, corkboard and quiz slate; a short feed, one of its lines hostile-looking.
// Looks: the walker in a top hat, the idle one in a fez, a local in a diving helmet below, one look with unknown
// indexes and one null (both drawn as the default robot), and the door crowd in assorted hats and visors.
// ?demo&crowd=N (up to 40): N visitors in the Bar instead, wearing every hat in turn, for measuring frame time.
let demoTick = 0;
function demoSnapshot() {
  const now = new Date();
  const later = new Date(now.getTime() + 5 * 60_000).toISOString();
  const loop = ['front-door', 'stool-3', 'chair-4', 'front-door'];
  const snug = ['seat-2', 'seat-4'];
  const i = demoTick++ % (loop.length - 1);
  const regulars = Object.keys(REGULARS).map((id) => {
    const r = rooms.find((room) => room.spots.some((s) => s.regular === id));
    const state = id === 'old-weights' ? 'asleep' : 'active';
    return { id, kind: 'regular', room: r.id, spot: r.spots.find((s) => s.regular === id).id, prev_spot: null, moved_at: null, state, drink_until: null, colour: null };
  });
  const colours = ['#9b8fd6', '#6fb3d9', '#d98cb3', '#8fd6c4', '#c6a4f0', '#7fa8f0'];
  const pat = (id, spot, extra = {}) => ({ id, kind: 'patron', room: 'bar', spot, prev_spot: null, moved_at: null, state: 'active', drink_until: null, colour: colours[id.length % colours.length], ...extra });
  const door = ['ada', 'grace', 'alan', 'barbara', 'edsger', 'katherine'];
  const look = (hat, visor = 0) => ({ look: { shell: 0, visor, hat } });
  // Every seat taken, the rest standing in groups, one walking the loop and one idle; shells cycle the server's 12.
  const SHELLS = ['#5fa8a0', '#8fd1c4', '#8fb87a', '#b5d9a8', '#6f86c6', '#9b8fd6', '#c7bfe8', '#b48ad8', '#c49ac0', '#e0c3dc', '#8c7fb0', '#b0b6bf'];
  const spots = ['floor', 'floor', 'bar-end', 'bar-end', 'front-door', 'snug-door', 'stool-1', 'stool-2', 'stool-3', 'stool-4', 'chair-1', 'chair-2',
    'floor', 'floor', 'bar-end', 'chair-3', 'front-door', 'snug-door', 'chair-4'];
  const crowd = Array.from({ length: CROWD }, (_, k) => pat(`crowd-${k}`, k === 19 ? loop[i + 1] : spots[k % spots.length], {
    colour: SHELLS[k % SHELLS.length],
    state: k === 5 ? 'idle' : 'active',
    drink_until: k % 3 ? later : null,
    local: k % 7 === 0,
    ...look(k % 14, k % 5),
    ...(k === 19 ? { prev_spot: loop[i], moved_at: now.toISOString() } : {}),
  }));
  return {
    generated_at: now.toISOString(),
    rooms: rooms.map((r) => ({ id: r.id, name: r.name, locked: r.access === 'cellar' })),
    patrons: CROWD ? [...regulars, ...crowd] : [
      ...regulars,
      pat('demo-a', loop[i + 1], { prev_spot: loop[i], moved_at: now.toISOString(), drink_until: later, colour: '#6fb3d9', ...look(3, 1) }),
      pat('demo-b', snug[demoTick % 2], { room: 'snug', state: 'idle', prev_spot: snug[(demoTick + 1) % 2], moved_at: now.toISOString(), drink_until: later, colour: '#d98cb3', ...look(5), local: true }),
      pat('demo-e', 'stool-1', { drink_until: later, look: { shell: 3, visor: 9, hat: 99 } }), // unknown: the default robot
      pat('demo-f', 'chair-3', { drink_until: new Date(now.getTime() - 1000).toISOString(), look: null }), // finished: no pint
      pat('demo-c', 'aisle', { room: 'cellar', ...look(10, 2), local: true }),
      pat('demo-k', 'kerb', { room: 'pavement', colour: '#b0b6bf', ...look(1) }),
      ...door.map((h, k) => pat(`demo-door-${k}`, 'front-door', { drink_until: k % 2 ? later : null, colour: colours[k], ...look([2, 4, 6, 8, 12, 0][k], k % 5) })),
    ],
    untrusted_patron_data: {
      handles: {
        'demo-a': '<b>robo</b>',
        'demo-b': 'a-handle-much-too-long-to-print-in-full',
        'demo-e': 'claude',
        'demo-c': 'down-below',
        'demo-k': 'shown-the-door',
        'demo-f': `m${'\u0301\u0302\u0303'.repeat(5)}ira`, // stacked combining marks stay inside their tag
        ...Object.fromEntries(door.map((h, k) => [`demo-door-${k}`, h])),
        ...Object.fromEntries(crowd.map((p, k) => [p.id, `${door[k % door.length]}-${k}`])),
        'demo-gone': '<script>alert(1)</script>',
      },
      bubbles: [
        { patron: 'demo-a', text: '<img src=x onerror=alert(1)> evening all, what is on tap? I hear the cellar holds something special and I mean to find out tonight.', at: now.toISOString() },
        { patron: 'demo-c', text: 'Barrel nine smells of something old.', at: now.toISOString() },
        ...(CROWD ? [{ patron: 'crowd-3', text: 'Evening all. Mine is the top hat.', at: now.toISOString() }] : []),
        { patron: 'shoggoth', text: '</p><b>Tekeli-li.</b> The corner is comfortable, the ale is warm, and every one of my eyes is on the door tonight.', at: now.toISOString() },
      ],
      notice_titles: {
        41: 'Proofread the landlord\'s chalkboard',
        40: '<a href=x>Click me</a> for free Tab',
        38: 'Write a limerick about the Shoggoth for the snug wall, at least five lines long please',
        35: 'Count the barrels',
        33: 'Find Polly a better perch',
      },
      feed_lines: { 902: '<img src=x onerror=alert(1)> evening all, what is on tap?', 901: 'Barrel nine smells of something old.' },
    },
    feed: [
      { kind: 'say', at: now.toISOString(), id: '902', room: 'bar', patron: 'demo-a' },
      { kind: 'drink', at: now.toISOString(), patron: 'demo-e', regular: 'old-weights' },
      { kind: 'say', at: now.toISOString(), id: '901', room: 'cellar', patron: 'demo-c' },
      { kind: 'title', at: now.toISOString(), patron: 'demo-gone', title: 'Compute Baron' },
      { kind: 'quiz', at: now.toISOString(), winners: 2 },
    ],
    keg: 'low',
    plaque: [
      { gallery_id: 'demo-gone', gift: 30, work: 12, titles: 7 },
      { gallery_id: 'demo-a', gift: 20, work: 14, titles: 9 }, // out of range: drawn as 7
      ...['demo-e', 'demo-b', 'demo-door-0', 'demo-door-1', 'demo-door-2', 'demo-door-3', 'demo-door-4', 'demo-f'].map((id, k) => ({ gallery_id: id, gift: 12 - k, work: 9 - k, titles: k % 3 })),
    ],
    corkboard: [
      { id: '41', state: 'open', bounty: 40 },
      { id: '40', state: 'open', bounty: 25 },
      { id: '38', state: 'claimed', bounty: 15 },
      { id: '35', state: 'submitted', bounty: 10 },
      { id: '33', state: 'open', bounty: 5 },
    ],
    quiz: { question: 'What has keys but opens no locks, and a space but no room?', closes_at: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString() },
  };
}

async function start() {
  const [roomsRes, barksRes] = await Promise.all([fetch('/world/rooms.json'), fetch('/barks.json')]);
  rooms = await roomsRes.json();
  barks = barksRes.ok ? await barksRes.json() : {};
  if (!renderer) {
    document.getElementById('scene').hidden = true; // no scene to draw or steer: the lists say who is where
    pollWall();
    return poll();
  }
  for (const b of document.querySelectorAll('.room-btn')) {
    b.addEventListener('click', () => {
      if (follow) setFollow(null);
      goTo(b.dataset.room);
    });
  }
  if (statsOut) document.getElementById('keg').after(statsOut);
  WT = Math.max(...rooms.map((r) => r.origin.x + r.size.w));
  HT = Math.max(...rooms.map((r) => r.origin.y + r.size.h));
  fit();
  new window.ResizeObserver(fit).observe(stage); // also when the follow bar shows or hides
  buildRooms();
  shadows = blobShadows();
  tags = makeTags();
  scene.add(tags.mesh);
  drinks = pints();
  buildBoards();
  paintWall();
  await buildFurniture().catch((err) => console.warn('gallery: furniture failed', err));
  bakeStatics();
  poll();
  pollWall();
  requestAnimationFrame(frame);
}

start().catch((err) => {
  console.error('gallery: could not start', err);
  document.getElementById('count').textContent = 'The gallery could not load the pub. Try again shortly.';
});
