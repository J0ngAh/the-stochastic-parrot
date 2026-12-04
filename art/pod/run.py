# TripoSG on RGBA inputs only: the background is already cut out, so no RMBG model is downloaded or loaded
# (RMBG-1.4 is CC BY-NC). prepare_image() only calls rmbg_net when the alpha is missing; with None that crashes,
# which is the point.
import sys, os
sys.path.insert(0, '/workspace/TripoSG/scripts'); sys.path.insert(0, '/workspace/TripoSG')
import numpy as np, torch, trimesh
from triposg.pipelines.pipeline_triposg import TripoSGPipeline
from image_process import prepare_image
import pymeshlab

def simplify_mesh(mesh, n_faces):  # from TripoSG's scripts/inference_triposg.py (MIT; that script imports the RMBG wrapper)
    if mesh.faces.shape[0] <= n_faces:
        return mesh
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(vertex_matrix=mesh.vertices, face_matrix=mesh.faces))
    ms.meshing_merge_close_vertices()
    ms.meshing_decimation_quadric_edge_collapse(targetfacenum=n_faces)
    m = ms.current_mesh()
    return trimesh.Trimesh(vertices=m.vertex_matrix(), faces=m.face_matrix())

SEEDS = [int(x) for x in os.environ.get('SEEDS', '42,7').split(',')]
pipe = TripoSGPipeline.from_pretrained('/workspace/TripoSG/pretrained_weights/TripoSG').to('cuda', torch.float16)
for path in sys.argv[1:]:
    name = os.path.splitext(os.path.basename(path))[0]
    img = prepare_image(path, bg_color=np.array([1.0, 1.0, 1.0]), rmbg_net=None)
    for seed in SEEDS:
        with torch.no_grad():
            out = pipe(image=img, generator=torch.Generator(device='cuda').manual_seed(seed),
                       num_inference_steps=50, guidance_scale=7.0).samples[0]
        mesh = trimesh.Trimesh(out[0].astype(np.float32), np.ascontiguousarray(out[1]))
        mesh.export(f'/workspace/out/{name}-s{seed}-raw.glb')
        simplify_mesh(mesh, 20000).export(f'/workspace/out/{name}-s{seed}-20k.glb')
        simplify_mesh(mesh, 8000).export(f'/workspace/out/{name}-s{seed}-8k.glb')
        print(name, seed, 'faces', mesh.faces.shape[0], 'peak GB', round(torch.cuda.max_memory_allocated() / 2**30, 2), flush=True)
