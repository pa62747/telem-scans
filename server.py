"""Server for the NavVis-export viewer, with admin login and client share links.

    python server.py                 -> http://localhost:8080 (this computer only)
    set HOST=0.0.0.0 & python server.py   -> reachable from the network

Environment (all optional; render.yaml sets them for the hosted copy)
    DATA_DIR     folder holding projects/ and config/ (default: next to this file)
    HOST, PORT   where to listen (default 127.0.0.1:8080)
    HTTPS=1      served over https: session cookie gets the Secure flag
    TRUST_PROXY=1  behind one reverse proxy (Render): take client IP and scheme
                 from its X-Forwarded-For / X-Forwarded-Proto headers
    NO_BROWSER=1 do not open a browser on start

Roles
    admin   logs in at /login (accounts: python manage.py admin <username>);
            sees every project, edits points of interest, manages share links.
    client  opens a share link /s/<token> (optionally password protected, optionally
            expiring); sees only that project, read-only. Revoking a link locks the
            client out on their next request.
"""
import gzip
import json
import os
import secrets
import threading
import time
import uuid
import zipfile
from datetime import timedelta
from functools import wraps

from flask import (Flask, abort, jsonify, redirect, render_template_string, request,
                   send_from_directory, session)
from werkzeug.security import check_password_hash, generate_password_hash


def hash_password(pw):
    # explicit method: Werkzeug 3 defaults to scrypt, which some Python builds lack;
    # pbkdf2 hashes verify on every Werkzeug version (local tools and server alike)
    return generate_password_hash(pw, method="pbkdf2:sha256:600000")

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("DATA_DIR") or ROOT
PROJECTS = os.path.join(DATA_DIR, "projects")
VIEWER = os.path.join(ROOT, "viewer")
POTREE = os.path.join(ROOT, "vendor", "potree-src", "Potree_1.8.2")
CONFIG = os.path.join(DATA_DIR, "config")
USERS_FILE = os.path.join(CONFIG, "users.json")
SHARES_FILE = os.path.join(CONFIG, "shares.json")
SECRET_FILE = os.path.join(CONFIG, "secret.key")

os.makedirs(CONFIG, exist_ok=True)
os.makedirs(PROJECTS, exist_ok=True)
if not os.path.isfile(SECRET_FILE):
    with open(SECRET_FILE, "w") as fh:
        fh.write(secrets.token_hex(32))

app = Flask(__name__, static_folder=None)
app.secret_key = open(SECRET_FILE).read().strip()
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.environ.get("HTTPS") == "1",  # set when served over https
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
    # browsers revalidate static files (cheap 304s) so viewer updates show up at once;
    # Flask's default would keep serving an old app.js from cache for 12 hours
    SEND_FILE_MAX_AGE_DEFAULT=0,
)
_lock = threading.Lock()


# ------------------------------------------------------------------ storage helpers
def read_json(path, default):
    if not os.path.isfile(path):
        return default
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def write_json(path, value):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(value, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def project_exists(name):
    return (os.path.basename(name) == name and
            os.path.isfile(os.path.join(PROJECTS, name, "project.json")))


def project_dir(name):
    if not project_exists(name):
        abort(404)
    return os.path.join(PROJECTS, name)


# ------------------------------------------------------------------ access control
def is_admin():
    user = session.get("admin")
    return bool(user) and user in read_json(USERS_FILE, {})


def share_valid(s):
    return (not s.get("revoked") and (not s.get("expires") or s["expires"] > time.time())
            and project_exists(s["project"]))


def client_projects():
    """Projects unlocked in this browser session by share links that are still valid."""
    shares = {s["token"]: s for s in read_json(SHARES_FILE, [])}
    out = set()
    for token in session.get("shares", []):
        s = shares.get(token)
        if s and share_valid(s):
            out.add(s["project"])
    return out


def can_view(name):
    return is_admin() or name in client_projects()


def admin_required(fn):
    @wraps(fn)
    def wrapper(*a, **kw):
        if not is_admin():
            abort(403)
        return fn(*a, **kw)
    return wrapper


def view_required(fn):
    @wraps(fn)
    def wrapper(name, *a, **kw):
        project_dir(name)
        if not can_view(name):
            abort(403)
        return fn(name, *a, **kw)
    return wrapper


# simple brute-force brake: at most 10 failed password attempts per IP per 10 minutes
_fails = {}


def too_many_failures():
    ip = request.remote_addr
    now = time.time()
    _fails[ip] = [t for t in _fails.get(ip, []) if now - t < 600]
    return len(_fails[ip]) >= 10


def note_failure():
    _fails.setdefault(request.remote_addr, []).append(time.time())


# ------------------------------------------------------------------ pages
FORM_PAGE = """<!DOCTYPE html>
<html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>{{ title }}</title>
<style>
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  background:#183860;font-family:"Segoe UI",Arial,sans-serif}
 form{background:#fff;padding:28px;border-radius:12px;width:300px;box-shadow:0 8px 30px rgba(0,0,0,.35);
  border-top:4px solid #d4a452}
 .logo{display:block;width:220px;margin:0 auto 18px}
 h1{font-size:20px;margin:0 0 6px;color:#183860} p{color:#6b7580;font-size:14px;margin:0 0 16px}
 label{display:block;font-size:13px;margin-bottom:12px}
 input{display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:8px;font:inherit;
  border:1px solid #ccd;border-radius:6px}
 button{width:100%;padding:9px;background:#d4a452;border:none;border-radius:6px;font:inherit;
  font-weight:600;cursor:pointer}
 .err{color:#c92a2a;font-size:13px;margin-bottom:10px}
</style></head><body>
<form method="post">
 <img class="logo" src="/viewer/brand/logo.jpeg" alt="תלם מדידות הנדסיות">
 <h1>{{ title }}</h1>{% if subtitle %}<p>{{ subtitle }}</p>{% endif %}
 {% if error %}<div class="err">{{ error }}</div>{% endif %}
 {% if user_field %}<label>שם משתמש<input name="username" autocomplete="username" required autofocus></label>{% endif %}
 <label>סיסמה<input name="password" type="password" required
  autocomplete="{{ 'new-password' if repeat_field else 'current-password' }}"
  {% if not user_field %}autofocus{% endif %}></label>
 {% if repeat_field %}<label>סיסמה שוב<input name="password2" type="password" autocomplete="new-password" required></label>{% endif %}
 <button>{{ button or "כניסה" }}</button>
</form></body></html>"""

MESSAGE_PAGE = """<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<title>{{ title }}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;
justify-content:center;background:#183860;color:#eef1f4;font-family:"Segoe UI",Arial,sans-serif;
text-align:center}img{width:220px;background:#fff;border-radius:10px;padding:8px 12px}</style></head><body>
<div><img src="/viewer/brand/logo.jpeg" alt="תלם מדידות הנדסיות"><h1>{{ title }}</h1><p>{{ text }}</p></div></body></html>"""


@app.errorhandler(403)
def forbidden(_e):
    if request.path.startswith(("/api/", "/projects/")):
        return jsonify({"error": "forbidden"}), 403
    return redirect("/login?next=" + request.path)


SETUP_TOKEN_FILE = os.path.join(CONFIG, "setup_token.txt")


def setup_token():
    """One-time secret for creating the first admin. It exists only on this computer
    (config/setup_token.txt and the server console), so the setup page is unusable
    from outside even when the server sits behind a proxy."""
    if not os.path.isfile(SETUP_TOKEN_FILE):
        with open(SETUP_TOKEN_FILE, "w") as fh:
            fh.write(secrets.token_urlsafe(16))
    return open(SETUP_TOKEN_FILE).read().strip()


def public_base(port):
    # Render provides the service's https address; locally it is localhost
    return (os.environ.get("RENDER_EXTERNAL_URL") or f"http://localhost:{port}").rstrip("/")


def setup_url(port):
    return f"{public_base(port)}/setup?t={setup_token()}"


@app.route("/setup", methods=["GET", "POST"])
def setup():
    """First-run page: create the first admin, while none exists, with the setup token."""
    if read_json(USERS_FILE, {}):
        return redirect("/login")
    given = request.values.get("t", "")
    if not given or too_many_failures() or not secrets.compare_digest(given, setup_token()):
        if given:
            note_failure()
        return render_template_string(
            MESSAGE_PAGE, title="עדיין אין חשבון מנהל",
            text="הקישור ליצירת החשבון מופיע בחלון השרת (במחשב: start.bat, ב-Render: לשונית Logs)."), 403
    error = None
    if request.method == "POST":
        u = request.form.get("username", "").strip()
        pw = request.form.get("password", "")
        if not u or len(u) > 64:
            error = "שם משתמש לא תקין"
        elif len(pw) < 8:
            error = "הסיסמה צריכה להכיל לפחות 8 תווים"
        elif pw != request.form.get("password2", ""):
            error = "הסיסמאות אינן זהות"
        else:
            with _lock:
                if read_json(USERS_FILE, {}):  # someone finished setup meanwhile
                    return redirect("/login")
                write_json(USERS_FILE, {u: hash_password(pw)})
                if os.path.isfile(SETUP_TOKEN_FILE):
                    os.remove(SETUP_TOKEN_FILE)  # one-time
            session.clear()
            session.permanent = True
            session["admin"] = u
            return redirect("/")
    return render_template_string(FORM_PAGE, title="יצירת חשבון מנהל",
                                  subtitle="הגדרה ראשונה: בחר שם משתמש וסיסמה (לפחות 8 תווים)",
                                  error=error, user_field=True, repeat_field=True, button="יצירה וכניסה")


@app.route("/login", methods=["GET", "POST"])
def login():
    if not read_json(USERS_FILE, {}):
        return redirect("/setup")  # shows how to get the setup link
    error = None
    if request.method == "POST":
        if too_many_failures():
            error = "יותר מדי ניסיונות. נסה שוב בעוד כמה דקות."
        else:
            users = read_json(USERS_FILE, {})
            u = request.form.get("username", "").strip()
            if u in users and check_password_hash(users[u], request.form.get("password", "")):
                session.clear()
                session.permanent = True
                session["admin"] = u
                nxt = request.args.get("next", "/")
                return redirect(nxt if nxt.startswith("/") and not nxt.startswith("//") else "/")
            note_failure()
            error = "שם משתמש או סיסמה שגויים"
    return render_template_string(FORM_PAGE, title="כניסת מנהל", subtitle=None,
                                  error=error, user_field=True)


@app.route("/logout", methods=["POST"])
def logout():
    session.clear()
    return jsonify({"ok": True})


@app.route("/s/<token>", methods=["GET", "POST"])
def open_share(token):
    s = next((s for s in read_json(SHARES_FILE, []) if s["token"] == token), None)
    if not s or not share_valid(s):
        return render_template_string(MESSAGE_PAGE, title="הקישור אינו פעיל",
                                      text="פג תוקף הקישור או שהוא בוטל. פנה לשולח הקישור."), 404
    granted = session.get("shares", [])
    if token not in granted:
        if s.get("password"):
            error = None
            if request.method == "POST":
                if too_many_failures():
                    error = "יותר מדי ניסיונות. נסה שוב בעוד כמה דקות."
                elif check_password_hash(s["password"], request.form.get("password", "")):
                    error = False
                else:
                    note_failure()
                    error = "סיסמה שגויה"
            if error is not False:
                meta = read_json(os.path.join(PROJECTS, s["project"], "project.json"), {})
                return render_template_string(FORM_PAGE, title=meta.get("title", s["project"]),
                                              subtitle="הפרויקט מוגן בסיסמה", error=error,
                                              user_field=False)
        session.permanent = True
        session["shares"] = granted + [token]
    return redirect(f"/p/{s['project']}")


@app.route("/")
def index():
    if not is_admin() and not client_projects():
        return redirect("/login")
    return send_from_directory(VIEWER, "projects.html")


@app.route("/p/<name>", strict_slashes=False)
@view_required
def viewer_page(name):
    info = read_json(os.path.join(project_dir(name), "project.json"), {})
    return send_from_directory(VIEWER, "mesh.html" if info.get("type") == "mesh" else "index.html")


@app.route("/viewer/<path:path>")
def viewer_files(path):
    return send_from_directory(VIEWER, path)


@app.route("/potree/<path:path>")
def potree_files(path):
    return send_from_directory(POTREE, path)


@app.route("/projects/<name>/<path:path>")
@view_required
def project_files(name, path):
    if path.split("/")[0] not in ("data", "cloud", "cloud_top", "project.json"):
        abort(404)  # pois.json and other files go through the API only
    resp = send_from_directory(project_dir(name), path, conditional=True)
    resp.headers["Accept-Ranges"] = "bytes"
    resp.headers["Cache-Control"] = "private, max-age=3600"
    return resp


# ------------------------------------------------------------------ 3D mesh projects
# project.json has "type": "mesh"; the model is the original model.slpk, served straight from
# the file (an SLPK is an uncompressed zip) as an I3S SceneServer for the ArcGIS JS API.
MESH_TYPES = {".json": "application/json", ".bin": "application/octet-stream", ".jpg": "image/jpeg",
              ".png": "image/png", ".ktx2": "image/ktx2", ".dds": "image/vnd-ms.dds"}
_slpk = {}


def open_slpk(name):
    path = os.path.join(project_dir(name), "model.slpk")
    if not os.path.isfile(path):
        abort(404)
    st = os.stat(path)
    stamp = (st.st_mtime_ns, st.st_size)
    with _lock:
        if name not in _slpk or _slpk[name][0] != stamp:  # first use, or a new upload
            z = zipfile.ZipFile(path)
            _slpk[name] = (stamp, z, {i.filename.replace("\\", "/"): i for i in z.infolist()})
        return _slpk[name][1:]


def mesh_layer(name):
    z, files = open_slpk(name)
    layer = json.loads(gzip.decompress(z.read(files["3dSceneLayer.json.gz"])))
    if not layer.get("fullExtent") and layer.get("store", {}).get("extent"):
        ext = dict(zip(("xmin", "ymin", "xmax", "ymax"), layer["store"]["extent"]))
        layer["fullExtent"] = {**ext, "spatialReference": layer.get("spatialReference")}
    return layer


# MeshJpg is the same model, but its description offers only the sharper JPG textures. With "Mesh"
# the browser picks the KTX2 ones: more compressed, and lighter on the memory of phones.
@app.route("/projects/<name>/<any(Mesh, MeshJpg):service>/SceneServer", defaults={"rest": ""})
@app.route("/projects/<name>/<any(Mesh, MeshJpg):service>/SceneServer/<path:rest>")
@view_required
def mesh_service(name, service, rest):
    rest = rest.strip("/")
    if rest in ("", "layers/0"):
        layer = mesh_layer(name)
        if service == "MeshJpg":
            for d in layer.get("textureSetDefinitions", []):
                d["formats"] = [f for f in d["formats"] if f["format"] == "jpg"] or d["formats"]
        return jsonify(layer if rest else {
            "serviceName": service, "name": service, "currentVersion": 11.3, "serviceVersion": "1.9",
            "supportedBindings": ["REST"], "layers": [layer]})
    if not rest.startswith("layers/0/"):
        abort(404)
    z, files = open_slpk(name)
    rel = rest[len("layers/0/"):]
    names = [rel + e for e in (".json.gz", ".bin.gz", ".jpg", ".ktx2", ".png", ".bin.dds", "")]
    if rel.startswith("nodes/") and rel.count("/") == 1:
        names.insert(0, rel + "/3dNodeIndexDocument.json.gz")
    info = next((files[n] for n in names if n in files and not files[n].is_dir()), None)
    if info is None:
        abort(404)
    data = z.read(info)
    gz = info.filename.endswith(".gz")
    ext = os.path.splitext(info.filename[:-3] if gz else info.filename)[1].lower()
    if gz and "gzip" not in request.headers.get("Accept-Encoding", ""):
        data, gz = gzip.decompress(data), False
    resp = app.response_class(data, mimetype=MESH_TYPES.get(ext, "application/octet-stream"))
    if gz:
        resp.headers["Content-Encoding"] = "gzip"
    resp.headers["Vary"] = "Accept-Encoding"
    resp.headers["Cache-Control"] = "private, max-age=3600"
    return resp


# ------------------------------------------------------------------ API
@app.route("/api/me")
def me():
    if is_admin():
        return jsonify({"role": "admin", "user": session["admin"]})
    return jsonify({"role": "client" if client_projects() else None})


@app.route("/api/projects")
def list_projects():
    admin = is_admin()
    allowed = None if admin else client_projects()
    out = []
    for name in sorted(os.listdir(PROJECTS)):
        if not project_exists(name) or (allowed is not None and name not in allowed):
            continue
        info = read_json(os.path.join(PROJECTS, name, "project.json"), {})
        info["name"] = name
        if os.path.isfile(os.path.join(PROJECTS, name, "data", "cover.webp")):
            info["cover"] = "data/cover.webp"  # dollhouse picture from make_views.py
        out.append(info)
    return jsonify(out)


def _pois_path(name):
    return os.path.join(project_dir(name), "pois.json")


@app.route("/api/<name>/pois", methods=["GET"])
@view_required
def get_pois(name):
    return jsonify(read_json(_pois_path(name), []))


@app.route("/api/<name>/pois", methods=["POST"])
@admin_required
def add_poi(name):
    body = request.get_json(force=True)
    pos = body.get("position")
    if not (isinstance(pos, list) and len(pos) == 3 and all(isinstance(v, (int, float)) for v in pos)):
        abort(400)
    poi = {
        "id": uuid.uuid4().hex[:12],
        "title": str(body.get("title", "")).strip()[:200] or "נקודה",
        "description": str(body.get("description", "")).strip()[:4000],
        "position": pos,
        "created": time.strftime("%Y-%m-%d %H:%M"),
    }
    with _lock:
        pois = read_json(_pois_path(name), [])
        pois.append(poi)
        write_json(_pois_path(name), pois)
    return jsonify(poi)


@app.route("/api/<name>/pois/<pid>", methods=["DELETE"])
@admin_required
def delete_poi(name, pid):
    with _lock:
        pois = [p for p in read_json(_pois_path(name), []) if p["id"] != pid]
        write_json(_pois_path(name), pois)
    return jsonify({"ok": True})


# ------------------------------------------------------------------ saved views
# Viewpoints chosen by the admin for the Views strip and the tour, with a small JPEG picture
# taken from the screen. Without any, the viewer uses data/views_auto.json (make_views.py).
def _views_path(name):
    return os.path.join(project_dir(name), "views.json")


def _num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v or abs(v) > 1e7:
        abort(400)
    return float(v)


@app.route("/api/<name>/views", methods=["GET"])
@view_required
def get_views(name):
    return jsonify(read_json(_views_path(name), []))


@app.route("/api/<name>/views", methods=["POST"])
@admin_required
def add_view(name):
    body = request.get_json(force=True)
    if not isinstance(body, dict):
        abort(400)
    view = {"id": uuid.uuid4().hex[:12], "title": str(body.get("title", "")).strip()[:120] or "מבט",
            "kind": body.get("kind"), "created": time.strftime("%Y-%m-%d %H:%M")}
    if view["kind"] == "pano":
        if not isinstance(body.get("pano"), str) or not body["pano"]:
            abort(400)
        view.update(pano=body["pano"][:40], yaw=_num(body.get("yaw")), pitch=_num(body.get("pitch")),
                    fov=_num(body.get("fov")))
    elif view["kind"] == "cloud":
        cam, target = body.get("cam"), body.get("target")
        if not (isinstance(cam, list) and isinstance(target, list) and len(cam) == 3 and len(target) == 3):
            abort(400)
        view.update(cam=[_num(v) for v in cam], target=[_num(v) for v in target])
    else:
        abort(400)
    thumb = body.get("thumb")
    if thumb:
        if not (isinstance(thumb, str) and thumb.startswith("data:image/jpeg;base64,") and len(thumb) < 400_000):
            abort(400)
        view["thumb"] = thumb
    with _lock:
        views = read_json(_views_path(name), [])
        views.append(view)
        write_json(_views_path(name), views)
    return jsonify(view)


@app.route("/api/<name>/views/<vid>", methods=["DELETE"])
@admin_required
def delete_view(name, vid):
    with _lock:
        views = [v for v in read_json(_views_path(name), []) if v["id"] != vid]
        write_json(_views_path(name), views)
    return jsonify({"ok": True})


def _public_share(s):
    return {
        "token": s["token"], "label": s.get("label", ""), "created": s["created"],
        "expires": s.get("expires"), "has_password": bool(s.get("password")),
        "active": share_valid(s), "revoked": bool(s.get("revoked")),
        "url": request.host_url.rstrip("/") + "/s/" + s["token"],
    }


@app.route("/api/<name>/shares", methods=["GET"])
@admin_required
def list_shares(name):
    project_dir(name)
    return jsonify([_public_share(s) for s in read_json(SHARES_FILE, []) if s["project"] == name])


@app.route("/api/<name>/shares", methods=["POST"])
@admin_required
def create_share(name):
    project_dir(name)
    body = request.get_json(force=True)
    days = body.get("days")
    pw = str(body.get("password") or "")
    s = {
        "token": secrets.token_urlsafe(16),
        "project": name,
        "label": str(body.get("label", "")).strip()[:200],
        "password": hash_password(pw) if pw else None,
        "created": time.strftime("%Y-%m-%d %H:%M"),
        "expires": time.time() + float(days) * 86400 if days else None,
        "revoked": False,
    }
    with _lock:
        shares = read_json(SHARES_FILE, [])
        shares.append(s)
        write_json(SHARES_FILE, shares)
    return jsonify(_public_share(s))


@app.route("/api/<name>/shares/<token>", methods=["DELETE"])
@admin_required
def revoke_share(name, token):
    with _lock:
        shares = read_json(SHARES_FILE, [])
        for s in shares:
            if s["token"] == token and s["project"] == name:
                s["revoked"] = True
        write_json(SHARES_FILE, shares)
    return jsonify({"ok": True})


@app.route("/healthz")
def healthz():
    return "ok"


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", 8080))
    base = public_base(port)
    url = base + "/"
    if not read_json(USERS_FILE, {}):
        url = setup_url(port)
        print(f"No admin account yet. Create one here (this link works once): {url}", flush=True)
    print(f"Viewer: {base}  (listening on {host}:{port}, data in {DATA_DIR})", flush=True)
    if os.environ.get("NO_BROWSER") != "1":
        import webbrowser
        threading.Timer(1.5, webbrowser.open, args=[url]).start()
    proxy = {}
    if os.environ.get("TRUST_PROXY") == "1":
        # Render's proxy appends the real client address; trusting exactly one hop means a
        # client cannot spoof its IP (rate limiting) by sending its own X-Forwarded-For
        proxy = dict(trusted_proxy="*", trusted_proxy_count=1,
                     trusted_proxy_headers="x-forwarded-for x-forwarded-proto",
                     clear_untrusted_proxy_headers=True)
    try:
        from waitress import serve
        serve(app, host=host, port=port, threads=16, **proxy)
    except ImportError:
        app.run(host=host, port=port, threaded=True)
