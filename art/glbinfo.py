# Summarise a GLB: size, triangles, vertices, materials, images, joints, animations (name, duration, channels) and
# bytes per kind of data. Usage: python3 glbinfo.py <file.glb>...
import json, struct, sys
for f in sys.argv[1:]:
    b = open(f, 'rb').read(); n = struct.unpack('<I', b[12:16])[0]; j = json.loads(b[20:20 + n])
    acc, views = j.get('accessors', []), j.get('bufferViews', [])
    used = {}
    def tally(kind, i): used[kind] = used.get(kind, 0) + views[acc[i]['bufferView']]['byteLength'] if 'bufferView' in acc[i] else 0
    tris = verts = 0
    for m in j.get('meshes', []):
        for p in m['primitives']:
            tris += acc[p['indices']]['count'] // 3 if 'indices' in p else 0; tally('indices', p['indices'])
            verts += acc[p['attributes']['POSITION']]['count']
            for k, i in p['attributes'].items(): tally(k, i)
    for a in j.get('animations', []):
        for s in a['samplers']: tally('anim', s['input']); tally('anim', s['output'])
    for im in j.get('images', []): used['image'] = used.get('image', 0) + views[im['bufferView']]['byteLength']
    anims = [(a['name'], round(max(acc[s['input']]['max'][0] for s in a['samplers']), 2), len(a['channels'])) for a in j.get('animations', [])]
    joints = [j['nodes'][i]['name'] for s in j.get('skins', []) for i in s['joints']]
    print(f, len(b), 'bytes; tris', tris, 'verts', verts, 'materials', [m.get('name') for m in j.get('materials', [])],
          'images', len(j.get('images', [])), '\n  joints', len(joints), joints, '\n  anims', anims, '\n  bytes', used)
