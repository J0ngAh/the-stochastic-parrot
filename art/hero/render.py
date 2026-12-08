# Render export.mjs's pub.glb and scene.json in Cycles, 1200x630, from one camera preset in presets.json.
# blender -b --factory-startup -P render.py -- <dir with pub.glb and scene.json> <presets.json> <preset> <out.png> [samples] [scale%]
import bpy, sys, json, math, os
from mathutils import Vector

d, presets, preset, out, *rest = sys.argv[sys.argv.index('--') + 1:]
samples, scale = (rest + ['256', '100'][len(rest):])[:2]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=os.path.join(d, 'pub.glb'))
S = json.load(open(os.path.join(d, 'scene.json')))
P = json.load(open(presets))[preset]
sc = bpy.context.scene
b = lambda x, y, z: Vector((x, -z, y))  # three (y up) -> blender (z up)
hexc = lambda h: tuple(((h >> s) & 255) / 255 for s in (16, 8, 0))

def srgb(c):
    return tuple(((v + 0.055) / 1.055) ** 2.4 if v > 0.04045 else v / 12.92 for v in c)

# Unlit (MeshBasicMaterial) parts: blob shadows and the name-tag atlas go (Cycles casts its own shadows; tags are
# gallery chrome); boards become lit diffuse; flames become real emitters, so the candles and the fire light the room.
EMIT = float(P.get('emit', 12))
def diffuse(name, tex=None, rgb=None, emit=0):
    m = bpy.data.materials.new(name); m.use_nodes = True
    nt = m.node_tree; p = nt.nodes['Principled BSDF']; p.inputs['Roughness'].default_value = 0.9
    if tex:
        t = nt.nodes.new('ShaderNodeTexImage'); t.image = tex.image; t.interpolation = 'Linear'
        nt.links.new(t.outputs['Color'], p.inputs['Base Color']); nt.links.new(t.outputs['Alpha'], p.inputs['Alpha'])
    if rgb:
        p.inputs['Base Color'].default_value = (*rgb[:3], 1)
    if emit:
        p.inputs['Emission Color'].default_value = (*rgb[:3], 1); p.inputs['Emission Strength'].default_value = emit
    return m
for o in list(sc.objects):
    if o.type != 'MESH' or 'MeshBasic' not in o.name:
        continue
    m = o.material_slots[0].material if o.material_slots else None
    nt = m.node_tree if m else None
    tex = nt and next((n for n in nt.nodes if n.type == 'TEX_IMAGE'), None)
    rgb = nt and next((tuple(n.inputs[0].default_value) for n in nt.nodes if n.type in ('BSDF_PRINCIPLED', 'EMISSION')), None)
    if tex and (tex.image.size[0] in (64, 2048)):
        bpy.data.objects.remove(o); continue
    if tex:
        o.material_slots[0].material = diffuse('board', tex=tex)
    elif rgb and max(rgb[:3]) < 0.05:  # the Cellar's locked veil: 45% dark, as the gallery draws it
        mm = diffuse('veil', rgb=rgb); mm.node_tree.nodes['Principled BSDF'].inputs['Alpha'].default_value = 0.45
        o.material_slots[0].material = mm; o.visible_shadow = False
    else:
        small = max(o.dimensions) < 0.15  # a candle flame, not the fire
        o.material_slots[0].material = diffuse('flame', rgb=rgb, emit=EMIT * (3 if small else 1))
        o.visible_shadow = False

for o in sc.objects:  # faceted, as the gallery draws meshes without normals
    if o.type == 'MESH':
        for f in o.data.polygons: f.use_smooth = False

lights = S['lights']
for L in lights:
    if L['type'] == 'HemisphereLight':
        w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True
        bg = w.node_tree.nodes['Background']
        bg.inputs[0].default_value = (*srgb(hexc(L['color'])), 1); bg.inputs[1].default_value = float(P.get('ambient', 0.35))
        nt = w.node_tree; dark = nt.nodes.new('ShaderNodeBackground'); dark.inputs[0].default_value = (*srgb(hexc(S['background'])), 1)
        lp = nt.nodes.new('ShaderNodeLightPath'); mix = nt.nodes.new('ShaderNodeMixShader')
        nt.links.new(lp.outputs['Is Camera Ray'], mix.inputs[0]); nt.links.new(bg.outputs[0], mix.inputs[1]); nt.links.new(dark.outputs[0], mix.inputs[2])
        nt.links.new(mix.outputs[0], nt.nodes['World Output'].inputs[0])
    elif L['type'] == 'DirectionalLight':
        d = bpy.data.lights.new('sun', 'SUN'); d.energy = float(P.get('sun', 2.2)); d.color = srgb(hexc(L['color'])); d.angle = math.radians(6)
        o = bpy.data.objects.new('sun', d); sc.collection.objects.link(o)
        o.rotation_euler = (-b(*L['pos'])).to_track_quat('-Z', 'Y').to_euler()
    elif L['type'] == 'PointLight':
        d = bpy.data.lights.new('hearth', 'POINT'); d.energy = float(P.get('hearth', 250)); d.color = srgb(hexc(L['color'])); d.shadow_soft_size = 0.3
        o = bpy.data.objects.new('hearth', d); sc.collection.objects.link(o); o.location = b(*L['pos'])

cam = bpy.data.cameras.new('cam'); co = bpy.data.objects.new('cam', cam); sc.collection.objects.link(co); sc.camera = co
if P['type'] == 'ORTHO':
    az, el = P['az'], P['el']
    co.location = b(math.sin(az) * 40, math.sin(el) * 40, math.cos(az) * 40) + b(*P['target'])
    cam.type = 'ORTHO'; cam.ortho_scale = P['scale']
else:
    co.location = b(*P['eye']); cam.lens = P['lens']
    if P.get('dof'):
        cam.dof.use_dof = True; cam.dof.focus_distance = (b(*P['target']) - co.location).length; cam.dof.aperture_fstop = P['dof']
co.rotation_euler = (b(*P['target']) - co.location).to_track_quat('-Z', 'Y').to_euler()
cam.clip_end = 200; cam.shift_y = float(P.get('shift', 0))

sc.render.resolution_x, sc.render.resolution_y, sc.render.resolution_percentage = 1200, 630, int(scale)
sc.render.engine = 'CYCLES'
sc.cycles.samples = int(samples); sc.cycles.use_denoising = True
prefs = bpy.context.preferences.addons['cycles'].preferences
try:
    prefs.compute_device_type = 'OPTIX'; prefs.get_devices()
    for dv in prefs.devices: dv.use = True
    sc.cycles.device = 'GPU'
except Exception as e:
    print('GPU unavailable, rendering on the CPU:', e)
sc.view_settings.view_transform = P.get('view', 'Standard'); sc.view_settings.look = P.get('look', 'None')
sc.render.filepath = out
bpy.ops.render.render(write_still=True)
