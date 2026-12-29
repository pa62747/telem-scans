"""Upload a built project to the hosted viewer (Render disk) over SSH/SCP.

Usage:
    python upload_project.py <project-name> [<ssh-target>] [--with-pois] [--all]

<ssh-target> is the service's SSH address from the Render dashboard (Connect -> SSH),
e.g. srv-abc123@ssh.frankfurt.render.com. It is remembered in config/deploy.json.

Only what the viewer serves is sent (no cloud.las), and only files that are new or have
a different size on the server (--all sends everything). Points of interest and saved
views edited on the server are kept: pois.json and views.json are not sent unless
--with-pois is given.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEPLOY = os.path.join(ROOT, "config", "deploy.json")
REMOTE_PROJECTS = "/var/data/projects"
SKIP = {"cloud.las", "cloud_body.las", "cloud_top.las"}
EDITED_ON_SERVER = {"pois.json", "views.json"}
SSH_OPTS = ["-o", "StrictHostKeyChecking=accept-new"]


def remote_sizes(target, name):
    """{relative path: size} of the project's files already on the server ({} if none)."""
    r = subprocess.run(["ssh", *SSH_OPTS, "-o", "BatchMode=yes", target,
                        f"cd {REMOTE_PROJECTS}/{name} 2>/dev/null && find . -type f -printf '%P\\t%s\\n'"],
                       capture_output=True, text=True)
    out = {}
    for line in r.stdout.splitlines():
        path, _, size = line.rpartition("\t")
        if path and size.isdigit():
            out[path] = int(size)
    return out


def link_or_copy(src, dst):
    try:
        os.link(src, dst)  # hard link: instant, no extra disk space
    except OSError:
        shutil.copy2(src, dst)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    with_pois = "--with-pois" in sys.argv
    if not args:
        sys.exit(__doc__)
    name = args[0]
    src = os.path.join(ROOT, "projects", name)
    if not os.path.isfile(os.path.join(src, "project.json")):
        sys.exit(f"no such project: {src}")

    cfg = json.load(open(DEPLOY)) if os.path.isfile(DEPLOY) else {}
    target = args[1] if len(args) > 1 else cfg.get("ssh_target")
    if not target:
        sys.exit("give the SSH address once, e.g. srv-abc123@ssh.frankfurt.render.com")
    os.makedirs(os.path.dirname(DEPLOY), exist_ok=True)
    json.dump({**cfg, "ssh_target": target}, open(DEPLOY, "w"), indent=1)

    have = {} if "--all" in sys.argv else remote_sizes(target, name)
    # a textured model replaces the vertex-coloured one it was made from (kept locally for re-runs)
    skip = set(SKIP)
    mesh_json = os.path.join(src, "data", "mesh.json")
    if os.path.isfile(mesh_json):
        skip |= set((json.load(open(mesh_json)).get("source") or {}).values())
    stage_root = tempfile.mkdtemp(prefix="upload_", dir=os.path.join(ROOT, "projects"))
    try:
        stage = os.path.join(stage_root, name)
        os.makedirs(stage)
        total = count = same = 0
        for dirpath, _dirs, files in os.walk(src):
            rel = os.path.relpath(dirpath, src)
            for f in files:
                if f in skip or (f in EDITED_ON_SERVER and not with_pois) or f.endswith(".tmp"):
                    continue
                size = os.path.getsize(os.path.join(dirpath, f))
                if have.get(os.path.normpath(os.path.join(rel, f)).replace("\\", "/")) == size:
                    same += 1
                    continue
                os.makedirs(os.path.join(stage, rel), exist_ok=True)
                link_or_copy(os.path.join(dirpath, f), os.path.join(stage, rel, f))
                total += size
                count += 1
        if same:
            print(f"{same} files are already on the server")
        if not count:
            print("nothing new to upload.")
            return
        print(f"uploading {count} files of {name}: {total / 1e9:.3f} GB to {target}:{REMOTE_PROJECTS}/ ...", flush=True)
        # -s: SFTP protocol, as Render documents for disks
        subprocess.run(["scp", "-s", "-r", "-o", "StrictHostKeyChecking=accept-new",
                        stage, f"{target}:{REMOTE_PROJECTS}/"], check=True)
        print("done. The project appears in the hosted project list right away.")
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)


if __name__ == "__main__":
    main()
