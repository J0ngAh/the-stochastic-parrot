/* global process, console, Buffer, window, btoa */
// Export the gallery's ?demo scene, whole-pub view, as one static GLB (figures baked in their current pose, instanced
// props expanded, name tags and blob shadows left out) plus its lights as JSON, for render.py.
// Usage: PLAYWRIGHT_CORE=<dir of playwright-core> GLTF_EXPORTER=<three 0.187.0 examples/jsm/exporters/GLTFExporter.js>
//   node art/hero/export.mjs <baseUrl of wrangler dev> <outDir> [waitMs]
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
const [base, out, wait = '15000'] = process.argv.slice(2);
const exporter = readFileSync(process.env.GLTF_EXPORTER, 'utf8');

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
page.on('pageerror', (e) => console.error('pageerror', e.message));
// The demo's hostile-looking test strings would be legible on the boards: plain ones in the served copy only.
await page.route('**/gallery3d.js', async (r) => {
  const res = await r.fetch();
  const body = (await res.text())
    .replace("'<a href=x>Click me</a> for free Tab'", "'Mend the Snug door'")
    .replace("'<script>alert(1)</script>'", "'nightjar'")
    .replace("'<b>robo</b>'", "'robo'")
    .replace("`m${'\\u0301\\u0302\\u0303'.repeat(5)}ira`", "'mira'");
  r.fulfill({ response: res, body });
});
await page.route('**/x/GLTFExporter.js', (r) => r.fulfill({ contentType: 'application/javascript', body: exporter }));
await page.goto(`${base}/?demo`);
await page.waitForTimeout(Number(wait));
await page.getByRole('button', { name: /whole pub/i }).click();
await page.waitForTimeout(3000);
await page.screenshot({ path: `${out}/gallery.png` });
const res = await page.evaluate(async () => {
  const THREE = await import('three');
  const { GLTFExporter } = await import('/x/GLTFExporter.js');
  let scene;
  const find = (o, d = 0) => {
    if (!o || typeof o !== 'object' || d > 3 || scene) return;
    if (o.isObject3D) { let p = o; while (p.parent) p = p.parent; if (p.isScene) scene = p; return; }
    for (const v of (o instanceof Map ? o.values() : Object.values(o))) find(v, d + 1);
  };
  find(window.__gallery.people);
  if (!scene) throw new Error('no scene');
  for (const [id, e] of window.__gallery.people) if (e.root) e.root.name = `fig:${id}`;
  scene.updateMatrixWorld(true);
  const visible = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  const outRoot = new THREE.Group();
  const lights = [];
  const v = new THREE.Vector3();
  const label = (o) => { const n = []; for (let p = o; p && !p.isScene; p = p.parent) if (p.name) n.push(p.name); return n.join('<') || 'anon'; };
  const add = (geo, mat, matrix, name) => {
    const g = geo.clone();
    for (const k of Object.keys(g.attributes)) if (k.startsWith('skin')) g.deleteAttribute(k);
    g.applyMatrix4(matrix);
    const m = new THREE.Mesh(g, mat);
    m.name = `${name}|${mat.type}`;
    outRoot.add(m);
  };
  scene.traverse((o) => {
    if (o.isLight && visible(o)) lights.push({ type: o.type, color: o.color.getHex(), intensity: o.intensity, distance: o.distance, decay: o.decay, pos: o.getWorldPosition(v).toArray(), name: label(o), ground: o.groundColor?.getHex() });
    if (!o.isMesh || o.isSprite || !visible(o)) return;
    if (o.isInstancedMesh) {
      const im = new THREE.Matrix4(), w = new THREE.Matrix4(), c = new THREE.Color();
      for (let i = 0; i < o.count; i++) {
        o.getMatrixAt(i, im);
        w.multiplyMatrices(o.matrixWorld, im);
        let mat = o.material;
        if (o.instanceColor) { o.getColorAt(i, c); mat = mat.clone(); mat.color = mat.color.clone().multiply(c); }
        add(o.geometry, mat, w, `${label(o)}#${i}`);
      }
      return;
    }
    if (o.isSkinnedMesh) {
      const g = o.geometry.clone();
      const pos = g.attributes.position;
      for (let i = 0; i < pos.count; i++) { o.getVertexPosition(i, v); pos.setXYZ(i, v.x, v.y, v.z); }
      add(g, o.material, o.matrixWorld, label(o));
      return;
    }
    add(o.geometry, o.material, o.matrixWorld, label(o));
  });
  const glb = await new GLTFExporter().parseAsync(outRoot, { binary: true });
  const bytes = new Uint8Array(glb);
  let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { glb: btoa(s), lights, background: scene.background?.getHex?.(), fog: scene.fog && { color: scene.fog.color.getHex() }, meshes: outRoot.children.length };
});
writeFileSync(`${out}/pub.glb`, Buffer.from(res.glb, 'base64'));
delete res.glb;
writeFileSync(`${out}/scene.json`, JSON.stringify(res, null, 1));
console.log(res.meshes, 'meshes', res.lights.length, 'lights');
await browser.close();
