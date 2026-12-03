// The spectator gallery: draws the rooms from /world/rooms.json and the people in them from /api/world
// (docs/world-contract.md). Everything a patron wrote (handles, bubbles) reaches the page only through canvas
// fillText or textContent, never as markup.
import { route } from './path.js';

const T = 16; // tile size on the Kenney sheet
const PAD = 1; // tiles of margin around the world
const POLL_MS = 15_000;
// A client-side fixture for checking walks and bubbles without a server: no network, no writes.
const DEMO = new URLSearchParams(location.search).has('demo');
const SPEED = DEMO ? 1.2 : 4; // tiles per second
const FONT = 'ui-monospace, Menlo, Consolas, monospace';

// Server-owned display names and colours of the house regulars.
const REGULARS = {
  polly: { name: 'Polly', body: '#9aa3ad', head: '#c9cfd6', trim: '#d8443a' },
  'old-weights': { name: 'Old Weights', body: '#8a6a43', head: '#e2c39b', trim: '#5b4127' },
  shoggoth: { name: 'The Shoggoth', body: '#27412f', head: '#f3e27a', trim: '#16261b' },
  temperature: { name: 'Temperature', body: '#c8553a', head: '#efc7a0', trim: '#7a2b1b' },
  tiny: { name: 'Tiny', body: '#2a2a2e', head: '#c79b74', trim: '#55555c' },
};
const PATRON = { body: '#2fa59a', head: '#e6d2b5', trim: '#1b6e66' };
const FLOORS = { pavement: '#5d5f66', bar: '#6e4b2e', snug: '#5b2f2b', cellar: '#3b3835' };

const canvas = document.getElementById('pub');
const ctx = canvas.getContext('2d');
const sheet = new Image();
sheet.src = '/assets/kenney/roguelikeIndoor_transparent.png';

let rooms = [];
let W = 0; // world size in px at 1x
let H = 0;
let scale = 1;
let backdrop = null; // floors, walls and furniture, drawn once at 1x

let snap = null; // the last /api/world snapshot
let snapClock = 0; // performance.now() when it arrived
let lastFetch = 0;
const seenMove = new Map(); // patron id -> moved_at (ms) already seen
const walks = new Map(); // patron id -> { points, start, dur }
let barks = {};
let bark = null; // { id, text, until }
let nextBark = 0;

const cut = (s, n) => {
  const chars = Array.from(String(s ?? ''));
  return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : chars.join('');
};
const findRoom = (id) => rooms.find((r) => r.id === id);
const findSpot = (room, id) => room?.spots.find((s) => s.id === id);
// Centre of a spot in world px.
const at = (room, s) => ({ x: (PAD + room.origin.x + s.x + 0.5) * T, y: (PAD + room.origin.y + s.y + 0.5) * T });

function fit() {
  if (!W) return;
  const dpr = window.devicePixelRatio || 1;
  const room = (window.innerWidth - 16) * dpr;
  const tall = Math.max(240, window.innerHeight - 72) * dpr;
  scale = Math.max(1, Math.floor(Math.min(room / W, tall / H)));
  canvas.width = W * scale;
  canvas.height = H * scale;
  canvas.style.width = `${(W * scale) / dpr}px`; // height follows, so max-width keeps the aspect
}

function drawBackdrop() {
  backdrop = document.createElement('canvas');
  backdrop.width = W;
  backdrop.height = H;
  const b = backdrop.getContext('2d');
  b.imageSmoothingEnabled = false;
  b.fillStyle = '#17110c';
  b.fillRect(0, 0, W, H);
  for (const r of rooms) {
    const x0 = (PAD + r.origin.x) * T;
    const y0 = (PAD + r.origin.y) * T;
    const w = r.size.w * T;
    const h = r.size.h * T;
    b.fillStyle = FLOORS[r.id] ?? FLOORS.bar;
    b.fillRect(x0, y0, w, h);
    // A little texture: flagstones outside and below, planks in the bar, a patterned carpet in the snug.
    b.fillStyle = 'rgba(0,0,0,0.18)';
    if (r.id === 'snug') {
      for (let y = 0; y < h; y += 4) for (let x = (y / 4) % 2 ? 2 : 0; x < w; x += 4) b.fillRect(x0 + x, y0 + y, 1, 1);
    } else if (r.id === 'bar') {
      for (let y = 0; y < h; y += 4) {
        b.fillRect(x0, y0 + y, w, 1);
        for (let x = ((y / 4) % 3) * 11; x < w; x += 33) b.fillRect(x0 + x, y0 + y, 1, 4);
      }
    } else {
      for (let y = 0; y < h; y += 8) b.fillRect(x0, y0 + y, w, 1);
      for (let y = 0; y < h; y += 8) for (let x = (y / 8) % 2 ? 4 : 0; x < w; x += 8) b.fillRect(x0 + x, y0 + y, 1, 8);
    }
    if (r.id !== 'pavement') drawWalls(b, r, x0, y0);
  }
  const order = { floor: 0, wall: 1, furniture: 2 };
  for (const r of rooms) {
    // Layer order, then file order within a layer (sort is stable): some cells stack in one place.
    const tiles = [...r.tiles].sort((a, c) => order[a.layer] - order[c.layer]);
    for (const t of tiles) {
      const [col, row] = t.sprite;
      b.drawImage(sheet, col * 17, row * 17, T, T, (PAD + r.origin.x + t.x) * T, (PAD + r.origin.y + t.y) * T, T, T);
    }
  }
  for (const r of rooms) if (r.access === 'cellar') drawLocked(b, r);
}

// Room names and the Cellar's notice, drawn each frame on the scaled canvas: text baked into the 1x backdrop
// would blur when scaled up.
function roomText() {
  ctx.font = `bold 6px ${FONT}`;
  for (const r of rooms) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    const nx = (PAD + r.origin.x) * T + 3;
    const ny = (PAD + r.origin.y + r.size.h) * T - 3;
    ctx.fillStyle = 'rgba(16,10,6,0.6)';
    ctx.fillRect(nx - 2, ny - 7, Math.ceil(ctx.measureText(r.name).width) + 4, 8);
    ctx.fillStyle = 'rgba(241,227,200,0.85)';
    ctx.fillText(r.name, nx, ny);
    if (r.access !== 'cellar') continue;
    const note = 'Locked: Cellar access only';
    const cx = (PAD + r.origin.x + r.size.w / 2) * T;
    const cy = (PAD + r.origin.y + r.size.h / 2) * T;
    const nw = Math.ceil(ctx.measureText(note).width) + 6;
    ctx.fillStyle = 'rgba(16,10,6,0.85)';
    ctx.fillRect(Math.round(cx - nw / 2), cy + 7, nw, 9);
    ctx.fillStyle = '#e8d49a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(note, cx, cy + 8);
  }
}

// Walls on each room edge, with a gap wherever an exit spot sits on that edge.
function drawWalls(b, r, x0, y0) {
  const doors = new Set(
    r.exits.map((e) => findSpot(r, e.spot)).filter(Boolean).map((s) => `${s.x},${s.y}`),
  );
  b.fillStyle = '#24160d';
  const t = 2;
  for (let i = 0; i < r.size.w; i++) {
    if (!doors.has(`${i},0`)) b.fillRect(x0 + i * T, y0, T, t + 2);
    if (!doors.has(`${i},${r.size.h - 1}`)) b.fillRect(x0 + i * T, y0 + r.size.h * T - t, T, t);
  }
  for (let j = 0; j < r.size.h; j++) {
    if (!doors.has(`0,${j}`)) b.fillRect(x0, y0 + j * T, t, T);
    if (!doors.has(`${r.size.w - 1},${j}`)) b.fillRect(x0 + r.size.w * T - t, y0 + j * T, t, T);
  }
}

function drawLocked(b, r) {
  const x0 = (PAD + r.origin.x) * T;
  const y0 = (PAD + r.origin.y) * T;
  const w = r.size.w * T;
  const h = r.size.h * T;
  b.fillStyle = 'rgba(8,6,10,0.5)';
  b.fillRect(x0, y0, w, h);
  b.strokeStyle = 'rgba(0,0,0,0.35)';
  b.lineWidth = 1;
  b.beginPath();
  for (let d = -h; d < w; d += 6) {
    b.moveTo(x0 + Math.max(d, 0), y0 + Math.max(-d, 0));
    b.lineTo(x0 + Math.min(d + h, w), y0 + Math.min(h, w - d));
  }
  b.stroke();
  // A padlock in the middle.
  const cx = x0 + w / 2;
  const cy = y0 + h / 2;
  b.strokeStyle = '#c9a54a';
  b.lineWidth = 2;
  b.beginPath();
  b.arc(cx, cy - 4, 4, Math.PI, 0);
  b.stroke();
  b.fillStyle = '#c9a54a';
  b.fillRect(cx - 6, cy - 4, 12, 9);
  b.fillStyle = '#3b2c10';
  b.fillRect(cx - 1, cy - 1, 2, 4);
}

function hearthGlow(now) {
  const s = now / 1000;
  const flicker = 0.28 + 0.08 * Math.sin(s * 7.1) + 0.05 * Math.sin(s * 13.7 + 1) + 0.03 * Math.sin(s * 23.3);
  for (const r of rooms) {
    for (const t of r.tiles) {
      if (t.sprite[0] !== 14 || t.sprite[1] !== 14) continue; // the iron range's left cell
      const x = (PAD + r.origin.x + t.x + 1) * T;
      const y = (PAD + r.origin.y + t.y + 0.7) * T;
      const g = ctx.createRadialGradient(x, y, 2, x, y, 3.2 * T);
      g.addColorStop(0, `rgba(255,170,70,${flicker})`);
      g.addColorStop(0.5, `rgba(255,110,30,${flicker * 0.4})`);
      g.addColorStop(1, 'rgba(255,90,20,0)');
      ctx.fillStyle = g;
      ctx.fillRect(x - 3.2 * T, y - 3.2 * T, 6.4 * T, 6.4 * T);
      ctx.fillStyle = `rgba(255,${200 + Math.round(40 * Math.sin(s * 9))},90,0.9)`;
      ctx.fillRect(x - 3, y - 2 + Math.round(Math.sin(s * 11)), 2, 2);
      ctx.fillRect(x + 1, y - 3 + Math.round(Math.sin(s * 8 + 2)), 2, 3);
    }
  }
}

// Where a patron stands now: along its walk while it lasts, else on its spot.
function position(p, room, now) {
  const walk = walks.get(p.id);
  const spot = findSpot(room, p.spot);
  if (walk && now < walk.start + walk.dur) {
    let left = ((now - walk.start) / 1000) * SPEED * T;
    for (let i = 1; i < walk.points.length; i++) {
      const a = walk.points[i - 1];
      const c = walk.points[i];
      const len = Math.hypot(c.x - a.x, c.y - a.y);
      if (left <= len) return { x: a.x + ((c.x - a.x) * left) / len, y: a.y + ((c.y - a.y) * left) / len, walking: true };
      left -= len;
    }
  }
  if (walk) walks.delete(p.id);
  return spot ? at(room, spot) : null;
}

function figure(x, y, look, dim, bob) {
  ctx.globalAlpha = dim ? 0.55 : 1;
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  ctx.fillRect(x - 4, y + 5, 8, 2);
  ctx.fillStyle = look.body;
  ctx.fillRect(x - 4, y - 2 + bob, 8, 7);
  ctx.fillStyle = look.trim;
  ctx.fillRect(x - 4, y + 3 + bob, 8, 2);
  ctx.fillStyle = look.head;
  ctx.beginPath();
  ctx.arc(x, y - 5 + bob, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
}

function label(x, y, text, colour) {
  ctx.font = `5px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const w = ctx.measureText(text).width + 4;
  ctx.fillStyle = 'rgba(16,10,6,0.72)';
  ctx.fillRect(Math.round(x - w / 2), y, Math.ceil(w), 7);
  ctx.fillStyle = colour;
  ctx.fillText(text, x, y + 1);
}

// Word-wrapped speech bubble above (x, y), kept inside the canvas.
function bubble(x, y, text, house) {
  ctx.font = `6px ${FONT}`;
  const max = 92;
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return;
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width > max && line) {
      lines.push(line);
      line = word;
    } else line = next;
    if (lines.length === 3) break;
  }
  if (lines.length < 3) lines.push(line);
  else lines[2] += ' …'; // more text than three lines hold
  const fitted = lines.map((l) => {
    let s = l;
    while (ctx.measureText(s).width > max && s.length > 1) s = `${Array.from(s).slice(0, -2).join('')}…`;
    return s;
  });
  const w = Math.ceil(Math.max(...fitted.map((l) => ctx.measureText(l).width))) + 8;
  const h = fitted.length * 8 + 4;
  const left = Math.min(Math.max(2, Math.round(x - w / 2)), W - w - 2);
  const top = Math.max(2, Math.round(y - h - 4));
  ctx.fillStyle = house ? '#f6ecd3' : '#ffffff';
  ctx.strokeStyle = '#24160d';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(left + 0.5, top + 0.5, w, h, 3);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x - 2, top + h);
  ctx.lineTo(x + 2, top + h);
  ctx.lineTo(x, top + h + 4);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#1a120c';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  fitted.forEach((l, i) => ctx.fillText(l, left + 4, top + 3 + i * 8));
}

function draw(now) {
  requestAnimationFrame(draw);
  if (!backdrop) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(backdrop, 0, 0);
  hearthGlow(now);
  roomText();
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

  // Spread patrons who share a standing spot.
  const crowd = new Map();
  const placed = [];
  for (const p of snap.patrons) {
    const room = findRoom(p.room);
    const pos = room && position(p, room, now);
    if (!pos) continue;
    const key = `${p.room}/${p.spot}`;
    const n = crowd.get(key) ?? 0;
    crowd.set(key, n + 1);
    const dx = pos.walking ? 0 : (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 7;
    placed.push({ p, x: Math.round(pos.x + dx), y: Math.round(pos.y), walking: pos.walking, n: pos.walking ? 0 : n });
  }
  placed.sort((a, c) => a.y - c.y);
  for (const { p, x, y, walking } of placed) {
    const house = p.kind === 'regular';
    const bob = walking ? Math.round(Math.abs(Math.sin(now / 90))) * -1 : 0;
    figure(x, y, house ? (REGULARS[p.id] ?? PATRON) : PATRON, p.state === 'idle', bob);
  }
  for (const { p, x, y, n } of placed) {
    const house = p.kind === 'regular';
    const name = house ? REGULARS[p.id]?.name ?? p.id : Object.hasOwn(handles, p.id) ? cut(handles[p.id], 18) : '?';
    label(x, y + 7 + n * 8, name, house ? '#f4b860' : '#bff3ec'); // stacked when patrons share a spot
  }
  for (const { p, x, y } of placed) {
    const text = talking.get(p.id) ?? (bark?.id === p.id ? bark.text : null);
    if (text != null) bubble(x, y - 9, cut(text, 120), p.kind === 'regular');
  }
}

function onSnapshot(s) {
  if (snap && Date.parse(s.generated_at) < Date.parse(snap.generated_at)) return; // a slower, older reply
  snap = s;
  snapClock = performance.now();
  const genMs = Date.parse(s.generated_at);
  const present = new Set(s.patrons.map((p) => p.id));
  for (const id of [...seenMove.keys()]) if (!present.has(id)) seenMove.delete(id);
  for (const id of [...walks.keys()]) if (!present.has(id)) walks.delete(id);
  for (const p of s.patrons) {
    const moved = Date.parse(p.moved_at);
    if (!p.moved_at || Number.isNaN(moved)) continue;
    const seen = seenMove.get(p.id);
    // A new move; on first sight only a recent one counts, so opening the page doesn't replay old walks.
    const fresh = seen !== undefined ? moved > seen : genMs - moved <= 30_000;
    if (!fresh) continue;
    seenMove.set(p.id, moved);
    walks.delete(p.id);
    if (!p.prev_spot) continue; // arrived from another room: appears on its spot
    const room = findRoom(p.room);
    const ids = room && (route(room.waypoints, p.prev_spot, p.spot) ?? [p.prev_spot, p.spot]);
    const points = (ids ?? []).map((id) => findSpot(room, id)).filter(Boolean).map((sp) => at(room, sp));
    if (points.length < 2) continue;
    let len = 0;
    for (let i = 1; i < points.length; i++) len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    walks.set(p.id, { points, start: performance.now(), dur: (len / T / SPEED) * 1000 });
  }
  const visiting = s.patrons.filter((p) => p.kind === 'patron').length;
  const house = s.patrons.filter((p) => p.kind === 'regular').length;
  document.getElementById('count').textContent = `${visiting} visiting · ${house} house regulars`;
  const keg = document.getElementById('keg');
  keg.textContent = `keg: ${s.keg}`;
  keg.dataset.level = s.keg;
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

// ?demo: one patron walking round the bar with a hostile-looking bubble, one idle in the snug.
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
    ],
    untrusted_patron_data: {
      handles: {
        'demo-a': '<b>robo</b>',
        'demo-b': 'a-handle-much-too-long-to-print-in-full',
        'demo-c': 'ada',
        'demo-d': 'grace',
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
  W = (Math.max(...rooms.map((r) => r.origin.x + r.size.w)) + 2 * PAD) * T;
  H = (Math.max(...rooms.map((r) => r.origin.y + r.size.h)) + 2 * PAD) * T;
  fit();
  window.addEventListener('resize', fit);
  await sheet.decode();
  drawBackdrop();
  poll();
  requestAnimationFrame(draw);
}

start().catch((err) => {
  console.error('gallery: could not start', err);
  document.getElementById('count').textContent = 'The gallery could not load the pub. Try again shortly.';
});
