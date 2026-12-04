# Headless preview: import a raw TripoSG GLB, decimate to a triangle budget, render a front, a three-quarter and
# a gallery-angle orthographic view in flat grey. Usage: blender -b -P preview.py -- <in.glb> <out_prefix> [tris]
import bpy, sys, math
from mathutils import Vector
args = sys.argv[sys.argv.index('--') + 1:]
src, out, tris = args[0], args[1], int(args[2]) if len(args) > 2 else 5000
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
obj = [o for o in bpy.context.scene.objects if o.type == 'MESH'][0]
bpy.context.view_layer.objects.active = obj
before = len(obj.data.polygons)
mod = obj.modifiers.new('dec', 'DECIMATE'); mod.ratio = min(1.0, tris / max(1, before))
bpy.ops.object.modifier_apply(modifier='dec')
after = len(obj.data.polygons)
mat = bpy.data.materials.new('clay'); mat.diffuse_color = (0.7, 0.7, 0.72, 1); obj.data.materials.clear(); obj.data.materials.append(mat)
# Normalise: feet on the ground, height 2.
bb = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
minz = min(v.z for v in bb)
size = max(max(v[i] for v in bb) - min(v[i] for v in bb) for i in range(3))
obj.scale *= 2 / size  # fit the largest dimension, so wide props stay in frame; bpy.context.view_layer.update()
bb = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
cx = sum(v.x for v in bb) / 8; cy = sum(v.y for v in bb) / 8; minz = min(v.z for v in bb)
obj.location -= Vector((cx, cy, minz))
sc = bpy.context.scene; sc.render.engine = 'BLENDER_WORKBENCH'
sc.display.shading.light = 'STUDIO'; sc.display.shading.color_type = 'MATERIAL'; sc.display.shading.show_cavity = True
sc.render.film_transparent = False; sc.world = bpy.data.worlds.new('w'); sc.world.color = (0.08, 0.06, 0.05)
cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam
cam.data.type = 'ORTHO'
def shot(name, yaw, pitch, size, res, scale):
    r = 8; yaw, pitch = math.radians(yaw), math.radians(pitch)
    cam.location = (r * math.sin(yaw) * math.cos(pitch), -r * math.cos(yaw) * math.cos(pitch), 1 + r * math.sin(pitch))
    d = Vector((0, 0, 1)) - cam.location; cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
    cam.data.ortho_scale = scale; sc.render.resolution_x = sc.render.resolution_y = res
    sc.render.filepath = f'{out}-{name}.png'; bpy.ops.render.render(write_still=True)
shot('front', 0, 0, 0, 512, 2.6)
shot('three-quarter', 35, 15, 0, 512, 2.6)
shot('gallery', 45, 35, 0, 120, 2.8)
print('FACES', before, '->', after)
