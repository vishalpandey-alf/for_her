#!/usr/bin/env python3
"""Build Moon-mode assets from NASA LRO data (public domain).

Inputs (download once into assets/moon/, see README_MOON.md):
  lroc_color_16bit_srgb_8k.tif   NASA SVS 4720 colour map (8192x4096, 16-bit sRGB)
  ldem_16_uint.tif | ldem_64_uint.tifNASA SVS 4720 LOLA displacement map
  stars.csv                      Hipparcos export (columns RAdeg, DEdeg, Vmag, B-V)
                                 or the HYG database CSV (ra[h], dec, mag, ci)

Outputs:
  site/media/moon/color_<tier>.<hash>.webp     sRGB colour, one per tier
  site/media/moon/slopex_<tier>.<hash>.webp    LOLA east-slope, gray, 0.5 = flat
  site/media/moon/slopey_<tier>.<hash>.webp    LOLA north-slope, gray, 0.5 = flat
  site/media/moon/stars.<hash>.bin             ~9k stars, 12 bytes each
  build/moon_index.json                        manifest consumed by MoonRenderer

Why two gray slope images instead of one RGB normal map: lossy WebP/JPEG
subsample chroma, which would smear X slope against Y slope. Gray images keep
full-resolution luma, so each slope component survives compression intact.

Use --synthetic to exercise the pipeline with PLACEHOLDER data (not the Moon).
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import sys
from pathlib import Path

os.environ.setdefault("OPENCV_IO_MAX_IMAGE_PIXELS", str(2**31))
import cv2  # noqa: E402
import numpy as np  # noqa: E402

TIERS = {"2k": 2048, "4k": 4096, "8k": 8192}
MOON_RADIUS_M = 1_737_400.0
SLOPE_MAX = 0.5  # |dh/ds| mapped to the full 8-bit range (about 26.6 degrees)
CREDIT = "Moon data: NASA/GSFC/Scientific Visualization Studio and the LRO LROC/LOLA teams (public domain). Stars: ESA Hipparcos."


# ----------------------------------------------------------------- colour --
def srgb_to_linear(x: np.ndarray) -> np.ndarray:
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4).astype(np.float32)


def linear_to_srgb(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055).astype(np.float32)


def load_color_linear(path: Path) -> np.ndarray:
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        sys.exit(f"cannot read colour map: {path}")
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    img = img[:, :, :3]
    scale = 65535.0 if img.dtype == np.uint16 else 255.0
    return srgb_to_linear(img[:, :, ::-1].astype(np.float32) / scale)  # RGB, linear


def resize_linear(lin: np.ndarray, width: int) -> np.ndarray:
    if lin.shape[1] == width:
        return lin
    return cv2.resize(lin, (width, width // 2), interpolation=cv2.INTER_AREA)


# ----------------------------------------------------------------- relief --
def load_height_m(path: Path, scale: float, offset: float, check: bool) -> np.ndarray:
    raw = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if raw is None:
        sys.exit(f"cannot read height map: {path}")
    if raw.ndim == 3:
        raw = raw[:, :, 0]
    h = raw.astype(np.float32) * scale + offset
    if check:
        lo, hi = float(h.min()), float(h.max())
        # Real Moon: about -9.1 km (South Pole-Aitken) to +10.8 km.
        if not (-12000 < lo < -7000 and 8000 < hi < 13000):
            sys.exit(
                f"height range {lo:.0f}..{hi:.0f} m is not lunar. The DN->metres scaling is wrong for this file.\n"
                f"Check the 'Scaling' note on https://svs.gsfc.nasa.gov/4720 and pass --height-scale / --height-offset,\n"
                f"or --no-height-check if you know the data is right."
            )
    return h


def slopes_for_width(h_m: np.ndarray, width: int) -> tuple[np.ndarray, np.ndarray]:
    """Return (dh/dEast, dh/dNorth) as unitless slopes on a width x width/2 grid."""
    height = width // 2
    interp = cv2.INTER_AREA if h_m.shape[1] > width else cv2.INTER_CUBIC
    h = cv2.resize(h_m, (width, height), interpolation=interp)
    lat = (0.5 - (np.arange(height) + 0.5) / height) * math.pi
    dx_m = (2 * math.pi * MOON_RADIUS_M / width) * np.maximum(np.cos(lat), 0.05)
    dy_m = math.pi * MOON_RADIUS_M / height
    d_east = (np.roll(h, -1, axis=1) - np.roll(h, 1, axis=1)) / (2 * dx_m[:, None])  # wraps in longitude
    hp = np.pad(h, ((1, 1), (0, 0)), mode="edge")
    d_north = -(hp[2:] - hp[:-2]) / (2 * dy_m)  # row index grows southwards
    return d_east.astype(np.float32), d_north.astype(np.float32)


def slope_to_u8(s: np.ndarray) -> np.ndarray:
    return np.rint((np.clip(s / SLOPE_MAX, -1, 1) * 0.5 + 0.5) * 255).astype(np.uint8)


# ------------------------------------------------------------------ stars --
def bv_to_rgb(bv: float) -> tuple[int, int, int]:
    """B-V -> approximate star colour, softened toward white (spec: 'subtle')."""
    bv = max(-0.4, min(2.0, bv))
    t = 4600 * (1 / (0.92 * bv + 1.7) + 1 / (0.92 * bv + 0.62))
    t = t / 100
    r = 255 if t <= 66 else np.clip(329.698727446 * (t - 60) ** -0.1332047592, 0, 255)
    g = np.clip(99.4708025861 * math.log(t) - 161.1195681661, 0, 255) if t <= 66 else np.clip(288.1221695283 * (t - 60) ** -0.0755148492, 0, 255)
    b = 255 if t >= 66 else (0 if t <= 19 else np.clip(138.5177312231 * math.log(t - 10) - 305.0447927307, 0, 255))
    rgb = np.array([r, g, b], dtype=np.float32) / 255
    rgb = 0.45 * rgb + 0.55  # blend toward white
    rgb /= rgb.max()
    return tuple(int(round(c * 255)) for c in rgb)


def read_star_csv(path: Path, mag_limit: float):
    with open(path, newline="", encoding="utf-8-sig") as f:
        rd = csv.DictReader(f)
        cols = {k.strip().lower(): k for k in (rd.fieldnames or [])}

        def pick(*names):
            for n in names:
                if n in cols:
                    return cols[n]
            return None

        c_ra = pick("ra_deg", "radeg", "ra")
        c_dec = pick("dec_deg", "dedeg", "dec")
        c_mag = pick("vmag", "mag")
        c_bv = pick("b-v", "bv", "ci")
        if not (c_ra and c_dec and c_mag):
            sys.exit(f"{path}: need RA/Dec/magnitude columns, found {list(cols)}")
        rows = []
        for r in rd:
            try:
                rows.append((float(r[c_ra]), float(r[c_dec]), float(r[c_mag]), float(r[c_bv]) if c_bv and r[c_bv].strip() else 0.6))
            except (ValueError, KeyError):
                continue
    arr = np.array(rows, dtype=np.float64)
    if len(arr) == 0:
        sys.exit(f"{path}: no usable star rows")
    # HYG stores RA in hours; Hipparcos exports use degrees. Hours never exceed 24.
    if c_ra.strip().lower() == "ra" and arr[:, 0].max() <= 24.0:
        arr[:, 0] *= 15.0
    arr = arr[arr[:, 2] <= mag_limit]
    return arr


def write_stars(arr: np.ndarray, out_dir: Path) -> dict:
    n = len(arr)
    rec = np.zeros(n, dtype=[("ra", "<f4"), ("dec", "<f4"), ("m", "u1"), ("r", "u1"), ("g", "u1"), ("b", "u1")])
    rec["ra"] = np.radians(arr[:, 0])
    rec["dec"] = np.radians(arr[:, 1])
    rec["m"] = np.clip(np.rint((arr[:, 2] + 2.0) * 20), 0, 255)  # decode: mag = m/20 - 2
    cols = np.array([bv_to_rgb(v) for v in arr[:, 3]], dtype=np.uint8)
    rec["r"], rec["g"], rec["b"] = cols[:, 0], cols[:, 1], cols[:, 2]
    blob = b"STR1" + np.uint32(n).tobytes() + rec.tobytes()
    return emit(out_dir, "stars", "bin", blob, {"count": int(n)})


# ----------------------------------------------------------------- output --
def emit(out_dir: Path, stem: str, ext: str, blob: bytes, extra: dict | None = None) -> dict:
    h = hashlib.sha256(blob).hexdigest()[:12]
    name = f"{stem}.{h}.{ext}"
    (out_dir / name).write_bytes(blob)
    d = {"url": f"/media/moon/{name}", "bytes": len(blob)}
    d.update(extra or {})
    return d


def encode_webp(img: np.ndarray, quality: int) -> bytes:
    ok, buf = cv2.imencode(".webp", img, [cv2.IMWRITE_WEBP_QUALITY, quality])
    if not ok:
        sys.exit("WebP encode failed (OpenCV built without WebP?)")
    return buf.tobytes()


def build(color_lin: np.ndarray, height_m: np.ndarray, stars: np.ndarray, args, placeholder: bool):
    out_media = Path(args.out_media)
    out_media.mkdir(parents=True, exist_ok=True)
    for old in out_media.glob("*"):  # stale hashed files would silently bloat the deploy
        if old.suffix in (".webp", ".bin"):
            old.unlink()
    src_w = color_lin.shape[1]
    index = {
        "placeholder": placeholder,
        "slopeMax": SLOPE_MAX,
        "lonOffsetDeg": 0.0,
        "credit": CREDIT,
        "tiers": {},
    }
    for tier, w in TIERS.items():
        if w > src_w and not args.allow_upscale:
            print(f"skip {tier}: source is only {src_w}px wide (use --allow-upscale to force)")
            continue
        lin = resize_linear(color_lin, w)
        rgb8 = np.rint(linear_to_srgb(lin) * 255).astype(np.uint8)
        q = 88 if w >= 8192 else 90
        color = emit(out_media, f"color_{tier}", "webp", encode_webp(rgb8[:, :, ::-1], q))
        se, sn = slopes_for_width(height_m, w)
        sx = emit(out_media, f"slopex_{tier}", "webp", encode_webp(slope_to_u8(se), 92))
        sy = emit(out_media, f"slopey_{tier}", "webp", encode_webp(slope_to_u8(sn), 92))
        index["tiers"][tier] = {"width": w, "height": w // 2, "color": color, "slopeX": sx, "slopeY": sy}
        mb = (color["bytes"] + sx["bytes"] + sy["bytes"]) / 1e6
        print(f"{tier}: colour {color['bytes']/1e6:.2f} MB  slopes {(sx['bytes']+sy['bytes'])/1e6:.2f} MB  (tier total {mb:.2f} MB)")
    index["stars"] = write_stars(stars, out_media)
    ver = hashlib.sha256(json.dumps(index, sort_keys=True).encode()).hexdigest()[:12]
    index["version"] = ver
    idx_path = Path(args.out_index)
    idx_path.parent.mkdir(parents=True, exist_ok=True)
    idx_path.write_text(json.dumps(index, indent=2))

    t2 = index["tiers"].get("2k")
    if t2:
        init = t2["color"]["bytes"] + t2["slopeX"]["bytes"] + t2["slopeY"]["bytes"] + index["stars"]["bytes"]
        print(f"initial payload (2k + stars): {init/1e6:.2f} MB   budget 3.00 MB   {'OK' if init <= 3e6 else 'OVER'}")
    full = max(index["tiers"], key=lambda k: TIERS[k])
    tf = index["tiers"][full]
    tot = tf["color"]["bytes"] + tf["slopeX"]["bytes"] + tf["slopeY"]["bytes"] + index["stars"]["bytes"]
    print(f"full {full} set (+stars): {tot/1e6:.2f} MB   budget 20.00 MB   {'OK' if tot <= 20e6 else 'OVER'}")
    print(f"wrote {idx_path}")


# -------------------------------------------------------------- synthetic --
def synthetic(width: int = 4096):
    """PLACEHOLDER Moon-like data. Wraps in longitude, has no relation to the real Moon."""
    rng = np.random.default_rng(7)
    h_px = width // 2
    def periodic_noise(rows, cols, amp=1.0):
        # tile 3x in longitude before resizing, crop the middle copy: wraps seamlessly
        base = rng.random((rows, cols)).astype(np.float32)
        big = cv2.resize(np.tile(base, (1, 3)), (width * 3, h_px), interpolation=cv2.INTER_CUBIC)
        return big[:, width:2 * width] * amp

    low = periodic_noise(16, 32)
    mare = np.clip((0.45 - low) * 8, 0, 1)
    height = np.zeros((h_px, width), np.float32)
    bright = np.zeros((h_px, width), np.float32)
    for _ in range(2500):
        cx, cy = rng.integers(0, width), rng.integers(40, h_px - 40)
        r = int(rng.pareto(1.6) * 4 + 3)
        r = min(r, 90)
        lat = (0.5 - cy / h_px) * math.pi
        rx = max(2, int(r / max(math.cos(lat), 0.15)))
        ys = np.arange(max(0, cy - r), min(h_px, cy + r + 1))
        xs = np.arange(cx - rx, cx + rx + 1)
        yy, xx = np.meshgrid(ys - cy, xs - cx, indexing="ij")
        d = np.sqrt((yy / r) ** 2 + (xx / rx) ** 2)
        bowl = np.where(d < 1, -(1 - d**2) * 800 * r / 20 + np.where(d > 0.8, 300 * (d - 0.8) / 0.2, 0), 0)
        sub = height[ys[0]:ys[-1] + 1]
        np.add.at(sub, (slice(None), xs % width), bowl.astype(np.float32))
        sb = bright[ys[0]:ys[-1] + 1]
        np.add.at(sb, (slice(None), xs % width), (np.exp(-(d**2) * 6) * (r > 14)).astype(np.float32) * 0.4)
    height = height * (1 - 0.6 * mare) + periodic_noise(64, 128, 3000) - 1500
    height = np.clip(height, -9100, 10800)
    albedo = (0.16 - 0.08 * mare + 0.05 * bright).astype(np.float32)
    lin = np.stack([albedo * 1.03, albedo, albedo * 0.96], axis=-1)
    stars = np.stack([
        rng.uniform(0, 360, 9000),
        np.degrees(np.arcsin(rng.uniform(-1, 1, 9000))),
        6.5 - rng.exponential(1.1, 9000).clip(0, 8),
        rng.normal(0.6, 0.45, 9000),
    ], axis=1)
    stars = stars[stars[:, 2] <= 6.5]
    return lin, height, stars


def procedural_stars(n: int = 9000, seed: int = 20260101) -> np.ndarray:
    """Deterministic fallback when stars.csv is absent: uniform on the sphere, magnitudes follow the
    real star-count law (about x2.5 more stars per magnitude step), B-V from a plausible spread.
    NOT the real sky: no constellations. Drop in a Hipparcos stars.csv later to replace it."""
    rng = np.random.default_rng(seed)
    mag = 6.5 - rng.exponential(1.0 / math.log(2.5), n).clip(0, 8.5)
    keep = mag > -1.0
    ra = rng.uniform(0, 360, n)
    dec = np.degrees(np.arcsin(rng.uniform(-1, 1, n)))
    bv = rng.normal(0.6, 0.45, n).clip(-0.3, 1.9)
    return np.stack([ra, dec, mag, bv], axis=1)[keep]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--assets", default="assets/moon")
    ap.add_argument("--color", default="lroc_color_16bit_srgb_8k.tif")
    ap.add_argument("--height", default="ldem_16_uint.tif")
    ap.add_argument("--height-scale", type=float, default=0.5, help="metres per DN (SVS 4720 uint16 files are half-metres)")
    ap.add_argument("--height-offset", type=float, default=-10000.0, help="metres at DN 0 (SVS 4720: uint16 half-metres, offset +20000 DN = 10 km)")
    ap.add_argument("--no-height-check", action="store_true")
    ap.add_argument("--stars", default="stars.csv")
    ap.add_argument("--mag-limit", type=float, default=6.5)
    ap.add_argument("--allow-upscale", action="store_true")
    ap.add_argument("--out-media", default="site/media/moon")
    ap.add_argument("--out-index", default="build/moon_index.json")
    ap.add_argument("--synthetic", action="store_true", help="PLACEHOLDER data for pipeline/shader smoke tests")
    args = ap.parse_args()

    if args.synthetic:
        print("*** SYNTHETIC PLACEHOLDER DATA - not the Moon ***")
        lin, h, stars = synthetic()
        build(lin, h, stars, args, placeholder=True)
        return
    a = Path(args.assets)
    missing = [p for p in (a / args.color, a / args.height) if not p.exists()]
    if missing:
        sys.exit("missing input files:\n  " + "\n  ".join(map(str, missing)) + "\nSee README_MOON.md for download links.")
    lin = load_color_linear(a / args.color)
    h = load_height_m(a / args.height, args.height_scale, args.height_offset, not args.no_height_check)
    if (a / args.stars).exists():
        stars = read_star_csv(a / args.stars, args.mag_limit)
        print(f"stars: real Hipparcos catalogue ({len(stars)})")
    else:
        stars = procedural_stars()
        print(f"stars: {args.stars} not found -> procedural fallback star field ({len(stars)}); "
              "looks natural but is not the real sky. Add stars.csv later to upgrade.")
    print(f"colour {lin.shape[1]}x{lin.shape[0]}, height {h.shape[1]}x{h.shape[0]}, stars {len(stars)}")
    build(lin, h, stars, args, placeholder=False)


if __name__ == "__main__":
    main()
