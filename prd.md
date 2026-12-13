# Product Requirements Document (PRD): Blue Tulip 3D Botanical Animation & Gesture Web App

**Project Title:** Blue Tulip 3D Botanical Animation (*Tulipa*, Stylized Sapphire Cultivar)  
**Repository:** `d:\flower2_python-main`  
**Target Audience:** AI Developer Agents, Botanical Visualizers, Interactive Web Engineers  
**Document Status:** Complete / Production Specification (v2.4.0)  
**Version:** 2.4.0  

---

## 1. Executive Summary & Vision

The **Blue Tulip 3D Botanical Animation** project is a hybrid computational graphics system combining:
1. **Offline Procedural 3D Botanical Rendering Engine (`Python / NumPy / OpenCV / FFmpeg`)**:
   - Generates high-fidelity, mathematically authentic 3D blooming sequences of Blue Tulips (*Tulipa*, stylized sapphire-blue cultivar) on a light ivory studio backdrop.
   - Simulates 14 caulescent stems + 18 coaxial peduncle necks with receptacle domes, and 29 broad glaucous leaves with V-crease & S-curves via cubic Bézier splines & Bishop transport frames.
   - Models 18 flower heads (15 open layered blooms + 3 closed 6-tepal imbricate buds) with explicit receptacle `R` and axis `A` attachment planning and camera-facing hero flower (`dir=[0.08, 0.22, 0.97]`, scale `1.28`).
   - Anatomically layered flowers: 9 tepals per open flower (3 outer + 3 inner + 3 smaller ruffled petaloids) pre-solved at $K=14$ opening poses (`P_states`) for length-preserving unfolding without vertex-lerp shrinkage, 6 golden bilobed anthers with orange-gold pollen beads, golden filaments, and central slimmer 3-lobed pistil (`#CFE8C8`).
   - Two-sided sapphire pigment (`tepal_colors()`: royal/cobalt body, azure/cyan ridges, indigo folds, pale translucent rim, fine striations, warm basal glow on inner side) with azure-leaning `PETAL_SSS_TINT`, 0.55px quad seam expansion, growth wavefront glow, soft cast bouquet shadow, golden pollen shimmer, and subtle highlight bloom.
2. **Interactive Zero-Lag Web Showcase (`WebGL Quad / WebP Frame Packs / MediaPipe Worker`)**:
   - Fullscreen responsive viewport with multi-aspect switching (`landscape` vs `portrait`) and quality tiers (`sd`: 960px q74, `hd`: 1920px q92 native) via `scripts/build_frames.py`, plus adaptive mid-session `hd` -> `sd` fallback when `decode-miss > 3%` for 2s.
   - Concatenated WebP `.pack` files with byte-offset index (`build/frames_index.json`), streamed via HTTP Range requests and decoded on demand into a windowed `ImageBitmap` cache (`src/framepack.js`).
   - Multi-mode support (`tulip`, `rose`, and real-time WebGL2 `moon`) with 280 ms cross-fade, looped background audio (enabled by default unless muted), and endless tail-loop playback (`LOOP_START = 3.0s`).
   - Dual-mode gesture control: Touch/pointer pinch & drag + off-main-thread Web Worker `HandLandmarker` (`src/hand.worker.js`, legacy `hands.js` fallback) with 3s min/max calibration, confidence gating, 1.5% dead zone, 50ms velocity prediction, 300ms dropout hold, **One Euro Filter** (`BLOOM_FILTER = [2.6, 0.25, 1.0]`), damped spring physics (`SPRING_K = 240`, `SPRING_C = 28`, `HAND_MAX_SPEED = 6`), alive full-bloom transition into `INTRO` -> `LOOP`, and Moon mode Safe Inner Edge Ring 360° spin + relative pinch-to-zoom.

---

## 2. Core Architecture & System Topology

```mermaid
graph TD
    subgraph Python Backend & Frame-Pack Pipeline
        A[generate_tulip_animation.py / generate_rose_animation] -->|Math & Spline Geometry| B[3D Botanical Mesh Generator]
        B -->|OpenCV + FFmpeg| C[All-Intra Master & Tail MP4s]
        C -->|scripts/build_frames.py| D[WebP .pack files + build/frames_index.json]
        E[scripts/export_site.py] -->|Frozen-Flask + Vite dist| F[Static site/ Output]
    end

    subgraph Client-Side Interactive Engine
        F --> G[src/main.js WebGL Quad Player]
        G -->|Aspect & Tier Selection| H[src/framepack.js Deck & Clip]
        H -->|HTTP Range + ImageBitmap Cache| I[WebGL Texture Quad]
        G -->|Touch Pinch / Drag / Wheel / Keys| J[Scrub & Transport State Machine]
        G -->|MediaPipe Hands Webcam| K[One Euro Filter + Spring Physics]
        K --> J
        J --> I
    end
```

---

## 3. Component Breakdown & Functional Specifications

### 3.1 Procedural 3D Botanical Renderer (`generate_tulip_animation.py`)

- **File Path:** [generate_tulip_animation.py](file:///d:/flower2_python-main/generate_tulip_animation.py)
- **Primary Modules & Mathematics:**
  - **Cluster & Attachment Architecture:** 14 caulescent Bézier stems using Bishop transport frames. Every head has an explicit receptacle point `R` and axis `A` in `build_tulip_scene()`. Terminal stems are retargeted (`p3` re-aimed, chord `0.19` for flowers / `0.14` for buds) so stem + coaxial peduncle neck (`generate_tulip_stem(..., cap_radius, cap_len)`) land on `R` with a receptacle dome inside the tepals. Branch flowers sprout necks from parent stem nodes.
  - **Growth Sync (v2.4.0):** Terminal neck starts at `parent.surf_t1 - 0.10`; branch neck at `parent.surf_t1 - 0.50`; neck duration `0.95s`; head start = `max(head_t0_min, neck_t0 + neck_dur - 0.10)`. Consequently, accent bud on stem 7 starts ~0.5s later than v2.3.
  - **Foliage (Leaves):** 29 broad glaucous leaves with central V-crease, S-curves, tip curls, and glaucous sheen Fresnel (`#2A5C3C` to `#86B467` with blue-white powder bloom).
  - **Flower Heads (18 Total):**
    - 15 open layered blooms + 3 closed 6-tepal imbricate buds (old teardrop `generate_tulip_bud` removed; buds use `generate_tulip_tepal(..., max_openness=0.0)`).
    - Hero flower facing camera (`dir=[0.08, 0.22, 0.97]`, scale `1.28`).
    - 3-layer depth of field: `bg` (sigma `3.2`), `fg` (sigma `2.4`), and sharp `mid` specimens.
  - **Flower Anatomy:**
    - 9 tepals per open flower: 3 outer (`52x55`), 3 inner (`52x55`), 3 smaller ruffled petaloids (`30x33`). Midline solved by integrating bend angle `phi(U)` and pre-computed at $K=14$ opening poses (`P_states`), interpolated at render time.
    - Two-sided pigment (`tepal_colors()`): outer surface (cobalt/royal body, azure/cyan ridges, indigo folds, green basal flush, pale rim) and inner surface (indigo/cobalt/royal/azure/violet, midrib, warm basal glow, fine striations). `compute_lighting(..., sss_tint=PETAL_SSS_TINT)` gives azure-leaning edge translucency.
    - 6 golden bilobed anthers with orange-gold pollen beads (`3.6 * scale` px) on golden filaments (`r = 0.0060 * scale`, `length = 0.200 * scale`), plus slimmer central 3-lobed pistil (`length = 0.135 * scale`, `#CFE8C8`).
  - **Finishing & Quality Passes:**
    - 0.55px quad seam expansion (`q_x_exp`, `q_y_exp`) eliminating hairline render cracks.
    - Growth wavefront `rim_glow` and `wave_particles` along advancing surface edges.
    - Soft cast bouquet shadow on backdrop, 58 ambient dust motes, 12 delicate bokeh discs, golden pollen shimmer (`POLLEN_PER_FLOWER = 16`), 28 drifting two-sided sapphire tepals, and subtle highlight bloom (`> 226.0` subject highlights).
  - **Light Studio Backdrop:**
    - Configurable `--backdrop`: `ivory` (default: `(250, 244, 232)` center, `(221, 207, 187)` edge, `(206, 190, 168)` floor), `pearl`, or `champagne`, with light triangular dither (`+/- 0.5` LSB).
  - **Stage Mapping (0.0s - 30.0s):**
    - `Stage 1 (0.0s - 3.0s)`: Stem elongation and basal leaf unfurling.
    - `Stage 2 (3.0s - 6.0s)`: Coaxial peduncle neck & imbricate 6-tepal bud formation.
    - `Stage 3 (6.0s - 9.0s)`: 9-tepal goblet unfolding via `P_states` with two-sided pigment & azure SSS.
    - `Stage 4 (9.0s - 13.0s)`: Golden stamens & 3-lobed pistil visible; anthers dehisce with pollen shimmer.
    - `Stage 5 (13.0s - 30.0s)`: Full anthesis, orbital camera rotation, drifting two-sided sapphire tepals.
  - **FFmpeg Encoding:**
    - Arguments: `-c:v libx264 -preset medium -pix_fmt yuv420p -crf 18 -g 1 -bf 0 -movflags +faststart`.
    - 900 all-intra frames (I-frames) for zero-latency seeking in both orientations.

### 3.2 Frame-Pack Builder & Static Export (`scripts/build_frames.py`, `scripts/export_site.py`, `server.py`)

- **Frame-Pack Builder:** [scripts/build_frames.py](file:///d:/flower2_python-main/scripts/build_frames.py) reads `{mode}_{aspect}.mp4` and `{mode}_tail_{aspect}.mp4` (with `rose_landscape_preview.mp4` fallback), encodes WebP frames at `sd` (`960px`, quality `74`) and `hd` (`1920px`, quality `92`), writes content-hashed `.pack` files to `site/media/frames/<mode>/`, and writes byte offsets to `build/frames_index.json`.
- **Static Exporter:** [scripts/export_site.py](file:///d:/flower2_python-main/scripts/export_site.py) freezes `templates/index.html` and `/data/*.json` via Frozen-Flask, copies Vite output (`static/dist/`) and vendored MediaPipe assets (`static/vendor/`), and preserves `site/media/`.
- **Flask Local Server:** [server.py](file:///d:/flower2_python-main/server.py) serves templates, `/data/modes.json`, `/data/manifest/<mode>.json`, audio, and legacy MP4 range routes.

### 3.3 Interactive Client Engine (`src/main.js`, `src/hand.worker.js`, `src/framepack.js`, `templates/index.html`)

- **File Paths:** [src/main.js](file:///d:/flower2_python-main/src/main.js), [src/hand.worker.js](file:///d:/flower2_python-main/src/hand.worker.js), [src/framepack.js](file:///d:/flower2_python-main/src/framepack.js), [templates/index.html](file:///d:/flower2_python-main/templates/index.html).
- **Frame Streaming & Cache (`src/framepack.js`):**
  - `Clip` fetches `.pack` files incrementally (with HTTP `Range` resume), tracks complete frame boundaries (`avail`), and decodes frames via `createImageBitmap` (`MAX_INFLIGHT = 3`) into a memory-bounded LRU/distance cache (`140 MB` default, `90 MB` on `<= 2 GB` devices).
  - `Deck` coordinates sequential download of `intro` and `tail` clips so bandwidth is not split.
- **WebGL Quad Renderer (`src/main.js`):**
  - Single WebGL shader quad (`desynchronized: true`, DPR capped at `2.5`, uniforms `uMix`, `uZoomA`, `uZoomB`, `uImg`/`uA`/`uB`) drawing decoded `ImageBitmap` textures with cover-crop aspect math and 280 ms mode cross-fades.
  - Adaptive quality: downgrades `hd` -> `sd` mid-session if `decode-miss > 3%` for 2s.
  - Telemetry overlay via `?debug=1` (`tier`, `phase`, `tick fps`, `slow(>25ms)`, `decode-miss %`, `hand Hz`, `inf ms`, `stride`, `cache`, `dl`).
- **Off-Main-Thread Hand Tracking & Signal Pipeline (`src/hand.worker.js`, `src/main.js`):**
  - `HandLandmarker` (`@mediapipe/tasks-vision`, `VIDEO` mode, GPU with CPU fallback) runs in Web Worker on transferred `ImageBitmap` frames (1-frame-in-flight backpressure); falls back to legacy `hands.js` if worker/WASM fails.
  - Signal quality: confidence gating (`>= 0.55`), 3-second min/max calibration, `OneEuroFilter` (`BLOOM_FILTER = [2.6, 0.25, 1.0]`), `1.5%` dead zone, `50 ms` velocity prediction, `300 ms` dropout hold + ease, damped spring (`SPRING_K = 240`, `SPRING_C = 28`), `HAND_MAX_SPEED = 6`, 15 Hz PiP redraw throttle, and full-bloom transition (`>= 0.93`) into live `INTRO` -> `LOOP`.

---

## 4. Key Assets & Directory Structure

```text
d:\flower2_python-main\
├── generate_tulip_animation.py    # Procedural 3D tulip animation engine & CLI
├── generate_rose_animation (1).py # Procedural 3D rose animation engine & CLI
├── scripts/
│   ├── build_frames.py            # MP4 -> WebP .pack builder + build/frames_index.json
│   ├── build_media.py             # Legacy MP4 delivery transcoder + audio packaging
│   └── export_site.py             # Frozen-Flask static exporter to site/
├── src/
│   ├── main.js                    # WebGL quad player, state machine, signal pipeline, ?debug=1
│   ├── hand.worker.js             # Off-main-thread MediaPipe HandLandmarker worker
│   └── framepack.js               # Range-streaming WebP Clip & Deck decode cache
├── static/
│   ├── js/                        # Mode registry, manifest loader, Toast UI
│   └── vendor/mediapipe/          # Vendored Tasks Vision WASM + .task & legacy hands fallback
├── templates/
│   └── index.html                 # Single-page HTML shell
├── play.py                        # Desktop OpenCV video viewer
├── server.py                      # Flask HTTP server
├── verify_metrics.py              # Automated connectivity, encode contract, and stability checks
├── requirements.txt               # Python package dependencies
├── package.json                   # Node / Vite dependencies
├── architecture.md                # Detailed system & runtime architecture
├── README.md                      # End-user documentation and setup instructions
├── WORKFLOW.md                    # Detailed build, render, and deploy workflow
└── prd.md                         # Project Requirements Document (this document)
```

---

## 5. Acceptance Test Criteria & Metrics

> Note: Legacy dark-scene numeric luma/saturation targets from v2.3 do not apply to the v2.4.0 light ivory studio look and are not measured here.

| Metric | Target Specification | v2.4.0 Measurement |
| :--- | :--- | :--- |
| **All-Intra Frames** | 540 I-frames (`-g 1 -bf 0 -crf 18`), h264, `moov` < `mdat` | `tulip_landscape.mp4`: 540/540 I-frames (44.5 MB); `tulip_portrait.mp4`: 540/540 I-frames (45.2 MB) |
| **Temporal Stability** | Mean abs frame diff max $\le 1.5$ | Landscape: med 0.27, p99 0.94, max 1.07, max luma jump 0.99; Portrait: med 0.83, p99 1.30, max 1.31, max luma jump 0.93 |
| **Geometry Connectivity** | 18/18 heads, 18/18 necks, neck start < 0.01 from parent axis, 0 timing violations | 18/18 heads, 18/18 necks, max parent-axis offset `0.00130`, 0 timing violations |
| **Flower Anatomy** | 9 tepals (3 outer, 3 inner, 3 petaloid), 6 stamens, 1 pistil per open flower | Compliant |

---

## 6. CLI & Execution Reference

```bash
# 1. Install Dependencies
pip install -r requirements.txt
pip install opencv-python
npm ci

# 2. Build WebP Frame Packs, Vite Bundle & Static Site
python scripts/build_frames.py --tiers sd
npm run build
python scripts/export_site.py

# 3. Serve Static Site (with Range support)
npx serve site
# Access at printed URL, e.g. http://localhost:3000/?debug=1

# 4. Run Automated Connectivity, Encode & Stability Checks
python verify_metrics.py --videos

# 5. Render New Full Animation Sequence (Landscape & Portrait)
python generate_tulip_animation.py --aspect landscape --out tulip_landscape.mp4
python generate_tulip_animation.py --aspect portrait --out tulip_portrait.mp4

# 6. Export Keyframe Preview PNGs
python generate_tulip_animation.py --preview
```
