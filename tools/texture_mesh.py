"""Texture the model with colour from the panoramas.

    python texture_mesh.py <project_dir> [--texel 0.008] [--page 4096] [--full]

Reads data/mesh.json and the vertex-coloured mesh_body.glb / mesh_top.glb written by
make_mesh.py; writes data/meshtex_body.glb / meshtex_top.glb (JPEG texture pages inside)
and points mesh.json at them. The vertex-coloured files stay as the source for re-runs.

Method:
1. Atlas: every triangle is assigned to the axis its normal is closest to (±X, ±Y, ±Z);
   connected triangles of one axis inside one grid cell form a chart, flattened by dropping
   that axis. Charts are packed on shelves into square texture pages.
2. Every texel gets its 3D point on the surface. The panoramas that see it are found by
   casting a ray from the point to each nearby panorama centre (occluded = hits the mesh
   first). The best two are blended, weighted by closeness and how squarely they face it;
   views steeply down onto the floor below the scanner are avoided (operator area).
3. Colour is read from the panorama (E57 convention, as in the viewer), gaps between
   charts are filled outwards so seams do not show in the distance.
Needs open3d, numpy, scipy, pillow (the mesh environment).
"""
import argparse
import io
import json
import math
import os
import struct
import time

import numpy as np
import open3d as o3d
from PIL import Image
from scipy import ndimage
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

PAD = 3              # texels of gutter around each chart
CELL = 6.0           # metres: largest chart side, so a chart always fits a page
K_NEAR = 6           # panoramas considered per texel
MAX_DIST = 12.0      # metres
STEEP_DOWN = math.radians(55)  # below this, the floor under the scanner (operator fill)


def log(t0, msg):
    print(f"[{time.time() - t0:6.1f}s] {msg}", flush=True)


def quat_matrix(w, x, y, z):
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])


# ---------------------------------------------------------------- glTF in / out
def read_glb(path):
    """Positions (world), triangle indices and vertex colours of a GLB from make_mesh.py."""
    b = open(path, "rb").read()
    jlen = struct.unpack_from("<I", b, 12)[0]
    js = json.loads(b[20:20 + jlen])
    blen = struct.unpack_from("<I", b, 20 + jlen)[0]
    binary = b[28 + jlen:28 + jlen + blen]
    types = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}
    sizes = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}

    def acc(i):
        a = js["accessors"][i]
        v = js["bufferViews"][a["bufferView"]]
        n = sizes[a["type"]]
        arr = np.frombuffer(binary, types[a["componentType"]], a["count"] * n,
                            v.get("byteOffset", 0) + a.get("byteOffset", 0))
        return arr.reshape(-1, n)

    node = js["nodes"][0]
    t = np.array(node.get("translation", [0, 0, 0]), np.float64)
    prim = js["meshes"][node["mesh"]]["primitives"][0]
    V = acc(prim["attributes"]["POSITION"]).astype(np.float64) + t
    F = acc(prim["indices"]).reshape(-1, 3).astype(np.int64)
    C = acc(prim["attributes"]["COLOR_0"])[:, :3].astype(np.float32) if "COLOR_0" in prim["attributes"] \
        else np.full((len(V), 3), 160, np.float32)
    return V, F, C


def write_textured_glb(path, V, uv, page_faces, page_jpegs, origin):
    """Textured GLB, compact: positions as 16-bit integers on a grid (KHR_mesh_quantization;
    the node's scale and translation turn them back into metres), texture coordinates as
    normalised 16-bit, one primitive and JPEG image per texture page."""
    lo = V.min(0)
    step = max(float((V.max(0) - lo).max()) / 65535.0, 1e-6)
    q = np.round((V - lo) / step).astype(np.uint16)
    pos = np.zeros((len(V), 4), np.uint16)  # padded to 8 bytes: vertex data must be 4-byte aligned
    pos[:, :3] = q
    tuv = np.round(np.clip(uv, 0, 1) * 65535).astype(np.uint16)
    blobs, views, accessors = [], [], []

    def add_blob(data, target=None, stride=None):
        off = sum(len(b) + (-len(b)) % 4 for b in blobs)
        blobs.append(data)
        view = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target:
            view["target"] = target
        if stride:
            view["byteStride"] = stride
        views.append(view)
        return len(views) - 1

    accessors.append({"bufferView": add_blob(pos.tobytes(), 34962, 8), "componentType": 5123, "count": len(V),
                      "type": "VEC3", "min": q.min(0).tolist(), "max": q.max(0).tolist()})
    accessors.append({"bufferView": add_blob(tuv.tobytes(), 34962), "componentType": 5123, "normalized": True,
                      "count": len(V), "type": "VEC2"})
    prims, materials, textures, images = [], [], [], []
    for p, (faces, jpeg) in enumerate(zip(page_faces, page_jpegs)):
        idx = faces.astype(np.uint32).ravel()
        accessors.append({"bufferView": add_blob(idx.tobytes(), 34963), "componentType": 5125,
                          "count": len(idx), "type": "SCALAR"})
        images.append({"bufferView": add_blob(jpeg), "mimeType": "image/jpeg"})
        textures.append({"sampler": 0, "source": p})
        materials.append({"pbrMetallicRoughness": {"baseColorTexture": {"index": p}, "metallicFactor": 0, "roughnessFactor": 1},
                          "extensions": {"KHR_materials_unlit": {}}, "doubleSided": True})
        prims.append({"attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "indices": len(accessors) - 1, "material": p})
    total = sum(len(b) + (-len(b)) % 4 for b in blobs)
    gltf = {
        "asset": {"version": "2.0", "generator": "telem texture_mesh.py"},
        "extensionsUsed": ["KHR_materials_unlit", "KHR_mesh_quantization"],
        "extensionsRequired": ["KHR_mesh_quantization"],
        "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "translation": [float(v) for v in lo], "scale": [step, step, step]}],
        "meshes": [{"primitives": prims}],
        "materials": materials, "textures": textures, "images": images,
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}],
        "buffers": [{"byteLength": total}], "bufferViews": views, "accessors": accessors,
    }
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * ((-len(js)) % 4)
    binary = b"".join(b + b"\0" * ((-len(b)) % 4) for b in blobs)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(binary)))
        fh.write(struct.pack("<II", len(js), 0x4E4F534A) + js)
        fh.write(struct.pack("<II", len(binary), 0x004E4942) + binary)


def simplify(V, F, C, target):
    """Fewer triangles: with a photo texture the detail no longer needs the geometry."""
    m = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(np.ascontiguousarray(V)),
                                  o3d.utility.Vector3iVector(np.ascontiguousarray(F.astype(np.int32))))
    m = m.simplify_quadric_decimation(int(target))
    m.remove_degenerate_triangles()
    m.remove_unreferenced_vertices()
    V2 = np.asarray(m.vertices).copy()
    F2 = np.asarray(m.triangles).astype(np.int64)
    _, near = cKDTree(V).query(V2, k=1, workers=-1)  # fallback colours from the old vertices
    return V2, F2, C[near]


# ---------------------------------------------------------------- atlas
def build_atlas(V, F, texel, page):
    """Returns per-face chart page, per-corner texel coordinates (m×3×2, page pixels),
    face normals, and the number of pages."""
    P = V[F]
    n = np.cross(P[:, 1] - P[:, 0], P[:, 2] - P[:, 0])
    ln = np.linalg.norm(n, axis=1)
    n /= np.maximum(ln, 1e-12)[:, None]
    ax = np.argmax(np.abs(n), 1)
    pos_side = n[np.arange(len(F)), ax] > 0
    cls = ax * 2 + pos_side
    uv_axes = np.array([[1, 2], [0, 2], [0, 1]])[ax]
    Q = np.take_along_axis(P, uv_axes[:, None, :].repeat(3, 1), axis=2)  # m×3×2 metres
    cen = Q.mean(1)
    gi = np.floor(cen / CELL).astype(np.int64)
    group = np.unique(np.column_stack([cls, gi]), axis=0, return_inverse=True)[1].ravel()

    # faces sharing an edge and the same group belong to one chart
    m = len(F)
    E = np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]])
    E.sort(1)
    owner = np.tile(np.arange(m), 3)
    key = E[:, 0] * (len(V) + 1) + E[:, 1]
    o = np.argsort(key, kind="stable")
    key, owner = key[o], owner[o]
    same = key[1:] == key[:-1]
    a, b = owner[:-1][same], owner[1:][same]
    keep = group[a] == group[b]
    g = coo_matrix((np.ones(keep.sum()), (a[keep], b[keep])), shape=(m, m))
    n_ch, chart = connected_components(g, directed=False)
    chart = chart.astype(np.int64)  # int32 labels × vertex count overflows in later keys

    # chart boxes in metres → texels
    order = np.argsort(chart, kind="stable")
    starts = np.r_[0, np.flatnonzero(np.diff(chart[order])) + 1]
    qmin = np.minimum.reduceat(Q.min(1)[order], starts)
    qmax = np.maximum.reduceat(Q.max(1)[order], starts)
    size = np.ceil((qmax - qmin) / texel).astype(np.int64) + 1 + 2 * PAD  # w, h
    assert size.max() <= page, "chart larger than a page"

    # shelf packing, tallest first
    off = np.zeros((n_ch, 2), np.int64)
    pg = np.zeros(n_ch, np.int64)
    x = y = shelf = 0
    p = 0
    for c in np.argsort(-size[:, 1], kind="stable"):
        w, h = size[c]
        if x + w > page:
            x, y, shelf = 0, y + shelf, 0
        if y + h > page:
            p, x, y, shelf = p + 1, 0, 0, 0
        off[c] = (x, y)
        pg[c] = p
        x += w
        shelf = max(shelf, h)
    tc = (Q - qmin[chart][:, None, :]) / texel + PAD + 0.5 + off[chart][:, None, :]
    return chart, pg[chart], tc, n, p + 1


def rasterize(tc, page, faces_idx):
    """Texel centres covered by the given faces on one page: (pixel index, face, barycentrics)."""
    out_pix, out_face, out_bary = [], [], []
    T = tc[faces_idx]
    lo = np.floor(T.min(1) - 0.5).astype(np.int64)
    hi = np.ceil(T.max(1) - 0.5).astype(np.int64)
    wh = hi - lo + 1
    cnt = wh[:, 0] * wh[:, 1]
    e1, e2 = T[:, 1] - T[:, 0], T[:, 2] - T[:, 0]
    det = e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]
    ok = np.abs(det) > 1e-9
    good = np.flatnonzero(ok)
    csum = np.cumsum(cnt[good])
    for sel in np.split(good, np.searchsorted(csum, np.arange(8_000_000, csum[-1], 8_000_000))):
        if not len(sel):
            continue
        c = cnt[sel]
        f = np.repeat(sel, c)
        local = np.arange(c.sum()) - np.repeat(np.cumsum(c) - c, c)
        px = lo[f, 0] + local % wh[f, 0]
        py = lo[f, 1] + local // wh[f, 0]
        d0 = px + 0.5 - T[f, 0, 0]
        d1 = py + 0.5 - T[f, 0, 1]
        l1 = (d0 * e2[f, 1] - d1 * e2[f, 0]) / det[f]
        l2 = (e1[f, 0] * d1 - e1[f, 1] * d0) / det[f]
        l0 = 1 - l1 - l2
        inside = (l0 >= -1e-6) & (l1 >= -1e-6) & (l2 >= -1e-6) & (px >= 0) & (py >= 0) & (px < page) & (py < page)
        out_pix.append(py[inside] * page + px[inside])
        out_face.append(faces_idx[f[inside]])
        out_bary.append(np.column_stack([l0[inside], l1[inside], l2[inside]]).astype(np.float32))
    return np.concatenate(out_pix), np.concatenate(out_face), np.concatenate(out_bary)


# ---------------------------------------------------------------- colour from panoramas
def choose_views(X, N, cams, tree, scene):
    """For each surface point: the two best panoramas that see it and their weights."""
    k = min(K_NEAR, len(cams))
    dist, idx = tree.query(X, k=k, workers=-1)
    idx = idx.reshape(len(X), k)
    dist = dist.reshape(len(X), k)
    D = cams[idx] - X[:, None, :]
    dn = D / np.maximum(dist, 1e-6)[..., None]
    # Either side of a surface may face the camera: Poisson's orientation follows the nearest
    # panorama, which is sometimes behind the wall. The ray test keeps colour from leaking
    # through walls, so the side is taken from the camera, not from the normal.
    dot = np.einsum("ijk,ik->ij", dn, N)
    side = np.where(dot >= 0, 1.0, -1.0)
    facing = np.abs(dot)
    steep = np.arcsin(np.clip(dn[..., 2], -1, 1)) > STEEP_DOWN  # point far below the camera
    score = facing ** 2 / np.maximum(dist, 0.7) ** 2
    score[steep] *= 0.15
    cand = (facing > 0.12) & (dist < MAX_DIST)
    # occlusion: ray from just off the surface, on the camera's side, to the panorama centre
    org = X[:, None, :] + side[..., None] * N[:, None, :] * 0.015
    rays = np.concatenate([org, cams[idx] - org], 2).astype(np.float32)[cand]
    occ = np.zeros(cand.shape, bool)
    if len(rays):
        hit = scene.test_occlusions(o3d.core.Tensor(rays), tnear=0.0, tfar=0.985).numpy()
        occ[cand] = hit
    vis = cand & ~occ
    score = np.where(vis, score, 0)
    best = np.argsort(-score, 1)[:, :2]
    s = np.take_along_axis(score, best, 1)
    w = s ** 8  # the better view wins clearly; two similar views blend (no hard seam)
    tot = w.sum(1, keepdims=True)
    w = np.where(tot > 0, w / np.maximum(tot, 1e-30), 0)
    return np.take_along_axis(idx, best, 1), w.astype(np.float32)


def sample_pano(img, R, C, X):
    """Bilinear colour of world points X seen from a panorama at C with rotation R."""
    H, W = img.shape[:2]
    cam = (X - C) @ R  # R^T · d in row-vector form
    az = np.arctan2(cam[:, 1], cam[:, 0])
    el = np.arctan2(cam[:, 2], np.hypot(cam[:, 0], cam[:, 1]))
    u = ((math.pi - az) / (2 * math.pi)) % 1.0 * W - 0.5
    v = np.clip((math.pi / 2 - el) / math.pi * H - 0.5, 0, H - 1.001)
    x0 = np.floor(u).astype(np.int64)
    y0 = np.floor(v).astype(np.int64)
    fx, fy = (u - x0)[:, None], (v - y0)[:, None]
    x0 %= W
    x1 = (x0 + 1) % W
    y1 = np.minimum(y0 + 1, H - 1)
    return (img[y0, x0] * (1 - fx) * (1 - fy) + img[y0, x1] * fx * (1 - fy)
            + img[y1, x0] * (1 - fx) * fy + img[y1, x1] * fx * fy)


def fill_gutters(rgb, mask, rounds=PAD * 2 + 2):
    """Grow chart colours into the empty texels around them."""
    rgb = rgb.copy()
    m = mask.astype(np.float32)
    for _ in range(rounds):
        if m.all():
            break
        num = np.stack([ndimage.uniform_filter(rgb[..., c] * m, 3) for c in range(3)], -1)
        den = ndimage.uniform_filter(m, 3)
        grow = (m == 0) & (den > 0)
        rgb[grow] = num[grow] / den[grow, None]
        m[grow] = 1
    rgb[m == 0] = 200
    return rgb


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("project")
    ap.add_argument("--texel", type=float, default=0.008, help="texture resolution on the surface (m)")
    ap.add_argument("--page", type=int, default=4096, help="texture page size (px)")
    ap.add_argument("--full", action="store_true", help="read the full 8192 px panoramas (slower)")
    ap.add_argument("--quality", type=int, default=85, help="JPEG quality of the texture pages")
    ap.add_argument("--triangles", type=int, default=0, help="simplify the model to about this many triangles first (0 = keep)")
    a = ap.parse_args()
    t0 = time.time()
    data = os.path.join(a.project, "data")
    info = json.load(open(os.path.join(data, "mesh.json")))
    src = info.get("source") or {k: v["file"] for k, v in info["parts"].items()}
    origin = np.array(info["origin"], np.float64)

    parts = {k: read_glb(os.path.join(data, f)) for k, f in src.items()}
    log(t0, ", ".join(f"{k}: {len(F):,} triangles" for k, (V, F, C) in parts.items()))
    total = sum(len(F) for V, F, C in parts.values())
    if a.triangles and total > a.triangles:
        parts = {k: simplify(V, F, C, a.triangles * len(F) / total) for k, (V, F, C) in parts.items()}
        log(t0, "simplified: " + ", ".join(f"{k}: {len(F):,} triangles" for k, (V, F, C) in parts.items()))

    # ray scene: the whole model (walls and ceiling both hide things)
    scene = o3d.t.geometry.RaycastingScene()
    for V, F, C in parts.values():
        scene.add_triangles(o3d.core.Tensor((V - origin).astype(np.float32)), o3d.core.Tensor(F.astype(np.uint32)))
    panos = json.load(open(os.path.join(data, "panos.json")))
    cams_w = np.array([p["position"] for p in panos], np.float64)
    cams = cams_w - origin
    rots = [quat_matrix(*p["quaternion"]) for p in panos]
    tree = cKDTree(cams)
    suffix = "" if a.full else "_m"

    out_parts = {}
    for name, (V, F, Cv) in parts.items():
        chart, fpage, tc, fn, n_pages = build_atlas(V, F, a.texel, a.page)
        log(t0, f"{name}: {chart.max() + 1:,} charts on {n_pages} page(s) of {a.page}px at {a.texel * 1000:.0f} mm")
        Vl = V - origin
        page_jpegs, page_faces = [], []
        # one vertex per (vertex, chart): a chart's corners share texture coordinates
        corner_key = chart[:, None] * len(V) + F
        uniq, inv = np.unique(corner_key.ravel(), return_inverse=True)
        newF = inv.reshape(-1, 3)
        newV = V[uniq % len(V)]
        uv = np.zeros((len(uniq), 2))
        uv[newF.ravel()] = tc.reshape(-1, 2) / a.page
        for p in range(n_pages):
            fsel = np.flatnonzero(fpage == p)
            pix, face, bary = rasterize(tc, a.page, fsel)
            X = np.einsum("ij,ijk->ik", bary.astype(np.float64), Vl[F[face]])
            N = fn[face]
            acc = np.zeros((len(pix), 3), np.float32)
            wsum = np.zeros(len(pix), np.float32)
            views = np.zeros((len(pix), 2), np.int64)
            wts = np.zeros((len(pix), 2), np.float32)
            for s in range(0, len(pix), 1_000_000):
                views[s:s + 1_000_000], wts[s:s + 1_000_000] = choose_views(X[s:s + 1_000_000], N[s:s + 1_000_000], cams, tree, scene)
            log(t0, f"{name} page {p + 1}/{n_pages}: {len(pix):,} texels, "
                    f"{(wts.sum(1) == 0).mean() * 100:.1f}% seen by no panorama")
            for pi in np.unique(views[wts > 0]):
                hit = (views == pi) & (wts > 0)
                rows = np.flatnonzero(hit.any(1))
                w = (wts * hit)[rows].sum(1)
                img = np.asarray(Image.open(os.path.join(data, "panos", f"{panos[pi]['id']}{suffix}.jpg")).convert("RGB"), np.float32)
                acc[rows] += sample_pano(img, rots[pi], cams[pi], X[rows]) * w[:, None]
                wsum[rows] += w
            none = wsum == 0  # unseen: fall back to the scan colour
            if none.any():
                acc[none] = np.einsum("ij,ijk->ik", bary[none], Cv[F[face[none]]])
                wsum[none] = 1
            rgb = np.zeros((a.page * a.page, 3), np.float32)
            mask = np.zeros(a.page * a.page, bool)
            rgb[pix] = acc / wsum[:, None]
            mask[pix] = True
            rgb = fill_gutters(rgb.reshape(a.page, a.page, 3), mask.reshape(a.page, a.page))
            buf = io.BytesIO()
            Image.fromarray(np.clip(rgb + 0.5, 0, 255).astype(np.uint8)).save(buf, "JPEG", quality=a.quality, optimize=True)
            page_jpegs.append(buf.getvalue())
            page_faces.append(newF[fsel])
            log(t0, f"{name} page {p + 1}: {len(buf.getvalue()) / 1e6:.1f} MB")
        fname = f"meshtex_{name}.glb"
        write_textured_glb(os.path.join(data, fname), newV, uv, page_faces, page_jpegs, origin)
        size = os.path.getsize(os.path.join(data, fname))
        out_parts[name] = {"file": fname, "triangles": int(len(F)), "bytes": size, "pages": n_pages}
        log(t0, f"{fname}: {size / 1e6:.1f} MB")

    info["source"] = src
    info["parts"] = out_parts
    info["textured"] = {"texel": a.texel, "page": a.page}
    json.dump(info, open(os.path.join(data, "mesh.json"), "w"), indent=1)


if __name__ == "__main__":
    main()
