"""Derive viewer extras from an extracted project.

Usage:
    python prepare_viewer.py <project_dir>

Reads  <project_dir>/data/cloud.las and data/panos.json
Writes <project_dir>/data/panos.json   (adds "floor" z and "level" per panorama)
       <project_dir>/data/map_<level>.png  top-down plan image per level
       <project_dir>/data/map.json     levels, map bounds and pixel size
"""
import json
import os
import sys

import laspy
import numpy as np
from PIL import Image

PIXEL = 0.03  # metres per map pixel
MAX_LINK = 10.0  # metres: farthest panorama offered for a jump
CEILING_CUT = 2.2  # metres above the floor: points higher go to the ceiling cloud


def main():
    proj = sys.argv[1]
    data = os.path.join(proj, "data")
    las = laspy.read(os.path.join(data, "cloud.las"))
    x, y, z = np.asarray(las.x), np.asarray(las.y), np.asarray(las.z)
    panos = json.load(open(os.path.join(data, "panos.json")))

    # floor under each panorama: low percentile of z within 0.6 m horizontally
    order = np.argsort(x)
    xs = x[order]
    for p in panos:
        px, py, pz = p["position"]
        lo, hi = np.searchsorted(xs, [px - 0.6, px + 0.6])
        sel = order[lo:hi]
        sel = sel[(np.hypot(x[sel] - px, y[sel] - py) < 0.6) & (z[sel] < pz - 0.5)]
        p["floor"] = float(np.percentile(z[sel], 5)) if len(sel) > 50 else float(pz - 1.7)

    # group panoramas into levels by floor height (gap > 2 m starts a new level)
    floors = sorted({round(p["floor"], 2) for p in panos})
    levels = []
    for f in floors:
        if levels and f - levels[-1][-1] < 2.0:
            levels[-1].append(f)
        else:
            levels.append([f])
    level_z = [float(np.median(l)) for l in levels]
    for p in panos:
        p["level"] = int(np.argmin([abs(p["floor"] - lz) for lz in level_z]))

    xmin, xmax = float(x.min()) - 1, float(x.max()) + 1
    ymin, ymax = float(y.min()) - 1, float(y.max()) + 1
    W = int((xmax - xmin) / PIXEL) + 1
    H = int((ymax - ymin) / PIXEL) + 1
    maps = []
    for li, fz in enumerate(level_z):
        col = ((x - xmin) / PIXEL).astype(int)
        row = ((ymax - y) / PIXEL).astype(int)
        def count(mask):
            return np.bincount(row[mask] * W + col[mask], minlength=W * H).reshape(H, W)

        floor_cnt = count((z > fz - 0.15) & (z <= fz + 0.3))
        low_cnt = count((z > fz + 0.3) & (z <= fz + 1.4))    # furniture
        wall_cnt = count((z > fz + 1.4) & (z < fz + 2.2))    # walls, tall objects
        img = np.full((H, W, 4), 0, np.uint8)
        img[floor_cnt > 0] = (240, 238, 233, 255)
        img[low_cnt > 3] = (205, 203, 198, 255)
        wall_px = wall_cnt > 3
        dens = np.clip(wall_cnt[wall_px] / 20.0, 0, 1)
        shade = (40 + (1 - dens) * 90).astype(np.uint8)
        img[wall_px, 0] = shade
        img[wall_px, 1] = shade
        img[wall_px, 2] = shade
        img[wall_px, 3] = 255
        name = f"map_{li}.png"
        Image.fromarray(img, "RGBA").save(os.path.join(data, name))
        maps.append({"level": li, "z": fz, "image": name})

        # line of sight between panoramas on this level, through the wall mask
        blocked = wall_cnt > 3
        lvl = [p for p in panos if p["level"] == li]
        for a in lvl:
            a["links"] = []
            ax, ay = (a["position"][0] - xmin) / PIXEL, (ymax - a["position"][1]) / PIXEL
            for b in lvl:
                if b is a:
                    continue
                d = np.hypot(a["position"][0] - b["position"][0], a["position"][1] - b["position"][1])
                if d > MAX_LINK:
                    continue
                bx, by = (b["position"][0] - xmin) / PIXEL, (ymax - b["position"][1]) / PIXEL
                n = int(max(abs(bx - ax), abs(by - ay))) + 1
                t = np.linspace(0.05, 0.95, n)  # skip the ends: markers can stand next to a wall
                cols = np.round(ax + (bx - ax) * t).astype(int)
                rows = np.round(ay + (by - ay) * t).astype(int)
                if not blocked[rows, cols].any():
                    a["links"].append(b["id"])

    # split the cloud: "top" = above head height of the level a point belongs to (ceiling),
    # "body" = everything else. The viewer hides "top" for a dollhouse view.
    lz = np.array(level_z)
    lvl_idx = np.clip(np.searchsorted(lz - 0.5, z, side="right") - 1, 0, len(lz) - 1)
    top = (z - lz[lvl_idx]) > CEILING_CUT
    for name, mask in (("cloud_body.las", ~top), ("cloud_top.las", top)):
        out = laspy.LasData(las.header)
        out.points = las.points[mask]
        out.write(os.path.join(data, name))
    print(f"split: {int((~top).sum()):,} body / {int(top.sum()):,} ceiling points")

    json.dump(panos, open(os.path.join(data, "panos.json"), "w"), indent=1)
    json.dump({"bounds": [xmin, ymin, xmax, ymax], "pixel": PIXEL, "width": W, "height": H,
               "levels": maps}, open(os.path.join(data, "map.json"), "w"), indent=1)
    print(f"levels: {[round(l, 2) for l in level_z]}, map {W}x{H}px, "
          f"panos per level: {[sum(p['level'] == i for p in panos) for i in range(len(level_z))]}")


if __name__ == "__main__":
    main()
