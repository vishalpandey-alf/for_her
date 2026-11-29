import hashlib
import json
import os
import shutil
import subprocess
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD_DIR = os.path.join(BASE_DIR, "build", "media")
SITE_MEDIA_DIR = os.path.join(BASE_DIR, "site", "media")
INDEX_PATH = os.path.join(BASE_DIR, "build", "media_index.json")

ASSETS = {
    "tulip": {
        "audio": "audio/All I dream of....mpeg",
        "intro": {
            "landscape": "tulip_landscape.mp4",
            "portrait": "tulip_portrait.mp4",
        },
        "tail": {
            "landscape": "tulip_tail_landscape.mp4",
            "portrait": "tulip_tail_portrait.mp4",
        },
    },
    "rose": {
        "audio": "audio/Perfect.mpeg",
        "intro": {
            "landscape": "rose_landscape_preview.mp4",
            "portrait": "rose_portrait.mp4",
        },
        "tail": {
            "landscape": "rose_tail_landscape.mp4",
            "portrait": "rose_tail_portrait.mp4",
        },
    },
}


def find_ffmpeg():
    local = os.path.join(BASE_DIR, "ffmpeg.exe")
    if os.path.isfile(local):
        return local
    which = shutil.which("ffmpeg")
    if which:
        return which
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def file_hash12(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()[:12]


def transcode_delivery(ffmpeg_bin, src_path, dst_path, kind):
    os.makedirs(os.path.dirname(dst_path), exist_ok=True)
    tmp_path = dst_path + ".part.mp4"
    cmd = [
        ffmpeg_bin, "-y", "-loglevel", "error", "-i", src_path,
        "-c:v", "libx264", "-preset", "medium",
        "-profile:v", "high", "-level", "4.2",
        "-pix_fmt", "yuv420p",
        "-crf", "23" if kind == "intro" else "22",
        "-g", "2" if kind == "intro" else "30",
        "-bf", "0",
    ]
    if kind == "tail":
        cmd += ["-force_key_frames", "3.0"]
    cmd += ["-movflags", "+faststart", "-an", tmp_path]

    r = subprocess.run(cmd, stderr=subprocess.PIPE)
    if r.returncode != 0:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise RuntimeError(f"FFmpeg failed for {src_path}: {r.stderr.decode('utf-8', errors='replace')}")
    os.replace(tmp_path, dst_path)


def transcode_audio(ffmpeg_bin, src_path, dst_path):
    os.makedirs(os.path.dirname(dst_path), exist_ok=True)
    tmp_path = dst_path + ".part.mp3"
    # Probe duration for smooth 0.3s fade-in / 0.4s fade-out loop seam
    probe = subprocess.run([ffmpeg_bin, "-i", src_path], stderr=subprocess.PIPE, stdout=subprocess.PIPE)
    info = probe.stderr.decode("utf-8", errors="replace")
    dur = 30.0
    for line in info.splitlines():
        if "Duration:" in line:
            parts = line.split("Duration:")[1].split(",")[0].strip().split(":")
            if len(parts) == 3:
                dur = float(parts[0]) * 3600 + float(parts[1]) * 60 + float(parts[2])
            break
    fade_out_start = max(0.5, dur - 0.4)
    cmd = [
        ffmpeg_bin, "-y", "-loglevel", "error", "-i", src_path,
        "-vn", "-af", f"afade=t=in:st=0:d=0.25,afade=t=out:st={fade_out_start:.2f}:d=0.4",
        "-c:a", "libmp3lame", "-b:a", "160k", tmp_path,
    ]
    r = subprocess.run(cmd, stderr=subprocess.PIPE)
    if r.returncode != 0:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise RuntimeError(f"FFmpeg audio failed for {src_path}: {r.stderr.decode('utf-8', errors='replace')}")
    os.replace(tmp_path, dst_path)


def verify_delivery(ffmpeg_bin, path):
    r = subprocess.run([ffmpeg_bin, "-i", path], stderr=subprocess.PIPE, stdout=subprocess.PIPE)
    info = r.stderr.decode("utf-8", errors="replace")
    assert "h264 (High)" in info, f"Expected H.264 High profile in {path}:\n{info}"
    assert "yuv420p" in info, f"Expected yuv420p in {path}:\n{info}"
    assert "30 fps" in info, f"Expected 30 fps in {path}:\n{info}"


def main():
    ffmpeg_bin = find_ffmpeg()
    os.makedirs(BUILD_DIR, exist_ok=True)
    os.makedirs(SITE_MEDIA_DIR, exist_ok=True)

    index = {}
    total_bytes = 0

    for mode, kinds in ASSETS.items():
        index[mode] = {"intro": {}, "tail": {}}
        hashes = []
        mode_site_dir = os.path.join(SITE_MEDIA_DIR, mode)
        os.makedirs(mode_site_dir, exist_ok=True)
        # Clear old hashed files for this mode
        for fn in os.listdir(mode_site_dir):
            if fn.endswith(".mp4") or fn.endswith(".mp3"):
                os.remove(os.path.join(mode_site_dir, fn))

        audio_rel = kinds.get("audio")
        if audio_rel:
            audio_src = os.path.join(BASE_DIR, audio_rel)
            if os.path.isfile(audio_src):
                audio_build = os.path.join(BUILD_DIR, mode, "audio.mp3")
                if not os.path.isfile(audio_build) or os.path.getmtime(audio_src) > os.path.getmtime(audio_build):
                    print(f"Transcoding {mode}/audio.mp3...", flush=True)
                    transcode_audio(ffmpeg_bin, audio_src, audio_build)
                ah = file_hash12(audio_build)
                hashes.append(ah)
                audio_hashed = f"audio.{ah}.mp3"
                dst_audio = os.path.join(mode_site_dir, audio_hashed)
                shutil.copy2(audio_build, dst_audio)
                asz = os.path.getsize(dst_audio)
                total_bytes += asz
                index[mode]["audio"] = f"/media/{mode}/{audio_hashed}"
                print(f"  {mode}/{audio_hashed}: {asz / 1024:.1f} KB", flush=True)

        for kind in ("intro", "tail"):
            for aspect, src_name in kinds[kind].items():
                src_path = os.path.join(BASE_DIR, src_name)
                if mode == "rose" and kind == "intro" and aspect == "landscape":
                    alt = os.path.join(BASE_DIR, "rose_landscape.mp4")
                    if os.path.isfile(alt):
                        src_path = alt
                if not os.path.isfile(src_path):
                    raise FileNotFoundError(f"Missing master asset: {src_path}")

                out_build = os.path.join(BUILD_DIR, mode, f"{kind}_{aspect}.mp4")
                if not os.path.isfile(out_build) or os.path.getmtime(src_path) > os.path.getmtime(out_build):
                    print(f"Transcoding {mode}/{kind}_{aspect} (H.264 High L4.2)...", flush=True)
                    transcode_delivery(ffmpeg_bin, src_path, out_build, kind)
                verify_delivery(ffmpeg_bin, out_build)

                h = file_hash12(out_build)
                hashes.append(h)
                hashed_name = f"{kind}_{aspect}.{h}.mp4"
                dst_site = os.path.join(mode_site_dir, hashed_name)
                shutil.copy2(out_build, dst_site)
                sz = os.path.getsize(dst_site)
                total_bytes += sz
                index[mode][kind][aspect] = f"/media/{mode}/{hashed_name}"
                print(f"  {mode}/{hashed_name}: {sz / (1024 * 1024):.2f} MB", flush=True)

        comb = hashlib.sha256("".join(hashes).encode("ascii")).hexdigest()[:12]
        index[mode]["version"] = comb

    os.makedirs(os.path.dirname(INDEX_PATH), exist_ok=True)
    with open(INDEX_PATH, "w", encoding="utf-8") as f:
        json.dump(index, f, indent=2)
    print(f"Delivery media complete: {total_bytes / (1024 * 1024):.2f} MB total -> {INDEX_PATH}", flush=True)


if __name__ == "__main__":
    main()
