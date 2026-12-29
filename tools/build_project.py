"""Build a viewer project from a NavVis E57 export (or a .zip holding one).

Usage:
    python build_project.py <export.e57 | export.zip> <project-name> [--title "Display title"]

Creates projects/<project-name>/ with:
    data/        panoramas, poses, map images, cloud.las
    cloud/       Potree octree of the cloud below ceiling height
    cloud_top/   Potree octree of the ceiling part (hidden in dollhouse view)
    project.json
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CONVERTER = os.path.join(ROOT, "vendor", "PotreeConverter", "PotreeConverter_2.1.5_x64_windows", "PotreeConverter.exe")


def run(args):
    print(">", " ".join(os.path.basename(a) if i == 0 else a for i, a in enumerate(args)), flush=True)
    subprocess.run(args, check=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("name")
    ap.add_argument("--title")
    a = ap.parse_args()

    proj = os.path.join(ROOT, "projects", a.name)
    data = os.path.join(proj, "data")
    os.makedirs(data, exist_ok=True)

    tmp = None
    src = a.source
    if src.lower().endswith(".zip"):
        tmp = tempfile.mkdtemp(prefix="navvis_")
        with zipfile.ZipFile(src) as z:
            e57s = [n for n in z.namelist() if n.lower().endswith(".e57")]
            if not e57s:
                sys.exit("no .e57 inside the zip")
            print(f"unzipping {e57s[0]} ...", flush=True)
            with z.open(e57s[0]) as fi, open(os.path.join(tmp, "scan.e57"), "wb") as fo:
                shutil.copyfileobj(fi, fo, 16 << 20)
        src = os.path.join(tmp, "scan.e57")

    try:
        py = sys.executable
        run([py, os.path.join(HERE, "extract_e57.py"), src, data])
        run([py, os.path.join(HERE, "prepare_viewer.py"), proj])
        run([py, os.path.join(HERE, "make_views.py"), proj])  # cover picture + default views
        for las, out in (("cloud_body.las", "cloud"), ("cloud_top.las", "cloud_top")):
            shutil.rmtree(os.path.join(proj, out), ignore_errors=True)
            run([CONVERTER, os.path.join(data, las), "-o", os.path.join(proj, out)])
            os.remove(os.path.join(data, las))
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)

    panos = json.load(open(os.path.join(data, "panos.json")))
    meta_path = os.path.join(proj, "project.json")
    meta = json.load(open(meta_path, encoding="utf-8")) if os.path.isfile(meta_path) else {}
    meta.update({
        "title": a.title or meta.get("title") or a.name,
        "panoramas": len(panos),
        "scanned": panos[0]["name"].split("_")[2] if panos and panos[0]["name"].count("_") >= 3 else meta.get("scanned", ""),
    })
    with open(meta_path, "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=1)
    print(f"done: {proj}")


if __name__ == "__main__":
    main()
