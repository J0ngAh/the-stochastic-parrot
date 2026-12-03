// The spectator gallery in 3D: draws the rooms from /world/rooms.json and the people in them from /api/world
// (docs/world-contract.md). Everything a patron wrote (handles, bubbles) reaches the page only through canvas
// fillText (CanvasTexture sprites) or textContent, never as markup. Snapshot fields it does not know are ignored.
import * as THREE from 'three';
import { GLTFLoader } from './vendor/three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from './vendor/three/addons/utils/BufferGeometryUtils.js';
import { clone as cloneRig } from './vendor/three/addons/utils/SkeletonUtils.js';
import { route } from './path.js';

const POLL_MS = 15_000;
// A client-side fixture for checking walks and bubbles without a server: no network, no writes.
const DEMO = new URLSearchParams(location.search).has('demo');
const SPEED = DEMO ? 1.2 : 4; // tiles per second
const FONT = 'ui-monospace, Menlo, Consolas, monospace';
const PX = 96; // text canvas pixels per world unit (one tile)
const CHAR_SCALE = 1.7; // Kenney mini characters are ~0.67 units tall
const SEAT_LIFT = 0.35; // the `sit` clip sits on the ground; raise seated figures onto the stool or chair
const MAX_SHADOWS = 256;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// Server-owned display names of the house regulars, and their placeholder figures.
const REGULARS = {
  polly: { name: 'Polly' },
  'old-weights': { name: 'Old Weights', model: 'character-male-e' },
  shoggoth: { name: 'The Shoggoth', model: 'character-alien', tint: 0x7fd18a },
  temperature: { name: 'Temperature', model: 'character-female-a' },
  tiny: { name: 'Tiny', model: 'character-raider', tint: 0x9a9aa4 },
};
const PATRON_MODEL = 'character-robot';
const FLOORS = { pavement: 0x5d5f66, bar: 0x6e4b2e, snug: 0x5b2f2b, cellar: 0x3b3835 };
// Rooms' sprite cells (world/README.md) mapped to Kenney Furniture Kit models, or to primitives where the kit has
// nothing (barrels, perch, hearth, torches, ladder, candle). `fit` is the footprint in tiles, `turn` quarter turns.
const FURNITURE = {
  '19,17': { m: 'bookcaseOpen', fit: 1 }, '20,17': { m: 'bookcaseOpen', fit: 1 }, '21,17': { m: 'bookcaseOpen', fit: 1 },
  '0,17': { m: 'kitchenBar', fit: 1 }, '1,17': { m: 'kitchenBar', fit: 1 }, '2,17': { m: 'kitchenBar', fit: 1 },
  '3,17': { m: 'kitchenBar', fit: 1 }, '4,17': { m: 'kitchenBar', fit: 1 }, '5,17': { m: 'kitchenBar', fit: 1 },
  '6,17': { m: 'kitchenBar', fit: 1 },
  '16,3': { m: 'stoolBar', fit: 0.45 },
  '0,7': { m: 'loungeChair', fit: 1, turn: 0 },
  '0,2': { m: 'chair', fit: 0.5, turn: 0 }, '1,2': { m: 'chair', fit: 0.5, turn: 2 },
  '0,11': { m: 'table', fit: 0.95 },
  '4,4': { m: 'table', fit: 2.6, dx: 1 }, '5,4': null, '6,4': null, // the Snug's long table, three cells
  '4,8': { m: 'benchCushion', fit: 0.9, turn: 2 }, '5,8': { m: 'benchCushion', fit: 0.9, turn: 2 },
  '6,8': { m: 'benchCushion', fit: 0.9, turn: 2 }, '7,8': { m: 'benchCushion', fit: 0.9, turn: 2 },
  '16,0': { m: 'pottedPlant', fit: 0.7 }, '17,0': { m: 'pottedPlant', fit: 0.7 },
  '19,4': { m: 'lampRoundFloor', fit: 0.4 }, '19,5': null,
  '22,4': { p: 'barrel', colour: 0x7a4a26 }, '21,4': { p: 'barrel', colour: 0x5a6a78 },
  '17,6': { p: 'perch' },
  '14,14': { p: 'hearth' }, '15,14': null,
  '20,6': { p: 'torch' },
  '16,6': { p: 'candle' },
  '21,8': { p: 'ladder' }, '21,9': { p: 'ladder' }, '21,10': { p: 'ladder' }, '21,11': { p: 'ladder' },
};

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
scene.background = new THREE.Color(0x17110c);
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
const sun = new THREE.DirectionalLight(0xffe2b0, 1.6);
sun.position.set(-6, 14, 8);
scene.add(new THREE.HemisphereLight(0xffe7c4, 0x2a1d12, 1.6), sun);
const hearthLights = [];
const statics = new THREE.Group(); // boxes and primitives, merged by material once built

const loader = new GLTFLoader();
const models = new Map(); // name -> gltf
let rooms = [];
let WT = 0; // world size in tiles
let HT = 0;
const P = (x, z) => new THREE.Vector3(x - WT / 2, 0, z - HT / 2); // tile coords -> scene
const findRoom = (id) => rooms.find((r) => r.id === id);
const findSpot = (room, id) => room?.spots.find((s) => s.id === id);
const at = (room, s) => P(room.origin.x + s.x + 0.5, room.origin.y + s.y + 0.5);
const cut = (s, n) => {
  const chars = Array.from(String(s ?? ''));
  return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : chars.join('');
};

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

function labelSprite(text, colour) {
  const font = `28px ${FONT}`;
  probe.font = font;
  const max = 400;
  const w = Math.min(Math.ceil(probe.measureText(text).width), max) + 16;
  return textSprite((g) => {
    g.fillStyle = 'rgba(16,10,6,0.78)';
    g.beginPath();
    g.roundRect(0, 0, w, 38, 8);
    g.fill();
    g.font = font;
    g.fillStyle = colour;
    g.textBaseline = 'middle';
    g.fillText(text, 8, 20, max);
  }, w, 38);
}

function bubbleSprite(text, house) {
  const font = `30px ${FONT}`;
  const max = 440;
  probe.font = font;
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (probe.measureText(next).width > max && line) {
      lines.push(line);
      line = word;
    } else line = next;
    if (lines.length === 3) break;
  }
  if (lines.length < 3) lines.push(line);
  else lines[2] += ' …';
  const fitted = lines.map((l) => {
    let s = l;
    while (probe.measureText(s).width > max && s.length > 1) s = `${Array.from(s).slice(0, -2).join('')}…`;
    return s;
  });
  const w = Math.ceil(Math.max(...fitted.map((l) => probe.measureText(l).width))) + 32;
  const h = fitted.length * 38 + 40;
  const s = textSprite((g) => {
    g.fillStyle = house ? '#f6ecd3' : '#ffffff';
    g.strokeStyle = '#24160d';
    g.lineWidth = 3;
    g.beginPath();
    g.roundRect(2, 2, w - 4, h - 20, 14);
    g.moveTo(w / 2 - 10, h - 19);
    g.lineTo(w / 2, h - 3);
    g.lineTo(w / 2 + 10, h - 19);
    g.fill();
    g.stroke();
    g.font = font;
    g.fillStyle = '#1a120c';
    g.textBaseline = 'top';
    fitted.forEach((l, i) => g.fillText(l, 16, 12 + i * 38));
  }, w, h);
  s.center.set(0.5, 0);
  return s;
}

// ---- The building.
function buildRooms() {
  for (const r of rooms) {
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(r.size.w, r.size.h), mat(FLOORS[r.id] ?? FLOORS.bar));
    floor.rotation.x = -Math.PI / 2;
    floor.position.copy(P(r.origin.x + r.size.w / 2, r.origin.y + r.size.h / 2));
    statics.add(floor);
    if (r.id !== 'pavement') walls(r);
    const name = labelSprite(r.name, 'rgba(241,227,200,0.9)');
    name.center.set(0, 0);
    name.position.copy(P(r.origin.x + 0.2, r.origin.y + r.size.h - 0.2)).setY(0.05);
    scene.add(name);
    if (r.access === 'cellar') {
      const lid = new THREE.Mesh(new THREE.PlaneGeometry(r.size.w, r.size.h), new THREE.MeshBasicMaterial({ color: 0x08060a, transparent: true, opacity: 0.45 }));
      lid.rotation.x = -Math.PI / 2;
      lid.position.copy(P(r.origin.x + r.size.w / 2, r.origin.y + r.size.h / 2)).setY(1.2);
      scene.add(lid);
      const note = labelSprite('Locked: Cellar access only', '#e8d49a');
      note.position.copy(P(r.origin.x + r.size.w / 2, r.origin.y + r.size.h / 2)).setY(1.3);
      scene.add(note);
    }
  }
}

// Dollhouse walls: tall along the building's back (north) edge, knee-high elsewhere so the camera sees in.
// Runs of wall cells merge into one box; exit spots on an edge leave a gap.
function walls(r) {
  const doors = new Set(r.exits.map((e) => findSpot(r, e.spot)).filter(Boolean).map((s) => `${s.x},${s.y}`));
  const wallMat = mat(0x3a2414);
  const plaster = mat(0xb89a72);
  const edge = (n, cellAt, place) => {
    let start = -1;
    for (let i = 0; i <= n; i++) {
      const solid = i < n && !doors.has(cellAt(i));
      if (solid && start < 0) start = i;
      if (!solid && start >= 0) {
        place(start, i);
        start = -1;
      }
    }
  };
  const { x: ox, y: oy } = r.origin;
  const { w, h } = r.size;
  const t = 0.14;
  // Only the building's back wall stands tall; a room with another room north of it gets a low wall.
  const tall = oy === 0 ? 2.2 : 0.35;
  edge(w, (i) => `${i},0`, (a, b) => {
    statics.add(box(b - a, tall, t, tall > 1 ? plaster : wallMat, 0, tall / 2, 0).translateX(P(ox + (a + b) / 2, oy).x).translateZ(P(0, oy).z));
    statics.add(box(b - a, 0.25, t + 0.02, wallMat, 0, 0.125, 0).translateX(P(ox + (a + b) / 2, oy).x).translateZ(P(0, oy).z));
  });
  edge(w, (i) => `${i},${h - 1}`, (a, b) => statics.add(box(b - a, 0.35, t, wallMat, P(ox + (a + b) / 2, 0).x, 0.175, P(0, oy + h).z)));
  edge(h, (j) => `0,${j}`, (a, b) => statics.add(box(t, 0.35, b - a, wallMat, P(ox, 0).x, 0.175, P(0, oy + (a + b) / 2).z)));
  edge(h, (j) => `${w - 1},${j}`, (a, b) => statics.add(box(t, 0.35, b - a, wallMat, P(ox + w, 0).x, 0.175, P(0, oy + (a + b) / 2).z)));
}

function primitive(kind, colour, pos) {
  const g = new THREE.Group();
  g.position.copy(pos);
  if (kind === 'barrel') {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.75, 14), mat(colour));
    b.position.y = 0.375;
    g.add(b);
    for (const y of [0.15, 0.6]) {
      const hoop = new THREE.Mesh(new THREE.TorusGeometry(0.325, 0.025, 6, 16), mat(0x2b2b2b));
      hoop.rotation.x = Math.PI / 2;
      hoop.position.y = y;
      g.add(hoop);
    }
  } else if (kind === 'perch') {
    const brass = mat(0xc9a54a, { metalness: 0.6, roughness: 0.4 });
    g.add(box(0.06, 1.3, 0.06, brass, 0, 0.65, 0), box(0.5, 0.05, 0.05, brass, 0, 1.3, 0), box(0.4, 0.04, 0.4, 0x6b5330, 0, 0.02, 0));
  } else if (kind === 'hearth') {
    g.add(box(1.9, 1.5, 0.7, 0x7a3b2a, 0.5, 0.75, -0.1)); // brick breast, spans two cells
    g.add(box(1.0, 0.7, 0.05, mat(0xff8a2a, { emissive: 0xff6a10, emissiveIntensity: 1.5 }), 0.5, 0.38, 0.26));
    const light = new THREE.PointLight(0xff9a40, 4, 6, 1.5);
    light.position.copy(pos).add(new THREE.Vector3(0.5, 0.6, 0.8));
    scene.add(light);
    hearthLights.push(light);
  } else if (kind === 'torch') {
    g.add(box(0.08, 0.3, 0.08, 0x4a3420, 0, 1.3, -0.3));
    g.add(box(0.12, 0.12, 0.12, mat(0xffc060, { emissive: 0xffa030, emissiveIntensity: 2 }), 0, 1.5, -0.3));
  } else if (kind === 'candle') {
    g.add(box(0.08, 0.18, 0.08, 0xf3ead0, 0, 0.75, 0));
    g.add(box(0.05, 0.06, 0.05, mat(0xffd070, { emissive: 0xffb040, emissiveIntensity: 2 }), 0, 0.87, 0));
  } else if (kind === 'ladder') {
    const hole = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), mat(0x0d0907));
    hole.rotation.x = -Math.PI / 2;
    hole.position.y = 0.01;
    g.add(hole);
    g.add(box(0.06, 0.9, 0.06, 0x8a6a43, -0.3, 0.45, 0), box(0.06, 0.9, 0.06, 0x8a6a43, 0.3, 0.45, 0));
    for (const y of [0.25, 0.55, 0.85]) g.add(box(0.6, 0.04, 0.04, 0x8a6a43, 0, y, 0));
  } else {
    g.add(box(0.5, 0.5, 0.5, 0x888888, 0, 0.25, 0));
  }
  statics.add(g);
}

// Kit models are drawn as one InstancedMesh per mesh of each model, however many times the rooms place it.
async function buildFurniture() {
  const placed = new Map(); // model name -> [{ spec, pos }]
  for (const r of rooms) {
    for (const t of r.tiles) {
      const key = t.sprite.join(',');
      const spec = Object.hasOwn(FURNITURE, key) ? FURNITURE[key] : { p: 'unknown' };
      if (!spec) continue;
      const pos = P(r.origin.x + t.x + 0.5 + (spec.dx ?? 0), r.origin.y + t.y + 0.5);
      if (spec.p) primitive(spec.p, spec.colour, pos);
      else placed.set(spec.m, [...(placed.get(spec.m) ?? []), { spec, pos }]);
    }
  }
  await Promise.all([...placed].map(async ([name, list]) => {
    const inner = (await load(name, 'kenney-furniture-kit')).scene;
    inner.updateMatrixWorld(true);
    const b = new THREE.Box3().setFromObject(inner);
    const size = b.getSize(new THREE.Vector3());
    const centre = b.getCenter(new THREE.Vector3());
    const meshes = [];
    inner.traverse((o) => { if (o.isMesh) meshes.push(o); });
    for (const o of meshes) {
      const inst = new THREE.InstancedMesh(o.geometry, o.material, list.length);
      list.forEach(({ spec, pos }, i) => {
        const k = spec.fit / Math.max(size.x, size.z);
        const fitted = new THREE.Matrix4()
          .makeTranslation(pos.x, pos.y, pos.z)
          .multiply(new THREE.Matrix4().makeRotationY(((spec.turn ?? 0) * Math.PI) / 2))
          .multiply(new THREE.Matrix4().makeScale(k, k, k))
          .multiply(new THREE.Matrix4().makeTranslation(-centre.x, -b.min.y, -centre.z))
          .multiply(o.matrixWorld);
        inst.setMatrixAt(i, fitted);
      });
      inst.computeBoundingSphere();
      scene.add(inst);
    }
  }));
}

// ---- People.
function parrot() {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 10), mat(0x9aa3ad));
  body.scale.set(1, 1.4, 1);
  body.position.y = 0.2;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 10), mat(0xc9cfd6));
  head.position.set(0, 0.45, 0.04);
  const beak = new THREE.Mesh(new THREE.ConeGeometry(0.04, 0.1, 8), mat(0x1a1a1a));
  beak.rotation.x = Math.PI / 2;
  beak.position.set(0, 0.43, 0.16);
  const tail = box(0.12, 0.2, 0.05, 0xd8443a, 0, 0.04, -0.12);
  tail.rotation.x = -0.5;
  g.add(body, head, beak, tail);
  g.userData.head = head;
  return g;
}

const people = new Map(); // patron id -> figure, once its model has loaded
const loading = new Set(); // patron ids whose model is still loading

async function person(p) {
  const regular = p.kind === 'regular' ? REGULARS[p.id] : null;
  const root = new THREE.Group();
  const entry = { root, mixer: null, actions: {}, current: null, label: null, labelText: null, bubble: null, bubbleText: null };
  if (p.id === 'polly') {
    root.add(parrot());
  } else {
    const gltf = await load(regular?.model ?? PATRON_MODEL, 'kenney-mini-characters');
    const rig = cloneRig(gltf.scene);
    rig.scale.setScalar(CHAR_SCALE);
    const tint = regular?.tint ?? (regular ? null : hueFor(p.id));
    rig.traverse((o) => {
      if (!o.isMesh) return;
      o.material = o.material.clone(); // per figure, for tint and idle dimming
      if (tint != null) o.material.color.set(tint);
    });
    root.add(rig);
    entry.mixer = new THREE.AnimationMixer(rig);
    for (const name of ['idle', 'walk', 'sit']) {
      const clip = THREE.AnimationClip.findByName(gltf.animations, name);
      if (clip) entry.actions[name] = entry.mixer.clipAction(clip);
    }
  }
  return entry;
}

function removeFigure(e) {
  for (const sprite of [e.label, e.bubble]) if (sprite) disposeSprite(sprite);
  scene.remove(e.root);
  // Rigged figures own cloned materials and skeletons; Polly's materials are shared, so only those go.
  if (e.mixer) e.root.traverse((o) => { if (o.isMesh) { o.material.dispose(); o.skeleton?.dispose(); } });
}

// A seat faces the furniture next to it: a table or the counter just south (+z) or north (-z) of it.
function seatFacing(room, s) {
  const has = (y) => room.tiles.some((t) => t.x === s.x && t.y === y && !['0,2', '1,2', '16,3'].includes(t.sprite.join(',')));
  return has(s.y + 1) ? 0 : has(s.y - 1) ? Math.PI : 0;
}

function hueFor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return new THREE.Color().setHSL((h % 360) / 360, 0.45, 0.72).getHex();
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
  return spot ? { pos: at(room, spot), walking: false, seat: spot.kind === 'seat' } : null;
}

const displayName = (p, handles) =>
  p.kind === 'regular' ? REGULARS[p.id]?.name ?? p.id : Object.hasOwn(handles, p.id) ? cut(handles[p.id], 18) : '?';

// The same people as text, for screen readers and for browsers without WebGL.
function renderList(s) {
  const handles = s.untrusted_patron_data?.handles ?? {};
  const list = document.getElementById('who-list');
  list.replaceChildren();
  for (const r of rooms) {
    const here = s.patrons.filter((p) => p.room === r.id);
    const li = document.createElement('li');
    li.textContent = `${r.name}${r.access === 'cellar' ? ' (locked)' : ''}: ${here.length ? '' : 'nobody'}`;
    if (here.length) {
      const ul = document.createElement('ul');
      for (const p of here) {
        const item = document.createElement('li');
        const spot = findSpot(r, p.spot);
        item.textContent = `${displayName(p, handles)}${p.kind === 'regular' ? ' (regular)' : ''}, ${spot?.kind === 'seat' ? 'sitting at' : 'at'} ${p.spot}${p.state === 'idle' ? ', idle' : ''}`;
        ul.append(item);
      }
      li.append(ul);
    }
    list.append(li);
  }
}

function onSnapshot(s) {
  if (!Array.isArray(s?.patrons)) return;
  if (snap && Date.parse(s.generated_at) < Date.parse(snap.generated_at)) return;
  snap = s;
  snapClock = performance.now();
  const genMs = Date.parse(s.generated_at);
  const present = new Set(s.patrons.map((p) => p.id));
  for (const id of [...seenMove.keys()]) if (!present.has(id)) seenMove.delete(id);
  for (const id of [...walks.keys()]) if (!present.has(id)) walks.delete(id);
  for (const [id, e] of people) {
    if (present.has(id)) continue;
    removeFigure(e);
    people.delete(id);
  }
  for (const p of s.patrons) {
    if (renderer && !people.has(p.id) && !loading.has(p.id)) {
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
    const moved = Date.parse(p.moved_at);
    if (!p.moved_at || Number.isNaN(moved)) continue;
    const seen = seenMove.get(p.id);
    const fresh = seen !== undefined ? moved > seen : genMs - moved <= 30_000;
    if (!fresh) continue;
    seenMove.set(p.id, moved);
    walks.delete(p.id);
    if (!p.prev_spot || reducedMotion.matches) continue;
    const room = findRoom(p.room);
    const ids = room && (route(room.waypoints, p.prev_spot, p.spot) ?? [p.prev_spot, p.spot]);
    const points = (ids ?? []).map((id) => findSpot(room, id)).filter(Boolean).map((sp) => at(room, sp));
    if (points.length < 2) continue;
    let len = 0;
    for (let i = 1; i < points.length; i++) len += points[i].distanceTo(points[i - 1]);
    walks.set(p.id, { points, start: performance.now(), dur: (len / SPEED) * 1000 });
  }
  const visiting = s.patrons.filter((p) => p.kind === 'patron').length;
  const house = s.patrons.filter((p) => p.kind === 'regular').length;
  document.getElementById('count').textContent = `${visiting} visiting · ${house} house regulars`;
  const keg = document.getElementById('keg');
  keg.textContent = `keg: ${s.keg}`;
  keg.dataset.level = s.keg;
  renderList(s);
}

function update(now, dt) {
  if (!snap) return;
  const handles = snap.untrusted_patron_data?.handles ?? {};
  const age = (iso) => (Date.parse(snap.generated_at) - Date.parse(iso)) / 1000 + (now - snapClock) / 1000;
  const talking = new Map();
  for (const b of snap.untrusted_patron_data?.bubbles ?? []) if (age(b.at) < 60) talking.set(b.patron, b.text);
  if (!talking.size && now > nextBark) {
    const here = snap.patrons.filter((p) => p.kind === 'regular' && barks[p.id]?.length);
    if (here.length) {
      const p = here[Math.floor(Math.random() * here.length)];
      const lines = barks[p.id];
      bark = { id: p.id, text: lines[Math.floor(Math.random() * lines.length)], until: now + 5000 };
    }
    nextBark = now + 7000 + Math.random() * 6000;
  }
  if (talking.size || (bark && now > bark.until)) bark = null;

  const crowd = new Map();
  const shadowAt = new THREE.Matrix4();
  let shadowCount = 0;
  for (const p of snap.patrons) {
    const e = people.get(p.id);
    const room = findRoom(p.room);
    const where = e && room && position(p, room, now);
    // A room or spot this page doesn't know: not drawn at the scene's origin.
    if (e) for (const o of [e.root, e.label, e.bubble]) if (o) o.visible = Boolean(where);
    if (!where) continue;
    const key = `${p.room}/${p.spot}`;
    const n = crowd.get(key) ?? 0;
    crowd.set(key, n + 1);
    const dx = where.walking ? 0 : (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 0.5;
    e.root.position.copy(where.pos).add(new THREE.Vector3(dx, 0, 0));
    if (shadowCount < MAX_SHADOWS) shadows.setMatrixAt(shadowCount++, shadowAt.makeTranslation(e.root.position.x, 0.02, e.root.position.z));
    if (where.walking) e.root.rotation.y = Math.atan2(where.dir.x, where.dir.z);
    else if (where.seat) e.root.rotation.y = seatFacing(room, findSpot(room, p.spot));
    else e.root.rotation.y = 0;
    if (where.seat) e.root.position.y = SEAT_LIFT;
    if (p.id === 'polly') e.root.position.y = 1.33;
    play(e, where.walking ? 'walk' : where.seat ? 'sit' : 'idle');
    e.mixer?.update(dt);
    if (p.id === 'polly') e.root.children[0].userData.head.rotation.y = reducedMotion.matches ? 0 : Math.sin(now / 600) * 0.6;

    const dim = p.state === 'idle';
    if (e.dim !== dim) {
      e.root.traverse((o) => { if (o.isMesh && p.id !== 'polly') { o.material.transparent = dim; o.material.opacity = dim ? 0.55 : 1; o.material.needsUpdate = true; } });
      e.dim = dim;
    }
    const top = p.id === 'polly' ? 0.6 : 1.25;
    const name = displayName(p, handles);
    if (e.labelText !== name || !e.label) {
      if (e.label) disposeSprite(e.label);
      e.label = labelSprite(name, p.kind === 'regular' ? '#f4b860' : '#bff3ec');
      e.labelText = name;
      scene.add(e.label);
    }
    e.label.position.copy(e.root.position).setY(e.root.position.y - 0.15).add(new THREE.Vector3(0, -n * 0.32, 0.45)); // stacked when patrons share a spot
    const text = talking.get(p.id) ?? (bark?.id === p.id ? bark.text : null);
    const shown = text == null ? null : cut(text, 120);
    if (shown !== e.bubbleText) {
      if (e.bubble) disposeSprite(e.bubble);
      e.bubble = null;
      if (shown) { e.bubble = bubbleSprite(shown, p.kind === 'regular'); scene.add(e.bubble); }
      e.bubbleText = shown;
    }
    if (e.bubble) e.bubble.position.copy(e.root.position).setY(e.root.position.y + top);
  }
  shadows.count = shadowCount;
  shadows.instanceMatrix.needsUpdate = true;
}

// ---- Camera, loop, polling.
const view = { az: 0.42, el: 0.78 };
function aim(az) {
  camera.position.set(Math.sin(az) * 40, Math.sin(view.el) * 40, Math.cos(az) * 40);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
}
// Fit the frustum to the building's box as seen from the middle of the sway, with a margin for the sway.
function fit() {
  const w = stage.clientWidth || 800;
  const h = stage.clientHeight || 500;
  renderer.setSize(w, h, false);
  aim(view.az);
  const lo = new THREE.Vector2(Infinity, Infinity);
  const hi = new THREE.Vector2(-Infinity, -Infinity);
  for (const x of [-WT / 2, WT / 2]) for (const y of [0, 2.2]) for (const z of [-HT / 2, HT / 2]) {
    const v = new THREE.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse);
    lo.min(new THREE.Vector2(v.x, v.y));
    hi.max(new THREE.Vector2(v.x, v.y));
  }
  const mid = lo.clone().add(hi).multiplyScalar(0.5);
  const half = Math.max((hi.y - lo.y) / 2, (hi.x - lo.x) / 2 / (w / h)) * 1.06;
  camera.left = mid.x - half * (w / h);
  camera.right = mid.x + half * (w / h);
  camera.top = mid.y + half;
  camera.bottom = mid.y - half;
  camera.updateProjectionMatrix();
}

const stats = { frames: 0, renderMs: 0, calls: 0, triangles: 0 };
window.__gallery = stats; // read by the screenshot and frame-time checks
let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const still = reducedMotion.matches;
  aim(still ? view.az : view.az + Math.sin(now / 9000) * 0.06); // a gentle sway in place of free orbit
  const s = now / 1000;
  for (const l of hearthLights) l.intensity = still ? 4 : 4 + Math.sin(s * 7.1) * 0.9 + Math.sin(s * 13.7 + 1) * 0.5;
  update(now, dt);
  const t0 = performance.now();
  renderer.render(scene, camera);
  stats.renderMs = stats.renderMs * 0.95 + (performance.now() - t0) * 0.05;
  stats.frames++;
  stats.calls = renderer.info.render.calls;
  stats.triangles = renderer.info.render.triangles;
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
});

// ?demo: one patron walking round the bar with a hostile-looking handle and bubble (drawn as canvas text), one
// idle in the snug, two sharing a spot.
let demoTick = 0;
function demoSnapshot() {
  const now = new Date();
  const loop = ['front-door', 'stool-3', 'chair-4', 'front-door'];
  const i = demoTick++ % (loop.length - 1);
  const regulars = Object.keys(REGULARS).map((id) => {
    const r = rooms.find((room) => room.spots.some((s) => s.regular === id));
    return { id, kind: 'regular', room: r.id, spot: r.spots.find((s) => s.regular === id).id, prev_spot: null, moved_at: null, state: 'active' };
  });
  return {
    generated_at: now.toISOString(),
    rooms: rooms.map((r) => ({ id: r.id, name: r.name, locked: r.access === 'cellar' })),
    patrons: [
      ...regulars,
      { id: 'demo-a', kind: 'patron', room: 'bar', spot: loop[i + 1], prev_spot: loop[i], moved_at: now.toISOString(), state: 'active' },
      { id: 'demo-b', kind: 'patron', room: 'snug', spot: 'seat-2', prev_spot: null, moved_at: null, state: 'idle' },
      { id: 'demo-c', kind: 'patron', room: 'bar', spot: 'floor', prev_spot: null, moved_at: null, state: 'active' },
      { id: 'demo-d', kind: 'patron', room: 'bar', spot: 'floor', prev_spot: null, moved_at: null, state: 'active' },
      { id: 'demo-e', kind: 'patron', room: 'bar', spot: 'stool-1', prev_spot: null, moved_at: null, state: 'active' },
    ],
    untrusted_patron_data: {
      handles: {
        'demo-a': '<b>robo</b>',
        'demo-b': 'a-handle-much-too-long-to-print-in-full',
        'demo-c': 'ada',
        'demo-d': 'grace',
        'demo-e': 'claude',
      },
      bubbles: [{ patron: 'demo-a', text: '<img src=x onerror=alert(1)> evening all, what is on tap? I hear the cellar holds something special and I mean to find out tonight.', at: now.toISOString() }],
    },
    keg: 'low',
  };
}

async function start() {
  const [roomsRes, barksRes] = await Promise.all([fetch('/world/rooms.json'), fetch('/barks.json')]);
  rooms = await roomsRes.json();
  barks = barksRes.ok ? await barksRes.json() : {};
  if (!renderer) {
    document.getElementById('who').open = true;
    return poll();
  }
  WT = Math.max(...rooms.map((r) => r.origin.x + r.size.w));
  HT = Math.max(...rooms.map((r) => r.origin.y + r.size.h));
  fit();
  new window.ResizeObserver(fit).observe(stage); // also when the list below opens or closes
  buildRooms();
  shadows = blobShadows();
  await buildFurniture().catch((err) => console.warn('gallery: furniture failed', err));
  bakeStatics();
  poll();
  requestAnimationFrame(frame);
}

start().catch((err) => {
  console.error('gallery: could not start', err);
  document.getElementById('count').textContent = 'The gallery could not load the pub. Try again shortly.';
});
