"""Pictures for the viewer: a dollhouse cover of the scan and a set of default views.

Usage:
    python make_views.py <project_dir>

Reads data/cloud.las, data/panos.json, data/map.json and data/panos/<id>_s.jpg.
Writes into <project_dir>/data:
    cover.webp        oblique overview of the cloud without ceilings, transparent background
                      (opening picture, project card, "whole building" view)
    views_auto.json   default viewpoints for the Views strip and the tour
    thumbs/<id>.jpg   picture of each default view, cut from its panorama
"""
import json
import math
import os
import sys

import laspy
import numpy as np
from PIL import Image

CEILING_CUT = 2.2      # same as prepare_viewer.py: higher points are ceiling
COVER_W, COVER_H = 1600, 900
N_VIEWS = 8
THUMB_W, THUMB_H = 480, 270
THUMB_FOV = 75         # degrees, horizontal


def quat_matrix(w, x, y, z):
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])


def view_dir(yaw, pitch):
    """Viewing direction for the viewer's yaw/pitch (Potree convention)."""
    return np.array([-math.sin(yaw) * math.cos(pitch), math.cos(yaw) * math.cos(pitch), math.sin(pitch)])


# ---------------------------------------------------------------- cover
def make_cover(data, levels):
    las = laspy.read(os.path.join(data, "cloud.las"))
    x, y, z = np.asarray(las.x), np.asarray(las.y), np.asarray(las.z)
    lz = np.array([l["z"] for l in levels])
    lvl = np.clip(np.searchsorted(lz - 0.5, z, side="right") - 1, 0, len(lz) - 1)
    keep = (z - lz[lvl]) <= CEILING_CUT
    rgb = np.stack([las.red, las.green, las.blue], 1)[keep]
    if rgb.max() > 255:
        rgb = rgb >> 8
    rgb = rgb.astype(np.uint8)
    p = np.stack([x[keep], y[keep], z[keep]], 1)
    p -= p.mean(0)

    # look across the long side of the building, turned 30°, from 40° above
    xy = p[:, :2][:: max(1, len(p) // 200000)]
    evals, evecs = np.linalg.eigh(np.cov(xy.T))
    long_axis = evecs[:, np.argmax(evals)]
    yaw_long = math.atan2(-long_axis[0], long_axis[1])
    yaw = yaw_long + math.pi / 2 + math.radians(30)
    pitch = -math.radians(40)
    f = view_dir(yaw, pitch)
    right = np.array([math.cos(yaw), math.sin(yaw), 0.0])
    up = np.cross(right, f)

    sx, sy, depth = p @ right, p @ up, p @ f
    margin = 0.06
    scale = min(COVER_W * (1 - 2 * margin) / np.ptp(sx), COVER_H * (1 - 2 * margin) / np.ptp(sy))
    col = ((sx - sx.min()) * scale + (COVER_W - np.ptp(sx) * scale) / 2).astype(np.int32)
    row = ((sy.max() - sy) * scale + (COVER_H - np.ptp(sy) * scale) / 2).astype(np.int32)
    ok = (col >= 0) & (col < COVER_W) & (row >= 0) & (row < COVER_H)
    pix = row[ok] * COVER_W + col[ok]
    # nearest point per pixel: sort by pixel, then depth
    order = np.lexsort((depth[ok], pix))
    pix_s = pix[order]
    first = np.r_[True, pix_s[1:] != pix_s[:-1]]
    img = np.zeros((COVER_H * COVER_W, 4), np.uint8)
    img[pix_s[first], :3] = rgb[ok][order][first]
    img[pix_s[first], 3] = 255
    img = img.reshape(COVER_H, COVER_W, 4)

    # close single-pixel gaps: an empty pixel with 4+ filled neighbours takes their mean colour
    a = img[..., 3] > 0
    acc = np.zeros((COVER_H, COVER_W, 3), np.float32)
    cnt = np.zeros((COVER_H, COVER_W), np.float32)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if dx == 0 and dy == 0:
                continue
            sa = np.roll(np.roll(a, dy, 0), dx, 1)
            acc += np.roll(np.roll(img[..., :3].astype(np.float32), dy, 0), dx, 1) * sa[..., None]
            cnt += sa
    fill = (~a) & (cnt >= 4)
    img[fill, :3] = (acc[fill] / cnt[fill][:, None]).astype(np.uint8)
    img[fill, 3] = 255

    Image.fromarray(img, "RGBA").save(os.path.join(data, "cover.webp"), quality=85, method=6)
    print(f"cover.webp: {int(first.sum()):,} pixels from {len(p):,} points")
    return yaw, pitch


# ---------------------------------------------------------------- default views
def pick_views(panos):
    """Up to N_VIEWS panoramas spread over the building, in walking order."""
    pos = np.array([p["position"][:2] for p in panos])
    start = max(range(len(panos)), key=lambda i: len(panos[i].get("links", [])))
    picked = [start]
    d = np.linalg.norm(pos - pos[start], axis=1)
    while len(picked) < min(N_VIEWS, len(panos)):
        i = int(np.argmax(d))
        picked.append(i)
        d = np.minimum(d, np.linalg.norm(pos - pos[i], axis=1))
    # walking order: greedy nearest neighbour from the westmost pick
    rest = sorted(picked, key=lambda i: pos[i][0])
    path = [rest.pop(0)]
    while rest:
        j = min(rest, key=lambda i: np.linalg.norm(pos[i] - pos[path[-1]]))
        rest.remove(j)
        path.append(j)
    return [panos[i] for i in path]


def look_yaw(p, by_id, centre):
    """Face the open space: toward the panoramas visible from here, else the building centre."""
    others = [by_id[l]["position"] for l in p.get("links", []) if l in by_id]
    target = np.mean(others, axis=0)[:2] if others else centre
    d = target - np.array(p["position"][:2])
    if np.hypot(*d) < 0.3:
        return 0.0
    return math.atan2(-d[0], d[1])


def render_thumb(src, quat, yaw, pitch, out):
    img = np.asarray(Image.open(src).convert("RGB"), np.float32)
    H, W = img.shape[:2]
    f = view_dir(yaw, pitch)
    right = np.array([math.cos(yaw), math.sin(yaw), 0.0])
    up = np.cross(right, f)
    th = math.tan(math.radians(THUMB_FOV) / 2)
    tv = th * THUMB_H / THUMB_W
    xs = (np.arange(THUMB_W) + 0.5) / THUMB_W * 2 - 1
    ys = 1 - (np.arange(THUMB_H) + 0.5) / THUMB_H * 2
    X, Y = np.meshgrid(xs * th, ys * tv)
    rays = f[None, None] + X[..., None] * right + Y[..., None] * up
    cam = rays @ quat_matrix(*quat)  # R^T · ray, row-vector form
    az = np.arctan2(cam[..., 1], cam[..., 0])
    el = np.arctan2(cam[..., 2], np.hypot(cam[..., 0], cam[..., 1]))
    u = ((math.pi - az) / (2 * math.pi)) % 1.0 * W - 0.5
    v = np.clip((math.pi / 2 - el) / math.pi * H - 0.5, 0, H - 1.001)
    x0 = np.floor(u).astype(int)
    y0 = np.floor(v).astype(int)
    fx, fy = (u - x0)[..., None], (v - y0)[..., None]
    x0 %= W
    x1 = (x0 + 1) % W
    y1 = np.minimum(y0 + 1, H - 1)
    pix = (img[y0, x0] * (1 - fx) * (1 - fy) + img[y0, x1] * fx * (1 - fy)
           + img[y1, x0] * (1 - fx) * fy + img[y1, x1] * fx * fy)
    Image.fromarray(np.clip(pix, 0, 255).astype(np.uint8)).save(out, quality=82)


def make_views(data, panos, home):
    by_id = {p["id"]: p for p in panos}
    centre = np.mean([p["position"][:2] for p in panos], axis=0)
    os.makedirs(os.path.join(data, "thumbs"), exist_ok=True)
    # the viewer opens on "home" from the same direction as the cover picture
    views = [{"id": "home", "title": "כל המבנה", "kind": "home", "thumb": "cover.webp",
              "yaw": round(home[0], 4), "pitch": round(home[1], 4)}]
    for n, p in enumerate(pick_views(panos), 1):
        yaw, pitch = look_yaw(p, by_id, centre), -0.08
        src = os.path.join(data, "panos", f"{p['id']}_s.jpg")
        if not os.path.isfile(src):
            src = os.path.join(data, "panos", f"{p['id']}.jpg")
        thumb = f"thumbs/{p['id']}.jpg"
        render_thumb(src, p["quaternion"], yaw, pitch, os.path.join(data, thumb))
        views.append({"id": f"auto-{p['id']}", "title": f"מבט {n}", "kind": "pano", "pano": p["id"],
                      "yaw": round(yaw, 4), "pitch": pitch, "fov": THUMB_FOV, "thumb": thumb})
    json.dump(views, open(os.path.join(data, "views_auto.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"views_auto.json: {len(views)} views")


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    data = os.path.join(sys.argv[1], "data")
    panos = json.load(open(os.path.join(data, "panos.json")))
    levels = json.load(open(os.path.join(data, "map.json")))["levels"]
    home = make_cover(data, levels)
    make_views(data, panos, home)


if __name__ == "__main__":
    main()
