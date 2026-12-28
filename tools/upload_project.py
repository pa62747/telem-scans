"""Upload a built project to the hosted viewer (Render disk) over SSH/SCP.

Usage:
    python upload_project.py <project-name> [<ssh-target>] [--with-pois]

<ssh-target> is the service's SSH address from the Render dashboard (Connect -> SSH),
e.g. srv-abc123@ssh.frankfurt.render.com. It is remembered in config/deploy.json.

Only what the viewer serves is sent (no cloud.las). Points of interest edited on the
server are kept: pois.json is not sent unless --with-pois is given.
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

    stage_root = tempfile.mkdtemp(prefix="upload_", dir=os.path.join(ROOT, "projects"))
    try:
        stage = os.path.join(stage_root, name)
        total = 0
        for dirpath, _dirs, files in os.walk(src):
            rel = os.path.relpath(dirpath, src)
            os.makedirs(os.path.join(stage, rel), exist_ok=True)
            for f in files:
                if f in SKIP or (f == "pois.json" and not with_pois) or f.endswith(".tmp"):
                    continue
                link_or_copy(os.path.join(dirpath, f), os.path.join(stage, rel, f))
                total += os.path.getsize(os.path.join(dirpath, f))
        print(f"uploading {name}: {total / 1e9:.2f} GB to {target}:{REMOTE_PROJECTS}/ ...", flush=True)
        # -s: SFTP protocol, as Render documents for disks
        subprocess.run(["scp", "-s", "-r", "-o", "StrictHostKeyChecking=accept-new",
                        stage, f"{target}:{REMOTE_PROJECTS}/"], check=True)
        print("done. The project appears in the hosted project list right away.")
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)


if __name__ == "__main__":
    main()
