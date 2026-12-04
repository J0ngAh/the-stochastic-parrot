# Build one asset from art/assets.json: import the TripoSG mesh, decimate, normalise (feet at 0, facing -Y, which
# glTF export turns into +Z), colour it from the front reference into a flat palette texture, render checks.
# Usage: blender -b -P build.py -- <assets.json> <name> [--out <prefix>] [--glb <out.glb>]
import bpy, bmesh, sys, os, json
from collections import Counter, deque
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

argv = sys.argv[sys.argv.index('--') + 1:]
cfg_path, name = argv[0], argv[1]
opt = lambda k, d=None: argv[argv.index(k) + 1] if k in argv else d
art = os.path.dirname(os.path.abspath(cfg_path))
cfg = json.load(open(cfg_path))[name]
out = opt('--out', os.path.join(art, 'renders', 'build', name))
os.makedirs(os.path.dirname(out), exist_ok=True)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=os.path.join(art, cfg['mesh']))
meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
for o in bpy.context.scene.objects: o.select_set(o in meshes)
bpy.context.view_layer.objects.active = meshes[0]
if len(meshes) > 1: bpy.ops.object.join()
obj = bpy.context.view_layer.objects.active
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

# Normalise at up to 20k faces (height cfg.height, centred on x and y, feet on z = 0); colour is labelled there
# and carried to the decimated mesh, so colour edges don't follow the big triangles of the final budget.
def decimate(o, tris, group=None):
    m = o.modifiers.new('dec', 'DECIMATE'); m.ratio = min(1.0, tris / max(1, len(o.data.polygons)))
    if group: m.vertex_group, m.vertex_group_factor = group, 3
    bpy.context.view_layer.objects.active = o; bpy.ops.object.modifier_apply(modifier='dec')
decimate(obj, 20000)
co = np.array([v.co[:] for v in obj.data.vertices])
lo, hi = co.min(0), co.max(0)
k = cfg['height'] / (hi[2] - lo[2])
for v in obj.data.vertices:
    v.co = Vector(((v.co.x - (lo[0] + hi[0]) / 2) * k, (v.co.y - (lo[1] + hi[1]) / 2) * k, (v.co.z - lo[2]) * k))
obj.data.update()

# References: label every pixel with its nearest palette entry, only inside the alpha eroded by 3 px so the grey
# fringe of the cut-out never lands on the rim.
names = list(cfg['palette'])
pal = np.array([[int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)] for h in cfg['palette'].values()])
def lab(c):  # sRGB 0-1 -> CIELAB; lightness down-weighted so a facet's shading doesn't change its material
    c = np.where(c > 0.04045, ((c + 0.055) / 1.055) ** 2.4, c / 12.92)
    xyz = c @ np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]]).T / [0.9505, 1, 1.089]
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.stack([(116 * f[..., 1] - 16) * cfg.get('lightness', 0.35), 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)

def label_map(path):
    img = bpy.data.images.load(os.path.join(art, path))
    W, H = img.size
    px = np.array(img.pixels[:]).reshape(H, W, 4)[::-1]  # row 0 at the top
    alpha = px[..., 3] > 0.5
    ys, xs = np.nonzero(alpha)
    inner = alpha.copy()
    for _ in range(3):
        inner[1:] &= inner[:-1]; inner[:-1] &= inner[1:]; inner[:, 1:] &= inner[:, :-1]; inner[:, :-1] &= inner[:, 1:]
    d = ((lab(px[..., :3])[..., None, :] - lab(pal)[None, None]) ** 2).sum(-1)
    return np.where(inner, d.argmin(-1), -1), (xs.min(), xs.max(), ys.min(), ys.max())

bm = bmesh.new(); bm.from_mesh(obj.data); bm.faces.ensure_lookup_table()
mx0, mx1 = min(v.co.x for v in bm.verts), max(v.co.x for v in bm.verts)
mz1 = cfg['height']; my = max(abs(v.co.y) for v in bm.verts) + 1
bvh = BVHTree.FromBMesh(bm)
face_label = [-1] * len(bm.faces)

# Each view (the front, and a back view where there is one) labels the faces it really sees: facing the camera,
# not grazing, and the first thing a ray from the camera hits. The back image is mirrored left to right.
views = [(cfg['ref'], -1)] + ([(cfg['back_ref'], 1)] if cfg.get('back_ref') else [])
for path, side in views:
    labels, (ax0, ax1, ay0, ay1) = label_map(path)
    def label_at(p):
        u = (p.x - mx0) / (mx1 - mx0)
        c = int(round(ax0 + (u if side < 0 else 1 - u) * (ax1 - ax0)))
        r = int(round(ay0 + (mz1 - p.z) / mz1 * (ay1 - ay0)))
        return int(labels[r, c]) if 0 <= r < labels.shape[0] and 0 <= c < labels.shape[1] else -1
    for f in bm.faces:
        if f.normal.y * side < 0.3 or face_label[f.index] >= 0: continue
        c = f.calc_center_median()
        if bvh.ray_cast(Vector((c.x, side * my, c.z)), Vector((0, -side, 0)))[2] != f.index: continue
        got = [l for l in (label_at(c), *(label_at(c.lerp(v.co, 0.6)) for v in f.verts)) if l >= 0]
        if got: face_label[f.index] = Counter(got).most_common(1)[0][0]
seen = sum(l >= 0 for l in face_label)  # of the dense faces
# Whatever is still unseen takes the asset's fill colour if it has one (props, where spreading from a rim paints a
# whole side in the rim's iron), else the nearest seen colour across the surface.
if cfg.get('fill'): face_label = [l if l >= 0 else names.index(cfg['fill']) for l in face_label]
q = deque(f for f in bm.faces if face_label[f.index] >= 0)
while q:
    f = q.popleft()
    for e in f.edges:
        for g in e.link_faces:
            if face_label[g.index] < 0: face_label[g.index] = face_label[f.index]; q.append(g)

if any(l < 0 for l in face_label): print('UNSEEN', sum(l < 0 for l in face_label), 'faces on islands no view reaches: palette entry 0')
# Two passes of a majority filter: a face whose neighbours mostly agree on another colour takes it.
for _ in range(2):
    nxt = face_label[:]
    for f in bm.faces:
        nb = Counter(face_label[g.index] for e in f.edges for g in e.link_faces if g is not f)
        if not nb: continue  # a loose face
        top, n = nb.most_common(1)[0]
        if top != face_label[f.index] and n > nb[face_label[f.index]] + 1: nxt[f.index] = top
    face_label = nxt

# Small signal regions (eyes, a screen) are grown by a few rings of dense faces so they survive the decimation.
for lname, rings in cfg.get('grow', {}).items():
    li = names.index(lname)
    for _ in range(rings):
        edge = {g.index for f in bm.faces if face_label[f.index] == li for e in f.edges for g in e.link_faces}
        for i in edge: face_label[i] = li

# Keep colour edges dense through the decimation, then give each final face the label of the nearest dense face.
grp = obj.vertex_groups.new(name='edges')
edge_verts = {v.index for v in bm.verts if len({face_label[f.index] for f in v.link_faces}) > 1}
grp.add(list(edge_verts), 1.0, 'REPLACE')
dense = BVHTree.FromBMesh(bm); dense_label = face_label
bm.free()
decimate(obj, cfg['tris'], 'edges')
if len(obj.data.polygons) > cfg['tris'] * 1.05: decimate(obj, cfg['tris'])  # the group can stall it short
obj.vertex_groups.clear()
bm = bmesh.new(); bm.from_mesh(obj.data); bm.faces.ensure_lookup_table()
face_label = [dense_label[dense.find_nearest(f.calc_center_median())[2]] for f in bm.faces]

# Merge shading variants into one material colour, then one palette texture, one UV point per face.
merge = cfg.get('merge', {})
final = [n for n in names if n not in merge]
idx = [final.index(merge.get(n, n)) for n in names]
counts = Counter(final[idx[l]] for l in face_label if l >= 0)
uv = bm.loops.layers.uv.verify()
for f in bm.faces:
    i = idx[face_label[f.index]] if face_label[f.index] >= 0 else 0
    for lp in f.loops: lp[uv].uv = ((i + 0.5) / len(final), 0.5)
bm.to_mesh(obj.data); bm.free()
for p in obj.data.polygons: p.use_smooth = False

# Output colour: the palette entry, or an override ("out") where the reference's shading or darkness would lose a
# signal colour. Colours listed under "materials" also get their own plain material (the gallery can tint or drive
# it: the patron robot's body, Temperature's signal); they keep their texel so the texture layout never shifts.
hexc = lambda n: cfg.get('out', {}).get(n, cfg['palette'][n])
rgb = lambda n: [int(hexc(n)[i:i + 2], 16) / 255 for i in (0, 2, 4)]
tex = bpy.data.images.new(f'{name}-palette', len(final), 1)
tex.pixels = [c for n in final for c in (*rgb(n), 1.0)]
tex.filepath_raw = f'{out}-palette.png'; tex.file_format = 'PNG'; tex.save(); tex.pack()
mat = bpy.data.materials.new(name); mat.use_nodes = True
nt = mat.node_tree; bsdf = nt.nodes['Principled BSDF']
node = nt.nodes.new('ShaderNodeTexImage'); node.image = tex; node.interpolation = 'Closest'
nt.links.new(node.outputs['Color'], bsdf.inputs['Base Color']); bsdf.inputs['Roughness'].default_value = 0.9
obj.data.materials.clear(); obj.data.materials.append(mat)
own = {}
for mname, cols in cfg.get('materials', {}).items():
    m = bpy.data.materials.new(mname); m.use_nodes = True
    sl = [c ** 2.2 for c in rgb(cols[0])]  # base colour factors are linear
    m.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (*sl, 1)
    m.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 0.9
    m.diffuse_color = (*sl, 1)
    obj.data.materials.append(m)
    for c in cols: own[final.index(c)] = len(obj.data.materials) - 1
for p in obj.data.polygons:
    i = int(obj.data.uv_layers.active.data[p.loop_start].uv.x * len(final))
    p.material_index = own.get(i, 0)

sc = bpy.context.scene; sc.render.engine = 'BLENDER_WORKBENCH'
sc.display.shading.light = 'STUDIO'; sc.display.shading.color_type = 'TEXTURE'; sc.display.shading.show_specular_highlight = False
sc.world = bpy.data.worlds.new('w'); sc.world.color = (0.08, 0.06, 0.05)
cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam
cam.data.type = 'ORTHO'
def shot(tag, yaw, pitch, res, scale):
    import math
    yaw, pitch, r, mid = math.radians(yaw), math.radians(pitch), 8, cfg['height'] / 2
    cam.location = (r * math.sin(yaw) * math.cos(pitch), -r * math.cos(yaw) * math.cos(pitch), mid + r * math.sin(pitch))
    cam.rotation_euler = (Vector((0, 0, mid)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
    cam.data.ortho_scale = scale; sc.render.resolution_x = sc.render.resolution_y = res
    sc.render.filepath = f'{out}-{tag}.png'; bpy.ops.render.render(write_still=True)
size = max(cfg['height'], mx1 - mx0) * 1.15
shot('front', 0, 0, 512, size); shot('back', 180, 0, 512, size); shot('three-quarter', 35, 15, 512, size)
shot('gallery', 45, 35, 120, size * 1.1)
print('BUILD', name, 'tris', len(obj.data.polygons), 'seen', seen, 'of', len(face_label), 'faces', dict(counts))
bpy.ops.wm.save_as_mainfile(filepath=f'{out}.blend')
if opt('--glb'):  # unrigged assets export here; humanoids and Polly go through rig.py / polly.py
    for o in sc.objects: o.select_set(o is obj)
    bpy.ops.export_scene.gltf(filepath=opt('--glb'), export_format='GLB', use_selection=True, export_normals=False,
                              export_animations=False, export_yup=True)
