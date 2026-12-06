import hashlib
import os
import shutil
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE_DIR = os.path.join(BASE_DIR, "site")

sys.path.insert(0, BASE_DIR)
os.environ.setdefault("USE_STATIC_MEDIA", "1")

from flask_frozen import Freezer  # noqa: E402
from server import app  # noqa: E402

app.config["FREEZER_DESTINATION"] = SITE_DIR
app.config["FREEZER_DESTINATION_IGNORE"] = ["media*", "media/*"]
app.config["FREEZER_RELATIVE_URLS"] = False

freezer = Freezer(app, with_no_argument_rules=False, log_url_for=False)


@freezer.register_generator
def url_generator():
    yield "/"
    yield "/data/modes.json"
    yield "/data/manifest/tulip.json"
    yield "/data/manifest/rose.json"
    yield "/data/manifest/moon.json"


def main():
    os.makedirs(SITE_DIR, exist_ok=True)
    # Publish hashed moon audio before freezing /data/manifest/moon.json
    moon_audio_src = os.path.join(BASE_DIR, "audio", "idila_piano.mp3.mpeg")
    if os.path.isfile(moon_audio_src):
        moon_media = os.path.join(SITE_DIR, "media", "moon")
        os.makedirs(moon_media, exist_ok=True)
        h = hashlib.sha256(open(moon_audio_src, "rb").read()).hexdigest()[:12]
        dst_name = f"audio.{h}.mp3"
        for fn in os.listdir(moon_media):
            if fn.startswith("audio.") and fn.endswith(".mp3") and fn != dst_name:
                os.remove(os.path.join(moon_media, fn))
        dst_path = os.path.join(moon_media, dst_name)
        if not os.path.isfile(dst_path):
            shutil.copy2(moon_audio_src, dst_path)
    # Preserve site/media across freeze
    freezer.freeze()

    # Copy Vite bundle static/dist -> site/static/dist and static/vendor -> site/static/vendor
    src_dist = os.path.join(BASE_DIR, "static", "dist")
    dst_dist = os.path.join(SITE_DIR, "static", "dist")
    if not os.path.isdir(src_dist):
        raise RuntimeError("static/dist missing; run `npm run build` first")
    if os.path.isdir(dst_dist):
        shutil.rmtree(dst_dist)
    shutil.copytree(src_dist, dst_dist)

    src_vendor = os.path.join(BASE_DIR, "static", "vendor")
    dst_vendor = os.path.join(SITE_DIR, "static", "vendor")
    if os.path.isdir(src_vendor):
        if os.path.isdir(dst_vendor):
            shutil.rmtree(dst_vendor)
        shutil.copytree(src_vendor, dst_vendor)

    # Copy Netlify _headers and _redirects
    for fn in ("_headers", "_redirects"):
        src = os.path.join(BASE_DIR, fn)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(SITE_DIR, fn))

    # Preserve/expose moon_index.json under site/media/moon/ if built
    moon_idx = os.path.join(BASE_DIR, "build", "moon_index.json")
    if os.path.isfile(moon_idx):
        moon_media = os.path.join(SITE_DIR, "media", "moon")
        os.makedirs(moon_media, exist_ok=True)
        shutil.copy2(moon_idx, os.path.join(moon_media, "moon_index.json"))

    # Guard: fail on stray PNGs or unhashed MP4s in site/
    for root, _dirs, files in os.walk(SITE_DIR):
        for fn in files:
            if fn.lower().endswith(".png"):
                raise RuntimeError(f"Stray PNG found in site/: {os.path.join(root, fn)}")
            if fn.lower().endswith(".mp4") and len(fn.split(".")) < 3:
                raise RuntimeError(f"Unhashed MP4 found in site/: {os.path.join(root, fn)}")

    print(f"Static site exported cleanly to {SITE_DIR}", flush=True)


if __name__ == "__main__":
    main()
