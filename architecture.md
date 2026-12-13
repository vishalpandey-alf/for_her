# Architecture — Endless Bloom

System architecture for the **Endless Bloom** 3D botanical animation pipeline and interactive WebP frame-pack WebGL player.

---

## 1. End-to-End System Overview

The system splits heavy 3D botanical rendering from real-time browser playback:

```mermaid
flowchart LR
  subgraph OfflineRender["1. Offline Python Render"]
    G1["generate_tulip_animation.py"]
    G2["generate_rose_animation (1).py"]
    MP4["All-Intra MP4 Masters & Tails"]
    G1 --> MP4
    G2 --> MP4
  end

  subgraph PackBuild["2. Frame-Pack & Site Build"]
    BF["scripts/build_frames.py"]
    IDX["build/frames_index.json"]
    PACKS["site/media/frames/*.pack"]
    VITE["Vite (src/main.js + hand.worker.js)"]
    EXP["scripts/export_site.py (Frozen-Flask)"]
    MP4 --> BF
    BF --> IDX
    BF --> PACKS
    IDX --> VITE
    VITE --> EXP
    PACKS --> EXP
  end

  subgraph BrowserRuntime["3. Browser Runtime"]
    UI["templates/index.html + src/main.js"]
    FP["src/framepack.js (Clip / Deck)"]
    GL["WebGL Quad Shader"]
    WK["src/hand.worker.js (HandLandmarker)"]
    UI --> FP
    FP --> GL
    UI <-->|"ImageBitmap / Landmarks"| WK
  end
```

---

## 2. Build & Packaging Pipeline

### 2.1 Offline Renderers
- **Tulip (`generate_tulip_animation.py`)**: Procedural 3D tulip bouquet (18 flower heads, 14 caulescent stems, 29 glaucous leaves, pre-solved `P_states` tepal unfolding, two-sided pigment, subsurface scattering). Produces `tulip_landscape.mp4` (`1920x1080`, 900 frames, 30 fps), `tulip_portrait.mp4` (`1080x1920`, 900 frames), `tulip_tail_landscape.mp4` (570 frames), `tulip_tail_portrait.mp4` (570 frames).
- **Rose (`generate_rose_animation (1).py`)**: Procedural 3D red rose bouquet with satin ribbon and dew drops. Produces `rose_landscape_preview.mp4` (540 frames), `rose_portrait.mp4` (540 frames), `rose_tail_landscape.mp4` (570 frames), `rose_tail_portrait.mp4` (570 frames).

### 2.2 WebP Frame Packs (`scripts/build_frames.py`)
Instead of seeking `<video>` elements (which stalls browser decode pipelines during rapid scrubbing), every clip is transcoded into a single binary `.pack` file:
- **Container format**: Concatenated raw WebP frame payloads with zero custom framing header.
- **Byte-offset index (`build/frames_index.json`)**: Imported directly into `src/main.js` at Vite bundle time. Schema:
  ```json
  {
    "fps": 30.0,
    "tulip": {
      "landscape": {
        "hd": {
          "intro": { "url": "/media/frames/tulip/intro_landscape_hd.<sha12>.pack", "frames": 900, "bytes": 63800000, "w": 1920, "h": 1080, "offsets": [0, ...] },
          "tail":  { "url": "/media/frames/tulip/tail_landscape_hd.<sha12>.pack",  "frames": 570, "bytes": 55900000, "w": 1920, "h": 1080, "offsets": [0, ...] }
        },
        "sd": { ... }
      },
      "portrait": { ... }
    },
    "rose": { ... }
  }
  ```
- **Tiers**:
  - `hd`: `1920px` long edge, WebP quality `92` (1:1 native fidelity with source MP4s).
  - `sd`: `960px` long edge, WebP quality `74` (for slow networks, `saveData`, `<= 2 GB` RAM devices, or adaptive downgrade).
- **Content hashing**: Filenames embed the first 12 hex chars of the pack's SHA-256 (`<kind>_<aspect>_<tier>.<sha12>.pack`), enabling immutable caching (`Cache-Control: public, max-age=31536000, immutable` in `_headers`).

### 2.3 Bundle & Static Export
1. `npm run build` (`vite.config.js`): Bundles `src/main.js`, `src/framepack.js`, `build/frames_index.json`, and `src/hand.worker.js` into `static/dist/` with `.vite/manifest.json`.
2. `python scripts/export_site.py`: Runs Frozen-Flask against `server.py` (`/` + `/data/modes.json` + `/data/manifest/*.json`), copies `static/dist/`, `static/vendor/`, `_headers`, and `_redirects` into `site/`, preserves `site/media/`, and rejects stray `.png` or unhashed `.mp4` files.

---

## 3. Client Runtime Architecture

### 3.1 Streaming & Decode Cache (`src/framepack.js`)
- **`Clip`**:
  - Pre-allocates `Uint8Array(total)` and streams the `.pack` via `fetch()` (`ReadableStream` reader) with HTTP `Range: bytes=<got>-` resume on transient network failures (up to 6 retries with linear backoff).
  - Advances `avail` monotonically as `offsets[avail + 1] <= got`.
  - Decodes individual frame slices (`buf.subarray(off[i], off[i + 1])`) via `createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })`, capped at `MAX_INFLIGHT = 3` concurrent decodes (bypassed only for `urgent = true` on the active display frame).
  - Maintains a distance-evicted `ImageBitmap` cache (`maxCache = max(24, floor(cacheBytes / (w * h * 4)))`, `140 MB` default or `90 MB` when `navigator.deviceMemory <= 2`). Evicted bitmaps call `.close()` explicitly to free GPU/decoder memory.
  - Sliding window `want(i, dir, stride)` keeps 14 frames ahead and 4 frames behind warm in the direction of motion.
- **`Deck`**:
  - Pairs an `intro` `Clip` and optional `tail` `Clip`.
  - Downloads one clip at a time (`intro` first by default, or `tail` first during aspect switch in `LOOP`) so bandwidth is not split.

### 3.2 Playback State Machine (`src/main.js`)

```mermaid
stateDiagram-v2
  [*] --> LOADING
  LOADING --> INTRO: intro.avail >= 15 or complete
  INTRO --> LOOP: intro complete
  LOOP --> LOOP: wrap tt at end to LOOP_START (3.0s)
  INTRO --> SCRUB: touch / drag / wheel / keys / Hand Cam
  LOOP --> SCRUB: touch / drag / wheel / keys / Hand Cam
  SCRUB --> INTRO: scrub end (Hand Cam off) or fullOpen (Hand Cam on)
  INTRO --> SWITCHING: mode button
  LOOP --> SWITCHING: mode button
  SCRUB --> SWITCHING: mode button
  SWITCHING --> INTRO: 280ms cross-fade complete (or SCRUB if Hand Cam on)
```

- **`LOADING`**: Waits for first 15 frames (or complete intro) before starting playback.
- **`INTRO`**: Advances `S.t` at `S.speed` (`0.5x`, `1.0x`, `1.5x`, `2.0x`), clamping to `(intro.avail - 1) / FPS` if download lags.
- **`LOOP`**: Advances `S.tt` in `tail` (wrapping `[LOOP_START=3.0s, end]`), warming the wrap-around frames `start .. start+5` 0.6s before the seam.
- **`SCRUB`**: Moves `S.t` toward `S.scrubTarget` at `S.scrubRate` (`Infinity` for direct pointer/wheel, `HAND_MAX_SPEED = 6` for Hand Cam).
- **`SWITCHING`**: Cross-fades `uMix` from `0` to `1` over `CROSSFADE_MS = 280` ms using a prefetched or freshly started `Deck`.

### 3.3 WebGL Quad Compositor (`Gfx` in `src/main.js`)
- Single full-screen triangle (`[-1,-1, 3,-1, -1,3]`) WebGL context with `{ antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true }`.
- DPR capped at `Math.min(devicePixelRatio || 1, 2.5)`.
- Skips `texImage2D` upload when `last[slot] === bmp` and skips `drawArrays` when neither texture nor `uMix` changed.
- `coverUv()` computes aspect-preserving cover crop with per-mode/per-aspect `zoom` from `static/js/modes/registry.js` (`tulip`: `1.0`; `rose`: `0.80` landscape, `0.88` portrait).
- Adaptive quality (`checkAdaptiveQuality()`): Monitors 500 ms windows of `stat.ticks` / `stat.miss`. If `TIER === 'hd'` and decode-miss stays `> 3%` for `2000 ms`, downgrades `TIER` to `'sd'` and rebuilds the active `Deck` mid-session.

---

## 4. Off-Main-Thread Hand Control & Signal Pipeline

```mermaid
sequenceDiagram
  participant Cam as webcamVideo (320x240 @ 30fps)
  participant Main as Main Thread (src/main.js)
  participant Worker as Web Worker (src/hand.worker.js)

  Cam->>Main: new video.currentTime in rAF
  alt workerReady && !hand.busy
    Main->>Main: createImageBitmap(webcamVideo)
    Main->>Worker: postMessage({ type: 'frame', bitmap, ts }, [bitmap])
    Worker->>Worker: HandLandmarker.detectForVideo(bitmap, ts)
    Worker->>Worker: bitmap.close()
    Worker->>Main: postMessage({ type: 'result', landmarks, confidence, infMs })
  end
  Main->>Main: Gate -> Calibrate -> OneEuroFilter -> DeadZone -> Velocity
  Main->>Main: Tick (60fps): 50ms Predict + 300ms Dropout + Spring -> Scrub / Alive Loop
```

### 4.1 Worker & Fallback (`src/hand.worker.js`, `src/main.js`)
- **Primary path**: `HandLandmarker` (`@mediapipe/tasks-vision`, `VIDEO` running mode, `numHands: 1`, `GPU` delegate with `CPU` fallback) using vendored WASM (`static/vendor/mediapipe/tasks-vision/wasm/`) and float16 model (`static/vendor/mediapipe/tasks-vision/hand_landmarker.task`).
- **Backpressure**: `hand.busy` enforces at most **1 frame in flight**; frames arriving while busy are dropped, never queued.
- **Fallback**: If worker creation or WASM init fails/times out (12s), `startHandTracking()` falls back to legacy main-thread `static/vendor/mediapipe/hands/hands.js` with adaptive `stride` (`2` if `infMs > 20`, `1` if `infMs < 11`).
- **PiP redraw throttling**: `handCanvas` (`160x120`) redraws at most every `66 ms` (~15 Hz) to avoid unnecessary 2D canvas blits.

### 4.2 Signal Conditioning Stages
1. **Confidence gating**: Ignores results with `confidence < 0.55`.
2. **Feature extraction**: Normalized pinch distance (`lm[4]` to `lm[8]` / `palmScale`) blended `0.62 / 0.38` with average fingertip spread (`lm[8,12,16,20]` from wrist `lm[0]`).
3. **3-second calibration**: Tracks `calMin` / `calMax` during the first `3000 ms` of Hand Cam; once `calMax - calMin >= 0.20`, rescales raw input to `[0, 1]`.
4. **One Euro Filter**: `BLOOM_FILTER = [2.6, 0.25, 1.0]` (`minCutoff`, `beta`, `dCutoff`).
5. **Dead zone**: Suppresses delta `< 0.015` (1.5%) to eliminate hand tremor.
6. **Velocity prediction**: Estimates smoothed velocity `hand.vel` and extrapolates `hand.val + hand.vel * min(0.05, dt)` between tracker updates so 60 fps rendering does not step at 15–30 Hz.
7. **Dropout handling**: Holds last value for `300 ms` on hand loss, then eases `hand.val` toward `bloomNormFor(introT())`.
8. **Spring & Alive Full-Bloom Loop**:
   - `stepSpring(bloomSpring, targetBloomNorm, dt, SPRING_K=240, SPRING_C=28)`.
   - When `bloomSpring.val >= 0.93 && targetBloomNorm >= 0.90`, transitions `SCRUB` -> `INTRO` so the animation continues playing through falling petals, glowing buds, and into `LOOP`.
   - When `targetBloomNorm < 0.85`, returns from `INTRO`/`LOOP` to `SCRUB` at `bloomEnd` and smoothly closes the flower.

### 4.3 Moon Mode Hand Control (`src/main.js`, `src/modes/moon/MoonController.js`)
- **Fist detection**: Scale-invariant curl hysteresis (`CURL_ON = 1.22`, `CURL_OFF = 1.38`) over middle/ring/pinky tip-to-wrist ratios; rigid 5-point palm centroid smoothed by `OneEuroFilter` (`fMoonX`, `fMoonY`).
- **Safe Inner Edge Ring**: Center zone (`0.28..0.72` X/Y) performs 1:1 trackball drag; outer ring (`< 0.28` or `> 0.72`, peaking at `0.14` / `0.86` well inside webcam FOV) drives continuous 360° `edgeX`/`edgeY` spin in all 8 directions/corners with PiP edge glow and `450 ms` border-flicker grace.
- **Relative Pinch-to-Zoom**: `260 ms` cooldown after fist release locks `zoomAnchor` to current open-hand thumb–index distance; spreading/pinching (`0.035` deadzone, floor/ceiling ratchet) adjusts zoom `1.0x–2.4x` without open-palm release spikes.

---

## 5. Hosting, Caching & Security Headers (`_headers`, `netlify.toml`)

- **CSP (`_headers`)**: Allows `'self'`, `'wasm-unsafe-eval'` in `script-src`, and `worker-src 'self' blob:` for the Vite module worker + MediaPipe WASM.
- **Immutable assets**: `/static/dist/*`, `/static/vendor/*`, and `/media/*` (including `/media/frames/*`) are served with `Cache-Control: public, max-age=31536000, immutable`.
- **Dynamic shells**: `/`, `/index.html`, and `/data/*` are served with `no-cache, no-store, must-revalidate, max-age=0` so new deploys pick up updated hashed bundles immediately.
- **Range requests**: `/media/*` advertises `Accept-Ranges: bytes` for incremental `.pack` streaming and resume.
