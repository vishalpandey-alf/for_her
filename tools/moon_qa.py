#!/usr/bin/env python3
"""Moon QA: measure a near-side full-Moon image (reference photo or renderer capture).

  moon_qa.py measure IMAGE            disc fit, region luminance, saturation, percentiles
  moon_qa.py compare REF RENDER OUT   side-by-side PNG + test 1/2 numbers

Regions are defined in DISC-relative coordinates (disc centre = 0,0, radius = 1, y down),
so the same definitions apply to the north-up reference and to a render at the same
orientation. Region centres are first-pass estimates from the reference; re-verify them by
looking at the overlay written by `measure --overlay`.
"""
import argparse
import json
import sys

import cv2
import numpy as np

# name -> (x, y, kind). Disc-relative, y down. Estimated from the north-up reference.
REGIONS = {
    "imbrium":       (-0.31, -0.52, "mare"),
    "serenitatis":   (+0.22, -0.36, "mare"),
    "tranquillitatis": (+0.50, -0.15, "mare"),
    "crisium":       (+0.77, -0.25, "mare"),
    "highland_S1":   (-0.01, +0.33, "highland"),
    "highland_S2":   (+0.25, +0.55, "highland"),
    "highland_S3":   (-0.10, +0.50, "highland"),
}
# Landmarks the acceptance test checks (bright crater centres), disc-relative.
# Re-measured on the reference (2576 px, disc R = 1179.5 px) -- the brief's Tycho y of +0.72 was ~0.04 R high.
LANDMARKS = {"tycho": (-0.211, +0.759), "copernicus": (-0.428, -0.078), "crisium": (+0.767, -0.2415), "plato": (-0.154, -0.7165)}
# The photo is NOT at zero libration. Fitting yaw/pitch/roll to the four landmarks above against
# selenographic coordinates gives yaw -5.49, pitch +5.79, roll 0.12 deg, RMS residual 0.0044 R.
# Render test 1 with ?yaw=-5.49&pitch=5.79 (renderer convention); at 0/0 Tycho is 0.07 R away.
PHOTO_LIBRATION_DEG = {"yaw": -5.49, "pitch": 5.79, "roll": 0.12}
SAMPLE_R = 0.05


def fit_disc(gray):
    """Disc centre/radius from a threshold mask: robust to the black sky, no landmarks needed."""
    thr = max(12, int(np.percentile(gray, 50) * 0.25))
    mask = (gray > thr).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    c = max(cnts, key=cv2.contourArea)
    (cx, cy), r = cv2.minEnclosingCircle(c)
    area_r = np.sqrt(cv2.contourArea(c) / np.pi)  # less sensitive to bright limb glow than the enclosing circle
    return cx, cy, float(area_r), float(r)


def luminance(bgr):
    lin = ((bgr[:, :, ::-1] / 255.0) ** 2.2)
    return (lin @ np.array([0.2126, 0.7152, 0.0722]))


def saturation_hsv(bgr, mask):
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    v = hsv[:, :, 2].astype(float)
    s = hsv[:, :, 1].astype(float) / 255
    w = mask & (v > 40)
    return float(s[w].mean())


def measure(path, overlay=None):
    bgr = cv2.imread(path)
    if bgr is None:
        sys.exit(f"cannot read {path}")
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    cx, cy, R, Renc = fit_disc(gray)
    H, W = gray.shape
    yy, xx = np.mgrid[0:H, 0:W]
    inside = ((xx - cx) ** 2 + (yy - cy) ** 2) < (0.97 * R) ** 2  # exclude the limb ring and its glow
    Y = luminance(bgr)
    reg = {}
    for name, (x, y, kind) in REGIONS.items():
        m = ((xx - (cx + x * R)) ** 2 + (yy - (cy + y * R)) ** 2) < (SAMPLE_R * R) ** 2
        reg[name] = {"kind": kind, "lin_mean": float(Y[m].mean()), "disp_mean": float(gray[m].mean())}
    mare = np.mean([v["lin_mean"] for v in reg.values() if v["kind"] == "mare"])
    high = np.mean([v["lin_mean"] for v in reg.values() if v["kind"] == "highland"])
    mare_d = np.mean([v["disp_mean"] for v in reg.values() if v["kind"] == "mare"])
    high_d = np.mean([v["disp_mean"] for v in reg.values() if v["kind"] == "highland"])
    p = np.percentile(gray[inside], [5, 10, 50, 90, 95])
    out = {
        "image": path, "size": [W, H],
        "disc": {"cx": round(cx, 1), "cy": round(cy, 1), "radius_area": round(R, 1), "radius_enclosing": round(Renc, 1),
                 "diameter_frac_of_width": round(2 * R / W, 3)},
        "highland_over_mare_linear": round(high / mare, 3),
        "highland_over_mare_display": round(high_d / mare_d, 3),
        "saturation_hsv_mean": round(saturation_hsv(bgr, inside), 4),
        "disc_percentiles_gray_p5_p10_p50_p90_p95": [round(float(v), 1) for v in p],
        "p90_over_p10": round(float(p[3] / max(p[1], 1)), 3),
        "mean_gray_inside_disc": round(float(gray[inside].mean()), 1),
        "regions": reg,
    }
    if overlay:
        o = bgr.copy()
        cv2.circle(o, (int(cx), int(cy)), int(R), (0, 255, 0), 2)
        for name, (x, y, kind) in REGIONS.items():
            col = (0, 200, 255) if kind == "mare" else (255, 120, 0)
            cv2.circle(o, (int(cx + x * R), int(cy + y * R)), int(SAMPLE_R * R), col, 3)
        for name, (x, y) in LANDMARKS.items():
            cv2.drawMarker(o, (int(cx + x * R), int(cy + y * R)), (0, 0, 255), cv2.MARKER_CROSS, 40, 3)
        cv2.imwrite(overlay, o)
    return out


def compare(ref, render, out):
    a, b = measure(ref), measure(render)
    ra, rb = a["disc"]["radius_area"], b["disc"]["radius_area"]
    img_a, img_b = cv2.imread(ref), cv2.imread(render)
    # scale the render to the reference's disc size so the side-by-side is like-for-like
    s = ra / rb
    img_b = cv2.resize(img_b, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    bx, by = b["disc"]["cx"] * s, b["disc"]["cy"] * s
    H, W = img_a.shape[:2]
    canvas = np.zeros((H, W, 3), np.uint8)
    ox, oy = int(a["disc"]["cx"] - bx), int(a["disc"]["cy"] - by)
    x0, y0 = max(0, ox), max(0, oy)
    x1, y1 = min(W, ox + img_b.shape[1]), min(H, oy + img_b.shape[0])
    canvas[y0:y1, x0:x1] = img_b[y0 - oy:y1 - oy, x0 - ox:x1 - ox]
    cv2.imwrite(out, np.hstack([img_a, canvas]))
    report = {
        "test2_highland_over_mare_display": {"ref": a["highland_over_mare_display"], "render": b["highland_over_mare_display"],
            "rel_diff_pct": round(100 * (b["highland_over_mare_display"] / a["highland_over_mare_display"] - 1), 1), "pass_within_10pct": None},
        "test2_saturation": {"ref": a["saturation_hsv_mean"], "render": b["saturation_hsv_mean"]},
    }
    t = report["test2_highland_over_mare_display"]
    t["pass_within_10pct"] = bool(abs(t["rel_diff_pct"]) <= 10)
    report["test2_saturation"]["pass_not_higher"] = bool(b["saturation_hsv_mean"] <= a["saturation_hsv_mean"] + 1e-6)
    report["test1_landmarks"] = "NOT AUTOMATED: render landmark positions are picked from the overlay by eye; see README_MOON.md"
    return report


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("measure"); m.add_argument("image"); m.add_argument("--overlay")
    c = sub.add_parser("compare"); c.add_argument("ref"); c.add_argument("render"); c.add_argument("out")
    a = ap.parse_args()
    print(json.dumps(measure(a.image, a.overlay) if a.cmd == "measure" else compare(a.ref, a.render, a.out), indent=2))
