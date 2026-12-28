"""Extract a NavVis E57 export into viewer inputs.

Usage:
    python extract_e57.py <input.e57> <project_dir>

Writes into <project_dir>:
    cloud.las                 point cloud (XYZ, intensity, RGB)
    panos/<id>.jpg            full-resolution equirectangular panoramas
    panos/<id>_s.jpg          2048 px previews for fast first display
    panos/<id>_m.jpg          4096 px version for the normal view
    panos.json                id, name, time, position, quaternion (w,x,y,z) per panorama
"""
import json
import os
import struct
import sys
import xml.etree.ElementTree as ET

import numpy as np

NS = {"e": "http://www.astm.org/COMMIT/E57/2010-e57-v1.0"}


class E57File:
    def __init__(self, path):
        self.f = open(path, "rb")
        h = self.f.read(48)
        sig, _maj, _min, _plen, self.xml_off, self.xml_len, self.page = struct.unpack("<8sIIQQQQ", h)
        if sig != b"ASTM-E57":
            raise ValueError("not an E57 file")
        self.pd = self.page - 4  # payload per page (last 4 bytes are CRC)

    def phys_to_logical(self, phys):
        return (phys // self.page) * self.pd + phys % self.page

    def read_logical(self, logical, n):
        out = bytearray()
        while len(out) < n:
            pg, inpg = divmod(logical, self.pd)
            self.f.seek(pg * self.page + inpg)
            take = min(self.pd - inpg, n - len(out))
            out += self.f.read(take)
            logical += take
        return bytes(out)

    def xml(self):
        return self.read_logical(self.phys_to_logical(self.xml_off), self.xml_len)

    def blob(self, phys_offset, length):
        # binary section header is 16 bytes (sectionId, reserved, logical length)
        return self.read_logical(self.phys_to_logical(phys_offset) + 16, length)


def fnum(el, path, default=0.0):
    node = el.find(path, NS)
    if node is None or node.text is None or not node.text.strip():
        return default
    return float(node.text)


def pose_of(el):
    p = el.find("e:pose", NS)
    if p is None:
        return [1.0, 0, 0, 0], [0.0, 0, 0]
    q = [fnum(p, f"e:rotation/e:{k}", 1.0 if k == "w" else 0.0) for k in "wxyz"]
    t = [fnum(p, f"e:translation/e:{k}") for k in "xyz"]
    return q, t


def write_pano_levels(full_path, pano_dir, pid):
    """Smaller copies of a panorama for the viewer:
    _s (2048 px) shows first, _m (4096 px) is the normal view (with mipmaps),
    the full image is loaded only when zooming in."""
    from PIL import Image

    with Image.open(full_path) as im:
        for suffix, width, q in (("_s", 2048, 85), ("_m", 4096, 90)):
            im.resize((width, width // 2), Image.LANCZOS).save(
                os.path.join(pano_dir, f"{pid}{suffix}.jpg"), quality=q)


def extract_panos(e57, root, out_dir):
    pano_dir = os.path.join(out_dir, "panos")
    os.makedirs(pano_dir, exist_ok=True)
    panos = []
    imgs = root.find("e:images2D", NS)
    if imgs is None:
        return panos
    for child in imgs.findall("e:vectorChild", NS):
        sph = child.find("e:sphericalRepresentation", NS)
        if sph is None:
            continue  # only spherical panoramas are used
        blob = sph.find("e:jpegImage", NS)
        if blob is None:
            continue
        name = child.find("e:name", NS).text
        pid = name.split("_")[0]
        data = e57.blob(int(blob.get("fileOffset")), int(blob.get("length")))
        if data[:2] != b"\xff\xd8":
            raise ValueError(f"{name}: blob is not a JPEG")
        full = os.path.join(pano_dir, f"{pid}.jpg")
        with open(full, "wb") as fh:
            fh.write(data)
        write_pano_levels(full, pano_dir, pid)
        q, t = pose_of(child)
        panos.append({
            "id": pid,
            "name": name,
            "time": fnum(child, "e:acquisitionDateTime/e:dateTimeValue"),
            "position": t,
            "quaternion": q,  # w, x, y, z â€” sensor frame -> world
            "width": int(fnum(sph, "e:imageWidth")),
            "height": int(fnum(sph, "e:imageHeight")),
        })
        print(f"  pano {pid}", flush=True)
    panos.sort(key=lambda p: p["id"])
    return panos


def extract_points(e57_path, out_dir):
    import laspy
    import pye57

    e = pye57.E57(e57_path)
    las_path = os.path.join(out_dir, "cloud.las")
    header = laspy.LasHeader(point_format=2, version="1.2")
    header.scales = np.array([0.001, 0.001, 0.001])
    writer_header_set = False
    total = 0
    with laspy.open(las_path, mode="w", header=header) as writer:
        for i in range(e.scan_count):
            d = e.read_scan_raw(i, ignore_unsupported_fields=True)
            x = np.asarray(d["cartesianX"], dtype=np.float64)
            y = np.asarray(d["cartesianY"], dtype=np.float64)
            z = np.asarray(d["cartesianZ"], dtype=np.float64)
            # apply the scan pose (identity for NavVis exports, but be safe)
            sh = e.get_header(i)
            R = np.asarray(sh.rotation_matrix)
            T = np.asarray(sh.translation)
            pts = np.vstack([x, y, z]).T @ R.T + T
            if not writer_header_set:
                writer.header.offsets = np.floor(pts.min(axis=0))
                writer_header_set = True
            rec = laspy.ScaleAwarePointRecord.zeros(len(pts), header=writer.header)
            rec.x, rec.y, rec.z = pts[:, 0], pts[:, 1], pts[:, 2]
            if "intensity" in d:
                rec.intensity = np.clip(np.asarray(d["intensity"]) * 65535, 0, 65535).astype(np.uint16)
            if "colorRed" in d:
                rec.red = np.asarray(d["colorRed"]).astype(np.uint16) * 257
                rec.green = np.asarray(d["colorGreen"]).astype(np.uint16) * 257
                rec.blue = np.asarray(d["colorBlue"]).astype(np.uint16) * 257
            writer.write_points(rec)
            total += len(pts)
            print(f"  scan {i}: {len(pts):,} points", flush=True)
    return total


def main():
    src, out_dir = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    e57 = E57File(src)
    root = ET.fromstring(e57.xml())

    print("Extracting panoramas...")
    panos = extract_panos(e57, root, out_dir)
    with open(os.path.join(out_dir, "panos.json"), "w") as fh:
        json.dump(panos, fh, indent=1)
    print(f"  {len(panos)} panoramas")

    print("Extracting points...")
    n = extract_points(src, out_dir)
    print(f"  {n:,} points -> cloud.las")


if __name__ == "__main__":
    main()
