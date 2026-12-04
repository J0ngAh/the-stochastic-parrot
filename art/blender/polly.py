# Polly: three bones (perch, body, head) weighted by height, and one hand-keyed 3 s 'idle' loop: a slow lean and
# breath on the body, the head turning to look around and cocking. Big and slow, so it reads at 100 px.
# Usage: blender -b <build>.blend -P polly.py -- <assets.json> <name> <out.glb>
import bpy, sys, json, math
from mathutils import Quaternion

argv = sys.argv[sys.argv.index('--') + 1:]
cfg = json.load(open(argv[0]))[argv[1]]; feet, neck, top = cfg['rig']['feet'], cfg['rig']['neck'], cfg['height']
out = argv[2]
mesh = [o for o in bpy.context.scene.objects if o.type == 'MESH'][0]

arm = bpy.data.objects.new('polly', bpy.data.armatures.new('polly')); bpy.context.scene.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm; bpy.ops.object.mode_set(mode='EDIT')
eb = arm.data.edit_bones
for name, z0, z1, parent in (('perch', 0, feet, None), ('body', feet, neck, 'perch'), ('head', neck, top, 'body')):
    b = eb.new(name); b.head = (0, 0, z0); b.tail = (0, 0, z1)
    if parent: b.parent = eb[parent]
bpy.ops.object.mode_set(mode='OBJECT')

step = lambda a, b, z: min(1, max(0, (z - a) / (b - a)))
groups = {n: mesh.vertex_groups.new(name=n) for n in ('perch', 'body', 'head')}
for v in mesh.data.vertices:
    head = step(neck - 0.03, neck + 0.03, v.co.z); perch = 1 - step(feet - 0.015, feet + 0.015, v.co.z)
    for n, w in (('perch', perch), ('head', head), ('body', max(0, 1 - head - perch))):
        if w > 0: groups[n].add([v.index], w, 'REPLACE')
mesh.modifiers.new('rig', 'ARMATURE').object = arm
mesh.parent = arm

fps = bpy.context.scene.render.fps
act = bpy.data.actions.new('idle'); arm.animation_data_create(); arm.animation_data.action = act
keys = {  # seconds: (axis, degrees) per bone
    'body': [(0, 'X', 0), (0.75, 'X', 5), (1.5, 'X', 0), (2.25, 'X', 4), (3, 'X', 0)],
    # bone-local: Y runs up the bone, so a turn to look around is about Y; the cock of the head is about Z
    'head': [(0, 'Y', 0), (0.6, 'Y', 28), (1.2, 'Y', 28), (1.5, 'Z', 14), (2.1, 'Y', -24), (2.6, 'Y', -24), (3, 'Y', 0)],
}
for name, ks in keys.items():
    pb = arm.pose.bones[name]; pb.rotation_mode = 'QUATERNION'
    for t, axis, deg in ks:
        pb.rotation_quaternion = Quaternion({'X': (1, 0, 0), 'Y': (0, 1, 0), 'Z': (0, 0, 1)}[axis], math.radians(deg))
        pb.keyframe_insert('rotation_quaternion', frame=1 + t * fps)
arm.animation_data.action = None
tr = arm.animation_data.nla_tracks.new(); tr.name = 'idle'; st = tr.strips.new('idle', 1, act); st.name = 'idle'
if hasattr(st, 'action_slot') and act.slots: st.action_slot = act.slots[0]

for o in bpy.context.scene.objects: o.select_set(o in (mesh, arm))
bpy.context.view_layer.objects.active = arm
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', use_selection=True, export_normals=False,
                          export_animations=True, export_animation_mode='NLA_TRACKS', export_def_bones=True,
                          export_optimize_animation_size=True, export_skins=True, export_yup=True)
print('POLLY', len(mesh.data.vertices), 'verts')
