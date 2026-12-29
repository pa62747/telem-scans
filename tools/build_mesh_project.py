"""Add a Drone2Map 3D mesh as a project of the viewer.

    python build_mesh_project.py <model.slpk> <project-name> --title "..." [--mask mask.json] [--image view.png]

The SLPK is copied as is. mask.json is an Esri JSON polygon: only the inside is shown.
Then upload it like any other project: upload_project.bat <project-name>
"""
import argparse
import gzip
import json
import os
import re
import shutil
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CRS = {32636: "UTM 36N", 2039: "רשת ישראל (ITM)", 6991: "רשת ישראל (IG05/12)"}

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("slpk")
ap.add_argument("name")
ap.add_argument("--title", required=True)
ap.add_argument("--mask")
ap.add_argument("--image")
a = ap.parse_args()

if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", a.name):
    sys.exit("project name: lowercase English letters, digits and hyphens")
dst = os.path.join(ROOT, "projects", a.name)
if os.path.exists(dst):
    sys.exit(f"already exists, nothing was changed: {dst}")
with zipfile.ZipFile(a.slpk) as z:
    layer = json.loads(gzip.decompress(z.read("3dSceneLayer.json.gz")))
if layer.get("layerType") != "IntegratedMesh":
    sys.exit(f"expected an IntegratedMesh SLPK, got {layer.get('layerType')}")
sr = layer.get("spatialReference", {})
wkid = sr.get("latestWkid") or sr.get("wkid")
ellipsoidal = layer.get("heightModelInfo", {}).get("heightModel") == "ellipsoidal"
if wkid != 32636:
    print(f"WARNING: coordinate system {wkid}; only 32636 (UTM 36N) was tested, check the satellite alignment")
if ellipsoidal:
    print("WARNING: ellipsoidal heights, the model will sit about 20 m off the terrain")

os.makedirs(os.path.join(dst, "data"))
shutil.copyfile(a.slpk, os.path.join(dst, "model.slpk"))
if a.mask:
    shutil.copyfile(a.mask, os.path.join(dst, "data", "mask.json"))
if a.image:
    shutil.copyfile(a.image, os.path.join(dst, "data", "map_0.png"))
with open(os.path.join(dst, "project.json"), "w", encoding="utf-8") as fh:
    json.dump({"title": a.title, "type": "mesh", "crsLabel": CRS.get(wkid, f"EPSG:{wkid}"),
               "heightLabel": "אליפסואידי" if ellipsoidal else "מעל פני הים",
               "satelliteMaxZoom": 18, "hasMask": bool(a.mask), "hasGround": False}, fh, ensure_ascii=False, indent=1)
print("ready:", dst)
