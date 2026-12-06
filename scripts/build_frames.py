#!/usr/bin/env python3
"""Convert the rendered MP4s into WebP frame packs for the WebGL player.

Needs only:  pip install opencv-python

Input (repo root):   {mode}_{aspect}.mp4        e.g. tulip_portrait.mp4
                     {mode}_tail_{aspect}.mp4   e.g. rose_tail_landscape.mp4
                     rose_landscape_preview.mp4 (fallback for rose_landscape.mp4)
Output:              site/media/frames/<mode>/<kind>_<aspect>_<tier>.<sha12>.pack
                     build/frames_index.json

A pack is every WebP frame concatenated; the index stores byte offsets.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

import cv2

TIERS = {"hd": (1920, 92), "sd": (960, 74)}   # long edge px, WebP quality
MODES = ("tulip", "rose")
ASPECTS = ("landscape", "portrait")


def find_source(root: Path, mode: str, kind: str, aspect: str):
    if kind == "intro":
        names = [f"{mode}_{aspect}.mp4"]
        if mode == "rose" and aspect == "landscape":
            names.append("rose_landscape_preview.mp4")
    else:
        names = [f"{mode}_tail_{aspect}.mp4"]
    for n in names:
        p = root / n
        if p.exists():
            return p
    return None


def build_pack(src: Path, out_dir: Path, stem: str, long_edge: int, quality: int, limit: int):
    cap = cv2.VideoCapture(str(src))
    if not cap.isOpened():
        raise RuntimeError(f"cannot open {src}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    sw, sh = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    scale = min(1.0, long_edge / max(sw, sh))
    w, h = int(round(sw * scale / 2) * 2), int(round(sh * scale / 2) * 2)

    out_dir.mkdir(parents=True, exist_ok=True)
    tmp = out_dir / (stem + ".tmp")
    offsets, sha, pos = [0], hashlib.sha256(), 0
    with open(tmp, "wb") as f:
        n = 0
        while True:
            ok, frame = cap.read()
            if not ok or (limit and n >= limit):
                break
            if (w, h) != (sw, sh):
                frame = cv2.resize(frame, (w, h), interpolation=cv2.INTER_AREA)
            ok, buf = cv2.imencode(".webp", frame, [cv2.IMWRITE_WEBP_QUALITY, quality])
            if not ok:
                raise RuntimeError("webp encode failed")
            b = buf.tobytes()
            f.write(b)
            sha.update(b)
            pos += len(b)
            offsets.append(pos)
            n += 1
            if n % 60 == 0:
                print(f"    {n} frames", end="\r", flush=True)
    cap.release()
    final = out_dir / f"{stem}.{sha.hexdigest()[:12]}.pack"
    tmp.replace(final)
    return {"fps": fps, "frames": n, "bytes": pos, "w": w, "h": h, "offsets": offsets, "name": final.name}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent))
    ap.add_argument("--quality", type=int, help="override WebP quality for all tiers")
    ap.add_argument("--only", choices=MODES)
    ap.add_argument("--tiers", default="hd,sd")
    ap.add_argument("--limit", type=int, default=0, help="debug: max frames per clip")
    a = ap.parse_args()

    root = Path(a.root)
    idx_path = root / "build" / "frames_index.json"
    index = json.loads(idx_path.read_text()) if idx_path.exists() else {}
    tiers = [t for t in a.tiers.split(",") if t in TIERS]

    for mode in ([a.only] if a.only else MODES):
        for aspect in ASPECTS:
            for kind in ("intro", "tail"):
                src = find_source(root, mode, kind, aspect)
                if not src:
                    print(f"[skip] {mode} {kind} {aspect}: source MP4 not found")
                    continue
                for tier in tiers:
                    edge, q = TIERS[tier]
                    q = a.quality or q
                    print(f"[{mode}/{kind}/{aspect}/{tier}] {src.name} -> {edge}px q{q}")
                    r = build_pack(src, root / "site" / "media" / "frames" / mode,
                                   f"{kind}_{aspect}_{tier}", edge, q, a.limit)
                    index["fps"] = r["fps"]
                    node = index.setdefault(mode, {}).setdefault(aspect, {}).setdefault(tier, {})
                    node[kind] = {"url": f"/media/frames/{mode}/{r['name']}", "frames": r["frames"],
                                  "bytes": r["bytes"], "w": r["w"], "h": r["h"], "offsets": r["offsets"]}
                    print(f"    {r['frames']} frames, {r['bytes']/1e6:.1f} MB")
                    idx_path.parent.mkdir(exist_ok=True)
                    idx_path.write_text(json.dumps(index, separators=(",", ":")))
    print("done ->", idx_path)


if __name__ == "__main__":
    sys.exit(main())
