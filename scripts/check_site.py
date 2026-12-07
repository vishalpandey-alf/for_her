#!/usr/bin/env python3
"""Verify static export in site/: size budgets, case-sensitive asset links, and required MIME files."""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "site")


def exact_case_exists(rel_url: str) -> bool:
    rel = rel_url.lstrip("/").split("?")[0]
    if not rel:
        return True
    parts = rel.split("/")
    cur = SITE
    for p in parts:
        if not os.path.isdir(cur):
            return False
        entries = os.listdir(cur)
        if p not in entries:
            return False
        cur = os.path.join(cur, p)
    return os.path.isfile(cur)


def main():
    if not os.path.isdir(SITE):
        sys.exit("site/ directory missing; run python scripts/export_site.py first")

    errors = []
    required = [
        "/index.html",
        "/404.html",
        "/_headers",
        "/_redirects",
        "/data/modes.json",
        "/data/manifest/tulip.json",
        "/data/manifest/rose.json",
        "/data/manifest/moon.json",
        "/static/vendor/mediapipe/hands/hands.js",
        "/static/vendor/mediapipe/hands/hands.binarypb",
        "/static/vendor/mediapipe/hands/hand_landmark_lite.tflite",
        "/static/vendor/mediapipe/hands/hands_solution_packed_assets.data",
        "/static/vendor/mediapipe/hands/hands_solution_simd_wasm_bin.wasm",
        "/static/vendor/mediapipe/tasks-vision/hand_landmarker.task",
        "/static/vendor/mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm",
    ]
    for r in required:
        if not exact_case_exists(r):
            errors.append(f"Missing or case-mismatch required file: {r}")

    # Check Moon manifest & size budgets
    moon_manifest_path = os.path.join(SITE, "data", "manifest", "moon.json")
    if os.path.isfile(moon_manifest_path):
        moon = json.load(open(moon_manifest_path, encoding="utf-8"))
        stars_url = moon["stars"]["url"]
        if not exact_case_exists(stars_url):
            errors.append(f"Missing Moon stars file: {stars_url}")
        stars_bytes = moon["stars"]["bytes"]

        for tier, info in moon.get("tiers", {}).items():
            for key in ("color", "slopeX", "slopeY"):
                u = info[key]["url"]
                if not exact_case_exists(u):
                    errors.append(f"Missing Moon {tier} {key}: {u}")

        if "2k" in moon.get("tiers", {}):
            t2k = moon["tiers"]["2k"]
            init_bytes = stars_bytes + t2k["color"]["bytes"] + t2k["slopeX"]["bytes"] + t2k["slopeY"]["bytes"]
            if init_bytes > 3_000_000:
                errors.append(f"Moon initial payload (2k + stars) {init_bytes/1e6:.2f} MB > 3.00 MB budget")
            print(f"Moon initial payload (2k + stars): {init_bytes/1e6:.2f} MB (budget 3.00 MB) OK")

        if "8k" in moon.get("tiers", {}):
            t8k = moon["tiers"]["8k"]
            full_bytes = stars_bytes + t8k["color"]["bytes"] + t8k["slopeX"]["bytes"] + t8k["slopeY"]["bytes"]
            if full_bytes > 20_000_000:
                errors.append(f"Moon full 8k set (+stars) {full_bytes/1e6:.2f} MB > 20.00 MB budget")
            print(f"Moon full 8k set (+stars): {full_bytes/1e6:.2f} MB (budget 20.00 MB) OK")

    # Check Tulip/Rose manifests (skip local file check if MEDIA_BASE_URL points to external CDN)
    if not os.environ.get("MEDIA_BASE_URL", "").strip():
        for mode in ("tulip", "rose"):
            mp = os.path.join(SITE, "data", "manifest", f"{mode}.json")
            if os.path.isfile(mp):
                m = json.load(open(mp, encoding="utf-8"))
                for key in ("audio",):
                    if m.get(key) and not exact_case_exists(m[key]):
                        errors.append(f"Missing {mode} {key}: {m[key]}")
                for sec in ("intro", "tail"):
                    for asp in ("landscape", "portrait"):
                        u = m.get(sec, {}).get(asp)
                        if u and not exact_case_exists(u):
                            errors.append(f"Missing {mode} {sec}.{asp}: {u}")

    if errors:
        for e in errors:
            print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    print("All static export asset, case-sensitivity, and size-budget checks passed.")


if __name__ == "__main__":
    main()
