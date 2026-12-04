# Rig a built humanoid (build.py's .blend) on the KayKit Adventurers armature (CC0) and export a GLB with only the
# clips idle, walk and sit:
#   1. bone lengths are set to the asset's joint landmarks (assets.json "rig"), directions kept;
#   2. a copy of the armature is posed onto the limbs, its pose made its rest, and the mesh gets automatic weights there;
#   3. each KayKit clip is retargeted onto that copy as rotations away from KayKit's idle pose (see below).
# Usage: blender -b <build>.blend -P rig.py -- <assets.json> <name> <Knight.glb> <out.glb>
import bpy, sys, json
from mathutils import Vector, Matrix

argv = sys.argv[sys.argv.index('--') + 1:]
cfg = json.load(open(argv[0]))[argv[1]]; rig = cfg['rig']
knight, out = argv[2], argv[3]
CLIPS = {'Idle': 'idle', 'Walking_A': 'walk', 'Sit_Chair_Idle': 'sit'}
KEEP = ['root', 'hips', 'spine', 'chest', 'head'] + [f'{b}.{s}' for s in 'lr' for b in
        ('upperarm', 'lowerarm', 'wrist', 'hand', 'upperleg', 'lowerleg', 'foot', 'toes')]
mesh = [o for o in bpy.context.scene.objects if o.type == 'MESH'][0]

def select(*objs, active):
    bpy.ops.object.mode_set(mode='OBJECT') if bpy.context.object and bpy.context.object.mode != 'OBJECT' else None
    for o in bpy.context.scene.objects: o.select_set(o in objs)
    bpy.context.view_layer.objects.active = active

# KayKit armature and the three clips; everything else from the file goes.
before = set(bpy.context.scene.objects)
bpy.context.scene.render.fps = 30  # KayKit's clips are 30 fps; at 24 the import cuts their last frames
bpy.ops.import_scene.gltf(filepath=knight)
arm = next(o for o in set(bpy.context.scene.objects) - before if o.type == 'ARMATURE')
for o in set(bpy.context.scene.objects) - before - {arm}: bpy.data.objects.remove(o)
actions = {}
for a in list(bpy.data.actions):
    base = a.name.split('|')[-1].split('_Rig')[0]
    if base in CLIPS: a.name = CLIPS[base]; actions[CLIPS[base]] = a
    else: bpy.data.actions.remove(a)
assert sorted(actions) == ['idle', 'sit', 'walk'], [a.name for a in bpy.data.actions]
arm.animation_data_clear()
for pb in arm.pose.bones: pb.matrix_basis = Matrix()  # the imported action's pose would be baked into the rest

# Scale to the asset (the clips' translations too), drop helper bones, then set lengths to the landmarks.
L = {k: Vector(v) for k, v in rig.items() if isinstance(v, list) and len(v) == 3}
mirror = lambda v: Vector((-v.x, v.y, v.z))
select(arm, active=arm); bpy.ops.object.mode_set(mode='EDIT')
eb = arm.data.edit_bones
s = L['neck'].z / eb['head'].head.z
for b in list(eb):
    if b.name not in KEEP: eb.remove(b)
for b in eb: b.head *= s; b.tail *= s
for a in actions.values():
    for fc in a.fcurves if hasattr(a, 'fcurves') else [c for l in a.layers for st in l.strips for cb in st.channelbags for c in cb.fcurves]:
        if fc.data_path.endswith('location'):
            for kp in fc.keyframe_points: kp.co.y *= s; kp.handle_left.y *= s; kp.handle_right.y *= s
def place(name, head, a, b=None):  # head at a point, keep the direction; length |b - a| (the landmark pair), or |a - head|
    e = eb[name]; d = (e.tail - e.head).normalized(); e.head = head; e.tail = head + d * ((b - a) if b is not None else (a - head)).length
neck = L['neck']; pelvis = Vector((0, neck.y, rig['pelvis']))
place('hips', pelvis, pelvis + Vector((0, 0, (neck.z - pelvis.z) * 0.2)))
place('spine', eb['hips'].tail.copy(), eb['hips'].tail + Vector((0, 0, (neck.z - pelvis.z) * 0.45)))
place('chest', eb['spine'].tail.copy(), neck)
place('head', neck, Vector((0, neck.y, rig['top'])))
for side, f in (('l', lambda v: v), ('r', mirror)):
    sh, el, wr, ha = f(L['shoulder']), f(L['elbow']), f(L['wrist']), f(L['hand'])
    hp, kn, an, to = f(L['hip']), f(L['knee']), f(L['ankle']), f(L['toe'])
    ball = Vector((to.x, an.y + 0.45 * (to.y - an.y), to.z))
    wrist_end = wr + (ha - wr) * 0.4
    # chained bones start at the parent's tail (KayKit's direction) and take the length between their two landmarks;
    # the fitting pose below then turns each onto its landmarks
    chain = [('upperarm', sh, el), ('lowerarm', el, wr), ('wrist', wr, wrist_end), ('hand', wrist_end, ha),
             ('upperleg', hp, kn), ('lowerleg', kn, an), ('foot', an, ball), ('toes', ball, to)]
    for name, a, b in chain:
        head = a if name in ('upperarm', 'upperleg') else eb[f'{prev}.{side}'].tail.copy()
        place(f'{name}.{side}', head, a, b); prev = name
bpy.ops.object.mode_set(mode='OBJECT')

# Fitting pose: each limb bone turned (parent first) so its tail reaches the next landmark.
def aim(a, name, target):
    pb = a.pose.bones[name]; M = pb.matrix.copy(); head = M.translation.copy()
    q = M.col[1].xyz.normalized().rotation_difference((target - head).normalized())
    pb.matrix = Matrix.Translation(head) @ q.to_matrix().to_4x4() @ M.to_3x3().to_4x4()
    bpy.context.view_layer.update()
fit = arm.copy(); fit.data = arm.data.copy(); bpy.context.scene.collection.objects.link(fit)
for side, f in (('l', lambda v: v), ('r', mirror)):
    wr, ha, an, to = f(L['wrist']), f(L['hand']), f(L['ankle']), f(L['toe'])
    for name, t in (('upperarm', f(L['elbow'])), ('lowerarm', wr), ('wrist', wr + (ha - wr) * 0.4), ('hand', ha),
                    ('upperleg', f(L['knee'])), ('lowerleg', an), ('foot', Vector((to.x, an.y + 0.45 * (to.y - an.y), to.z))), ('toes', to)):
        aim(fit, f'{name}.{side}', t)
select(fit, active=fit); bpy.ops.object.mode_set(mode='POSE'); bpy.ops.pose.armature_apply(selected=False)
bpy.ops.object.mode_set(mode='OBJECT')
for side, f in (('l', lambda v: v), ('r', mirror)):  # every fitted joint must sit on its landmark
    wr, ha = f(L['wrist']), f(L['hand'])
    for name, want in (('lowerarm', f(L['elbow'])), ('wrist', wr), ('hand', wr + (ha - wr) * 0.4), ('lowerleg', f(L['knee'])), ('foot', f(L['ankle']))):
        got = fit.data.bones[f'{name}.{side}'].head_local
        assert (got - want).length < 0.03, f'{name}.{side} at {tuple(got)}, landmark {tuple(want)}'

# Bone heat fails on small meshes (Old Weights, 1.15 units tall, got no weights at all), so it runs at 10x scale.
mesh.scale = fit.scale = (10, 10, 10)
select(mesh, fit, active=fit); bpy.ops.object.parent_set(type='ARMATURE_AUTO')
mesh.scale = fit.scale = (1, 1, 1); mesh.matrix_parent_inverse = Matrix()
# Any vertex bone heat leaves unweighted gets inverse-distance weights to its two nearest bones (fitting pose).
def seg_dist(p, a, b):
    ab = b - a; t = max(0.0, min(1.0, (p - a).dot(ab) / max(ab.length_squared, 1e-9))); return (p - (a + ab * t)).length
bones = [(b.name, fit.matrix_world @ b.head_local, fit.matrix_world @ b.tail_local) for b in fit.data.bones if b.name in KEEP]
unweighted = [v for v in mesh.data.vertices if not v.groups]
for v in unweighted:
    near = sorted((seg_dist(v.co, h, t), n) for n, h, t in bones)[:2]
    ws = [1 / max(d, 1e-4) ** 4 for d, _ in near]
    for (d, n), w in zip(near, ws):
        g = mesh.vertex_groups.get(n) or mesh.vertex_groups.new(name=n); g.add([v.index], w / sum(ws), 'REPLACE')
groups = {g.index: g.name for g in mesh.vertex_groups}
print('WEIGHTS bone heat left', len(unweighted), 'of', len(mesh.data.vertices), 'to the nearest-bone fallback')

# Rigid parts: each listed bone's weights move to its nearest ancestor not listed (Tiny's arms to the chest, the
# robot's toes to the feet); every vertex of the listed colours rides wholly on the chest.
chest = mesh.vertex_groups['chest']
rigid = {f'{b}.{s}' for b in rig.get('rigid_bones', []) for s in 'lr'}
def keeper(n):
    while n in rigid: n = fit.data.bones[n].parent.name
    return n
pal = list(n for n in cfg['palette'] if n not in cfg.get('merge', {}))
uvl = mesh.data.uv_layers.active.data
rigid_verts = {mesh.data.loops[li].vertex_index for p in mesh.data.polygons for li in p.loop_indices
               if pal[int(uvl[li].uv.x * len(pal))] in rig.get('rigid_colours', [])}
for v in mesh.data.vertices:
    have = {groups[g.group]: g.weight for g in v.groups}  # read first: removing from a vertex invalidates v.groups
    if v.index in rigid_verts: want = {'chest': 1.0}
    elif any(n in rigid for n in have):
        want = {}
        for n, x in have.items(): want[keeper(n)] = want.get(keeper(n), 0) + x
    else: continue
    for n in have: mesh.vertex_groups[n].remove([v.index])
    for n, x in want.items():
        (mesh.vertex_groups.get(n) or mesh.vertex_groups.new(name=n)).add([v.index], min(1.0, x), 'REPLACE')
for n in rigid: mesh.vertex_groups.remove(mesh.vertex_groups[n]) if n in mesh.vertex_groups else None
chest.add([v.index for v in mesh.data.vertices if not v.groups], 1.0, 'REPLACE')  # else glTF adds a neutral bone

# Retarget. KayKit's proportions differ (short upper arms held out, forearms hanging), so its bone angles can't be
# copied as they are: on long arms they splay into wings. Instead the first frame of KayKit's idle stands for our
# rest pose, and every frame applies each bone's rotation away from that neutral pose (in armature space) to our
# rest. Bone positions follow our own chain; the hips also take the clip's translation (the bob, the drop to sit).
mesh.data.validate()
sc = bpy.context.scene
def play(a):
    arm.animation_data.action = a
    if hasattr(arm.animation_data, 'action_slot') and a.slots: arm.animation_data.action_slot = a.slots[0]
def pose(): return {n: arm.pose.bones[n].matrix.copy() for n in KEEP}
arm.animation_data_create(); play(actions['idle']); sc.frame_set(int(actions['idle'].frame_range[0])); N = pose()
rest = {n: fit.data.bones[n].matrix_local.copy() for n in KEEP}
parent = {n: fit.data.bones[n].parent.name if fit.data.bones[n].parent else None for n in KEEP}
fit.animation_data_create(); baked = {}
for pb in fit.pose.bones: pb.rotation_mode = 'QUATERNION'
for name, a in actions.items():
    play(a); new = bpy.data.actions.new(name); fit.animation_data.action = new
    for f in range(int(a.frame_range[0]), int(a.frame_range[1]) + 1):
        sc.frame_set(f); P = pose(); T = {}
        for n in KEEP:  # parents first
            q = P[n].to_quaternion() @ N[n].to_quaternion().inverted()
            if parent[n] is None or n == 'hips':
                head = rest[n].translation + (P[n].translation - N[n].translation)
            else:
                head = (T[parent[n]] @ rest[parent[n]].inverted() @ rest[n]).translation
            T[n] = Matrix.Translation(head) @ (q.to_matrix() @ rest[n].to_3x3()).to_4x4()
            base = rest[n] if parent[n] is None else T[parent[n]] @ rest[parent[n]].inverted() @ rest[n]
            pb = fit.pose.bones[n]; pb.matrix_basis = base.inverted() @ T[n]
            pb.keyframe_insert('rotation_quaternion', frame=f); pb.keyframe_insert('location', frame=f)
    baked[name] = new; fit.animation_data.action = None
for pb in fit.pose.bones: pb.matrix_basis = Matrix()
bpy.data.objects.remove(arm)
for a in list(actions.values()): bpy.data.actions.remove(a)
for name, a in baked.items(): a.name = name
arm = fit; actions = baked

# One NLA track per clip, so the exporter writes exactly these three animations, named as the gallery plays them.
for name, a in actions.items():
    tr = arm.animation_data.nla_tracks.new(); tr.name = name
    st = tr.strips.new(name, int(a.frame_range[0]), a); st.name = name
    if hasattr(st, 'action_slot') and a.slots: st.action_slot = a.slots[0]
select(mesh, arm, active=arm)
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_normals=False,
                          export_animations=True, export_animation_mode='NLA_TRACKS', export_def_bones=True,
                          export_optimize_animation_size=True, export_skins=True, export_yup=True)
bpy.ops.wm.save_as_mainfile(filepath=bpy.data.filepath.rsplit('.', 1)[0] + '-rig.blend')
print('RIGGED', argv[1], 'scale', round(s, 3), 'verts', len(mesh.data.vertices), 'groups', len(mesh.vertex_groups))
