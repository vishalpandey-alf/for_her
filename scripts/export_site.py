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


def main():
    os.makedirs(SITE_DIR, exist_ok=True)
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
