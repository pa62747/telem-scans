"""Build a coloured triangle mesh ("model") from a project's point cloud.

    python make_mesh.py <project_dir> [--voxel 0.02] [--depth 11] [--triangles 1500000]

Takes about 15-20 minutes for a 14M-point building on a 16-core laptop (Poisson and the
single-threaded simplification are the slow parts; --depth 10 is several times faster).
Keep the CPU free while it runs: a browser drawing the viewer in software starves it.

Writes into <project>/data/:
    mesh_body.glb   walls, floors, furniture (shown in the viewer's "model" mode)
    mesh_top.glb    the ceiling, split off at the same height as cloud_top/
    mesh.json       what the viewer needs to know (files, sizes, triangle counts)

Method: thin the cloud to a voxel grid, estimate normals and turn them towards the
scanner (nearest panorama position), screened Poisson surface reconstruction, then cut
away every part of the surface that is not close to real scan points (Poisson closes
holes with invented "bubbles"), simplify, and colour each vertex from the nearest
original points. Needs open3d, laspy, numpy, scipy (separate environment).
"""
import argparse
import json
import os
import struct
import time

import laspy
import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

CEILING_CUT = 2.2  # metres above the floor, as in prepare_viewer.py


def log(t0, msg):
    print(f"[{time.time() - t0:6.1f}s] {msg}", flush=True)


def write_glb(path, verts, colors, faces, origin):
    """Minimal glTF 2.0 binary: positions (float32, relative to origin, which goes into the
    node translation so big survey coordinates keep their precision), RGBA8 vertex colours,
    uint32 indices, unlit material (the colours already carry the scene's light)."""
    pos = (verts - origin).astype(np.float32)
    col = np.concatenate([colors, np.full((len(colors), 1), 255, np.uint8)], axis=1)
    idx = faces.astype(np.uint32).ravel()
    blobs = [pos.tobytes(), col.tobytes(), idx.tobytes()]
    views, offset = [], 0
    for i, b in enumerate(blobs):
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(b),
                      "target": 34963 if i == 2 else 34962})
        offset += len(b) + (-len(b)) % 4
    gltf = {
        "asset": {"version": "2.0", "generator": "telem make_mesh.py"},
        "extensionsUsed": ["KHR_materials_unlit"],
        "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "translation": [float(v) for v in origin]}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "COLOR_0": 1}, "indices": 2, "material": 0}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorFactor": [1, 1, 1, 1], "metallicFactor": 0, "roughnessFactor": 1},
                       "extensions": {"KHR_materials_unlit": {}}, "doubleSided": True}],
        "buffers": [{"byteLength": offset}],
        "bufferViews": views,
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(pos), "type": "VEC3",
             "min": pos.min(0).tolist(), "max": pos.max(0).tolist()},
            {"bufferView": 1, "componentType": 5121, "normalized": True, "count": len(col), "type": "VEC4"},
            {"bufferView": 2, "componentType": 5125, "count": len(idx), "type": "SCALAR"},
        ],
    }
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * ((-len(js)) % 4)
    binary = b"".join(b + b"\0" * ((-len(b)) % 4) for b in blobs)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(binary)))
        fh.write(struct.pack("<II", len(js), 0x4E4F534A) + js)
        fh.write(struct.pack("<II", len(binary), 0x004E4942) + binary)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("project")
    ap.add_argument("--voxel", type=float, default=0.02, help="point spacing used for the surface (m)")
    ap.add_argument("--depth", type=int, default=11, help="Poisson octree depth")
    ap.add_argument("--triangles", type=int, default=1_500_000, help="triangles kept after simplifying")
    ap.add_argument("--keep", type=float, default=2.5, help="cut surface farther than this many voxels from a scan point")
    a = ap.parse_args()
    t0 = time.time()
    data = os.path.join(a.project, "data")

    las = laspy.read(os.path.join(data, "cloud.las"))
    # C-ordered float64: Open3D copies anything else point by point (minutes instead of a second)
    xyz = np.column_stack([las.x, las.y, las.z]).astype(np.float64)
    rgb = np.column_stack([las.red, las.green, las.blue]).astype(np.float64)
    rgb = rgb / (65535.0 if rgb.max() > 255 else 255.0)
    origin = np.floor(xyz.min(0))
    log(t0, f"{len(xyz):,} points")

    pcd = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(np.ascontiguousarray(xyz - origin)))
    pcd.colors = o3d.utility.Vector3dVector(np.ascontiguousarray(rgb))
    pcd = pcd.voxel_down_sample(a.voxel)
    pcd, _ = pcd.remove_statistical_outlier(nb_neighbors=16, std_ratio=2.5)
    pts = np.asarray(pcd.points)
    log(t0, f"{len(pts):,} points after {a.voxel * 100:.0f} cm thinning")

    pcd.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=a.voxel * 5, max_nn=30))
    # face each normal towards where it was scanned from: the nearest panorama position
    panos = json.load(open(os.path.join(data, "panos.json")))
    cams = np.array([p["position"] for p in panos]) - origin
    _, near = cKDTree(cams).query(pts, k=1, workers=-1)
    nrm = np.asarray(pcd.normals)
    flip = np.einsum("ij,ij->i", nrm, cams[near] - pts) < 0
    nrm[flip] *= -1
    pcd.normals = o3d.utility.Vector3dVector(np.ascontiguousarray(nrm))
    log(t0, "normals")

    mesh, dens = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(
        pcd, depth=a.depth, scale=1.05, linear_fit=False, n_threads=-1)
    log(t0, f"poisson: {len(mesh.triangles):,} triangles")

    # keep only surface that lies on real scan points (removes the invented closures)
    v = np.asarray(mesh.vertices)
    dist, _ = cKDTree(pts).query(v, k=1, workers=-1, distance_upper_bound=a.voxel * a.keep * 2)
    mesh.remove_vertices_by_mask(dist > a.voxel * a.keep)
    mesh.remove_degenerate_triangles()
    mesh.remove_unreferenced_vertices()
    tri_c, n_c, _ = mesh.cluster_connected_triangles()
    tri_c, n_c = np.asarray(tri_c), np.asarray(n_c)
    mesh.remove_triangles_by_mask(n_c[tri_c] < 200)  # crumbs
    mesh.remove_unreferenced_vertices()
    log(t0, f"trimmed: {len(mesh.triangles):,} triangles")

    if len(mesh.triangles) > a.triangles:
        mesh = mesh.simplify_quadric_decimation(a.triangles)
        mesh.remove_degenerate_triangles()
        mesh.remove_unreferenced_vertices()
        log(t0, f"simplified: {len(mesh.triangles):,} triangles")

    # colour from the full-resolution cloud: mean of the nearest few points
    v = np.asarray(mesh.vertices)
    _, nn = cKDTree(xyz - origin).query(v, k=6, workers=-1)
    col = (rgb[nn].mean(1) * 255 + 0.5).clip(0, 255).astype(np.uint8)
    faces = np.asarray(mesh.triangles)
    log(t0, "coloured")

    # ceiling split by the same rule as the point cloud
    mj = json.load(open(os.path.join(data, "map.json")))
    lz = np.array([l["z"] for l in mj["levels"]])
    cz = (v[faces, 2].mean(1) + origin[2])
    lvl = np.clip(np.searchsorted(lz - 0.5, cz, side="right") - 1, 0, len(lz) - 1)
    top = (cz - lz[lvl]) > CEILING_CUT

    info = {"origin": origin.tolist(), "voxel": a.voxel, "depth": a.depth, "parts": {}}
    for name, sel in (("body", ~top), ("top", top)):
        f = faces[sel]
        used = np.unique(f)
        remap = np.full(len(v), -1, np.int64)
        remap[used] = np.arange(len(used))
        fn = f"mesh_{name}.glb"
        write_glb(os.path.join(data, fn), v[used] + origin, col[used], remap[f], origin)
        size = os.path.getsize(os.path.join(data, fn))
        info["parts"][name] = {"file": fn, "triangles": int(len(f)), "bytes": size}
        log(t0, f"{fn}: {len(f):,} triangles, {size / 1e6:.1f} MB")
    json.dump(info, open(os.path.join(data, "mesh.json"), "w"), indent=1)


if __name__ == "__main__":
    main()
