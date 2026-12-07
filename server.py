import hashlib
import json
import os
import time
from collections import defaultdict, deque
from flask import Flask, jsonify, render_template, request, send_from_directory, abort

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_dotenv():
    env_path = os.path.join(BASE_DIR, ".env")
    if not os.path.isfile(env_path):
        return
    with open(env_path, "r", encoding="utf-8") as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            os.environ.setdefault(key.strip(), val.strip().strip('"').strip("'"))


_load_dotenv()

app = Flask(__name__)
app.config["TEMPLATES_AUTO_RELOAD"] = True
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0

ALLOWED_MODES = ("tulip", "rose", "moon")
ALLOWED_ASPECTS = ("landscape", "portrait")

MODE_CONFIG = {
    "tulip": {
        "duration": 30.0,
        "loopStart": 3.0,
        "loopEnd": 19.0,
        "audio": os.path.join("audio", "All I dream of....mpeg"),
        "intro": {
            "landscape": ("tulip_landscape.mp4",),
            "portrait": ("tulip_portrait.mp4",),
        },
        "tail": {
            "landscape": ("tulip_tail_landscape.mp4",),
            "portrait": ("tulip_tail_portrait.mp4",),
        },
    },
    "rose": {
        "duration": 18.0,
        "loopStart": 3.0,
        "loopEnd": 19.0,
        "audio": os.path.join("audio", "Perfect.mpeg"),
        "intro": {
            "landscape": ("rose_landscape.mp4", "rose_landscape_preview.mp4"),
            "portrait": ("rose_portrait.mp4",),
        },
        "tail": {
            "landscape": ("rose_tail_landscape.mp4",),
            "portrait": ("rose_tail_portrait.mp4",),
        },
    },
    "moon": {
        "kind": "realtime",
        "duration": 0.0,
        "audio": os.path.join("audio", "idila_piano.mp3.mpeg"),
    },
}

_HASH_CACHE = {}
_API_RATE_BUCKETS = defaultdict(deque)
_RATE_WINDOW_SEC = 10.0
_RATE_MAX_REQ = 120


def _media_root():
    custom = os.environ.get("MEDIA_ROOT", "").strip()
    return custom if custom else BASE_DIR


def is_endless_bloom():
    return os.environ.get("ENDLESS_BLOOM", "false").strip().lower() in ("1", "true", "yes", "on")


def is_rose_enabled():
    return os.environ.get("ENABLE_ROSE", "true").strip().lower() in ("1", "true", "yes", "on")


def get_default_mode():
    d = os.environ.get("DEFAULT_MODE", "tulip").strip().lower()
    return d if d in ALLOWED_MODES else "tulip"


def get_media_base_url():
    return os.environ.get("MEDIA_BASE_URL", "").strip().rstrip("/")


@app.context_processor
def inject_vite():
    def vite_asset(entry="src/main.js"):
        manifest_path = os.path.join(BASE_DIR, "static", "dist", ".vite", "manifest.json")
        if os.path.isfile(manifest_path):
            with open(manifest_path, "r", encoding="utf-8") as f:
                m = json.load(f)
            if entry in m and "file" in m[entry]:
                return f"/static/dist/{m[entry]['file']}"
        return f"/static/dist/{entry}"
    return {"vite_asset": vite_asset}


def _resolve_asset(mode, kind, aspect):
    if mode not in ALLOWED_MODES or aspect not in ALLOWED_ASPECTS:
        return None
    if mode == "rose" and not is_rose_enabled():
        return None
    root = _media_root()
    # Check assets/media/<mode>/<kind>_<aspect>.mp4 first, then flat BASE_DIR candidates
    media_sub = os.path.join("assets", "media", mode, f"{kind}_{aspect}.mp4")
    if os.path.isfile(os.path.join(root, media_sub)):
        return (root, media_sub)
    for candidate in MODE_CONFIG[mode][kind][aspect]:
        full_path = os.path.join(root, candidate)
        if os.path.isfile(full_path):
            return (root, candidate)
    return None


def _file_hash(root, rel_path):
    full_path = os.path.join(root, rel_path)
    st = os.stat(full_path)
    cache_key = (full_path, st.st_mtime_ns, st.st_size)
    if cache_key in _HASH_CACHE:
        return _HASH_CACHE[cache_key]
    h = hashlib.sha256()
    with open(full_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    digest = h.hexdigest()[:12]
    _HASH_CACHE[cache_key] = digest
    return digest


def _mode_available(mode):
    if mode == "rose" and not is_rose_enabled():
        return False
    if mode == "moon":
        return os.path.isfile(os.path.join(BASE_DIR, "build", "moon_index.json"))
    if os.environ.get("USE_STATIC_MEDIA", "0") == "1":
        static_idx = _load_static_media_index()
        if static_idx and mode in static_idx and static_idx[mode].get("intro"):
            return True
    return all(_resolve_asset(mode, "intro", a) is not None for a in ALLOWED_ASPECTS)


@app.before_request
def rate_limit_api():
    if not request.path.startswith("/api/"):
        return None
    ip = request.remote_addr or "local"
    now = time.monotonic()
    q = _API_RATE_BUCKETS[ip]
    while q and now - q[0] > _RATE_WINDOW_SEC:
        q.popleft()
    if len(q) >= _RATE_MAX_REQ:
        return jsonify({"error": "rate_limited"}), 429
    q.append(now)
    return None


@app.after_request
def add_security_and_cache_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    origin = request.headers.get("Origin")
    allowed_raw = os.environ.get("ALLOWED_ORIGINS", "").strip()
    if origin:
        allowed = [o.strip() for o in allowed_raw.split(",") if o.strip()]
        if origin in allowed or origin == request.host_url.rstrip("/"):
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"

    if request.path.startswith("/video") or request.path.startswith("/media/"):
        response.headers["Accept-Ranges"] = "bytes"
        if request.args.get("v") or request.path.startswith("/media/moon/"):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            response.headers["Cache-Control"] = "public, max-age=86400"
    elif not request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


@app.route("/")
def index():
    app_config = {
        "endlessBloom": is_endless_bloom(),
        "enableRose": is_rose_enabled(),
        "defaultMode": get_default_mode(),
        "mediaBaseUrl": get_media_base_url(),
    }
    return render_template(
        "index.html",
        endless_bloom=app_config["endlessBloom"],
        enable_rose=app_config["enableRose"],
        default_mode=app_config["defaultMode"],
        media_base_url=app_config["mediaBaseUrl"],
        app_config=app_config,
    )


def _load_static_media_index():
    idx_path = os.path.join(BASE_DIR, "build", "media_index.json")
    if os.path.isfile(idx_path):
        with open(idx_path, "r", encoding="utf-8") as f:
            return json.load(f)
    return None


@app.route("/data/modes.json")
@app.route("/api/modes")
def get_modes():
    modes = []
    static_idx = _load_static_media_index() if os.environ.get("USE_STATIC_MEDIA", "0") == "1" else None
    for mode in ALLOWED_MODES:
        avail = _mode_available(mode)
        kind = MODE_CONFIG[mode].get("kind", "framepack")
        if avail and kind == "framepack" and static_idx and mode in static_idx:
            has_tail = bool(static_idx[mode].get("tail"))
        else:
            has_tail = avail and kind == "framepack" and all(_resolve_asset(mode, "tail", a) is not None for a in ALLOWED_ASPECTS)
        modes.append({
            "id": mode,
            "kind": kind,
            "available": avail,
            "hasTail": has_tail,
            "duration": MODE_CONFIG[mode]["duration"],
        })
    return jsonify({
        "defaultMode": get_default_mode(),
        "endlessBloom": is_endless_bloom(),
        "enableRose": is_rose_enabled(),
        "modes": modes,
    })


@app.route("/data/manifest/<mode>.json")
@app.route("/api/manifest/<mode>")
def get_manifest(mode):
    if mode not in ALLOWED_MODES:
        abort(404)
    if mode == "rose" and not is_rose_enabled():
        abort(404)
    cfg = MODE_CONFIG[mode]
    base_url = get_media_base_url()

    if mode == "moon":
        idx_path = os.path.join(BASE_DIR, "build", "moon_index.json")
        if not os.path.isfile(idx_path):
            abort(404)
        with open(idx_path, "r", encoding="utf-8") as f:
            moon_idx = json.load(f)
        audio_url = None
        moon_media_dir = os.path.join(BASE_DIR, "site", "media", "moon")
        if os.environ.get("USE_STATIC_MEDIA", "0") == "1" and os.path.isdir(moon_media_dir):
            mp3s = sorted(fn for fn in os.listdir(moon_media_dir) if fn.startswith("audio.") and fn.endswith(".mp3"))
            if mp3s:
                audio_url = f"{base_url}/media/moon/{mp3s[-1]}"
        if not audio_url and cfg.get("audio") and os.path.isfile(os.path.join(BASE_DIR, cfg["audio"])):
            audio_url = f"{base_url}/audio/moon"
        return jsonify({
            **moon_idx,
            "id": "moon",
            "kind": "realtime",
            "audio": audio_url,
            "intro": {"duration": 0.0},
            "indexUrl": f"{base_url}/media/moon/moon_index.json",
        })

    static_idx = _load_static_media_index()
    if static_idx and mode in static_idx and os.environ.get("USE_STATIC_MEDIA", "0") == "1":
        entry = static_idx[mode]
        tail_obj = None
        if entry.get("tail"):
            tail_obj = {
                "landscape": f"{base_url}{entry['tail']['landscape']}",
                "portrait": f"{base_url}{entry['tail']['portrait']}",
                "loopStart": cfg["loopStart"],
                "loopEnd": cfg["loopEnd"],
            }
        return jsonify({
            "id": mode,
            "fps": 30,
            "endlessBloom": is_endless_bloom(),
            "version": entry["version"],
            "audio": f"{base_url}{entry['audio']}" if entry.get("audio") else None,
            "intro": {
                "landscape": f"{base_url}{entry['intro']['landscape']}",
                "portrait": f"{base_url}{entry['intro']['portrait']}",
                "duration": cfg["duration"],
            },
            "tail": tail_obj,
        })

    intro_assets = {a: _resolve_asset(mode, "intro", a) for a in ALLOWED_ASPECTS}
    if not all(intro_assets.values()):
        abort(404)

    intro_hashes = {a: _file_hash(*intro_assets[a]) for a in ALLOWED_ASPECTS}
    tail_assets = {a: _resolve_asset(mode, "tail", a) for a in ALLOWED_ASPECTS}
    has_tail = all(tail_assets.values())

    combined = hashlib.sha256()
    for a in ALLOWED_ASPECTS:
        combined.update(intro_hashes[a].encode("ascii"))

    tail_obj = None
    if has_tail:
        tail_hashes = {a: _file_hash(*tail_assets[a]) for a in ALLOWED_ASPECTS}
        for a in ALLOWED_ASPECTS:
            combined.update(tail_hashes[a].encode("ascii"))
        tail_obj = {
            "landscape": f"{base_url}/video/{mode}/tail/landscape?v={tail_hashes['landscape']}",
            "portrait": f"{base_url}/video/{mode}/tail/portrait?v={tail_hashes['portrait']}",
            "loopStart": cfg["loopStart"],
            "loopEnd": cfg["loopEnd"],
        }

    return jsonify({
        "id": mode,
        "fps": 30,
        "endlessBloom": is_endless_bloom(),
        "version": combined.hexdigest()[:12],
        "audio": f"{base_url}/audio/{mode}" if os.path.isfile(os.path.join(BASE_DIR, cfg["audio"])) else None,
        "intro": {
            "landscape": f"{base_url}/video/{mode}/landscape?v={intro_hashes['landscape']}",
            "portrait": f"{base_url}/video/{mode}/portrait?v={intro_hashes['portrait']}",
            "duration": cfg["duration"],
        },
        "tail": tail_obj,
    })


@app.route("/audio/<mode>")
def get_mode_audio(mode):
    if mode not in ALLOWED_MODES:
        abort(404)
    rel = MODE_CONFIG[mode].get("audio")
    if not rel or not os.path.isfile(os.path.join(BASE_DIR, rel)):
        abort(404)
    return send_from_directory(BASE_DIR, rel, mimetype="audio/mpeg", conditional=True)


@app.route("/media/<path:filename>")
def get_static_media(filename):
    if filename == "moon/moon_index.json":
        site_idx = os.path.join(BASE_DIR, "site", "media", "moon", "moon_index.json")
        if not os.path.isfile(site_idx):
            build_idx = os.path.join(BASE_DIR, "build", "moon_index.json")
            if os.path.isfile(build_idx):
                return send_from_directory(os.path.join(BASE_DIR, "build"), "moon_index.json", mimetype="application/json", conditional=True)
    media_dir = os.path.join(BASE_DIR, "site", "media")
    ext = os.path.splitext(filename)[1].lower()
    mime_map = {
        ".mp3": "audio/mpeg",
        ".mp4": "video/mp4",
        ".webp": "image/webp",
        ".bin": "application/octet-stream",
        ".pack": "application/octet-stream",
        ".json": "application/json",
    }
    mime = mime_map.get(ext, "application/octet-stream")
    return send_from_directory(media_dir, filename, mimetype=mime, conditional=True)


@app.route("/video/<mode>/<aspect>")
def get_mode_intro(mode, aspect):
    resolved = _resolve_asset(mode, "intro", aspect)
    if not resolved:
        abort(404)
    root, rel_path = resolved
    return send_from_directory(root, rel_path, mimetype="video/mp4", conditional=True)


@app.route("/video/<mode>/tail/<aspect>")
def get_mode_tail(mode, aspect):
    resolved = _resolve_asset(mode, "tail", aspect)
    if not resolved:
        abort(404)
    root, rel_path = resolved
    return send_from_directory(root, rel_path, mimetype="video/mp4", conditional=True)


@app.route("/video")
def get_video():
    aspect = request.args.get("aspect", "")
    if aspect in ("landscape", "wide"):
        return get_video_landscape()
    if aspect in ("portrait", "tall"):
        return get_video_portrait()
    return send_from_directory(BASE_DIR, "tulip_landscape.mp4", mimetype="video/mp4", conditional=True)


@app.route("/video/landscape")
def get_video_landscape():
    return send_from_directory(BASE_DIR, "tulip_landscape.mp4", mimetype="video/mp4", conditional=True)


@app.route("/video/portrait")
def get_video_portrait():
    return send_from_directory(BASE_DIR, "tulip_portrait.mp4", mimetype="video/mp4", conditional=True)


@app.route("/preview/<filename>")
def get_preview(filename):
    return send_from_directory(BASE_DIR, filename, conditional=True)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    print(f"Animation Server running at http://localhost:{port} (ENDLESS_BLOOM={is_endless_bloom()}, ENABLE_ROSE={is_rose_enabled()})")
    app.run(host="0.0.0.0", port=port, debug=False)
