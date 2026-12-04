# Front and side orthographic renders of a built asset (.blend from build.py) with a known scale, for reading joint
# landmarks: 1 m = res / scale pixels, centred on x = 0 (front) or y = 0 (side) and z = height / 2.
# Usage: blender -b <name>.blend -P grid.py -- <out_prefix> <res>   (then art/gridlines.py draws the grid)
import bpy, sys, math
from mathutils import Vector
out, res = sys.argv[sys.argv.index('--') + 1], int(sys.argv[sys.argv.index('--') + 2])
sc = bpy.context.scene; cam = sc.camera
obj = [o for o in sc.objects if o.type == 'MESH'][0]
h = max((obj.matrix_world @ Vector(c)).z for c in obj.bound_box)
sc.render.resolution_x = sc.render.resolution_y = res
cam.data.ortho_scale = h * 1.2
for tag, loc in (('grid-front', (0, -8, h / 2)), ('grid-side', (8, 0, h / 2))):
    cam.location = loc
    cam.rotation_euler = (Vector((0, 0, h / 2)) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
    sc.render.filepath = f'{out}-{tag}.png'; bpy.ops.render.render(write_still=True)
print('GRID', h * 1.2, h / 2)
