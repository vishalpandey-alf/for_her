# Endless Bloom — 3D Botanical & Lunar Observation App

Procedural 3D botanical animation system (`Python / NumPy / OpenCV / FFmpeg`) paired with an interactive WebP frame-pack WebGL player (`src/main.js` + `src/framepack.js`) and real-time WebGL2 Moon mode (`src/modes/moon/`), featuring touch/mouse scrubbing, looped audio, mode switching (`tulip` / `rose` / `moon`), and MediaPipe Hand Cam control.

## Project Structure

```text
flower2_python-main/
├── generate_tulip_animation.py       # Tulip master & tail MP4 renderer
├── generate_rose_animation (1).py    # Rose master & tail MP4 renderer
├── scripts/
│   ├── build_frames.py               # MP4 -> WebP .pack builder + build/frames_index.json
│   ├── build_media.py                # Legacy MP4 delivery transcoder + audio packaging
│   └── export_site.py                # Frozen-Flask static export to site/
├── src/
│   ├── main.js                       # WebGL quad player, state machine, signal pipeline, ?debug=1 HUD
│   ├── hand.worker.js                # Off-main-thread MediaPipe Tasks Vision HandLandmarker worker
│   ├── framepack.js                  # Range-streaming WebP Clip & Deck decode cache
│   └── modes/moon/                   # Real-time WebGL2 Moon renderer, controller & shaders
├── tests/
│   ├── moon_controller.test.mjs      # Unit tests for MoonController (15 tests)
│   └── e2e/                          # Playwright E2E suite against exported site/
├── static/
│   ├── js/modes/                     # Mode registry & manifest loader
│   ├── js/ui/                        # Toast UI
│   └── vendor/mediapipe/             # Vendored Tasks Vision WASM + hand_landmarker.task & legacy hands fallback
├── templates/
│   └── index.html                    # HTML shell
├── server.py                         # Flask local server & JSON APIs
├── play.py                           # Desktop OpenCV preview player
├── verify_metrics.py                 # Geometry & video QA checks
├── netlify.toml                      # Netlify build configuration
├── _headers / _redirects             # Static hosting headers & API aliases
├── prd.md                            # Product Requirements Document
├── architecture.md                   # Detailed system & runtime architecture
├── WORKFLOW.md                       # End-to-end render, pack, build & deploy workflow
└── README.md
```

## Animation Modes

- **Blue Tulip (`tulip`)**: 18 flower heads (15 open layered blooms + 3 closed 6-tepal buds), 14 caulescent stems, 29 glaucous leaves, 30.0s intro + seamless tail loop.
- **Red Rose (`rose`)**: 3D red rose bouquet with satin ribbon and dew drops, 18.0s intro + seamless tail loop.

## Requirements

- Python 3.10+ (`numpy`, `opencv-python`, `flask`, `Flask-Frozen`)
- Node.js 20+ (`vite`)
- FFmpeg (bundled `ffmpeg.exe` or system PATH)

Install dependencies:

```bash
pip install -r requirements.txt
pip install opencv-python
npm ci
```

## How to Run

### 1. Build WebP Frame Packs & Static Site

`build/frames_index.json` must exist before `npm run build` because `src/main.js` imports it:

```bash
python scripts/build_frames.py --tiers sd   # or omit --tiers for hd,sd
npm run build
python scripts/export_site.py
```

Serve the static `site/` output with HTTP Range support:

```bash
npx serve site
```

Open the printed URL (e.g. `http://localhost:3000`). Useful query params:
- `?debug=1` — live telemetry overlay (`tier`, `phase`, `tick fps`, `slow(>25ms)`, `decode-miss %`, `hand Hz`, `inf ms`, `stride`, `cache`, `dl`)
- `?tier=sd` or `?tier=hd` — force pack tier (`sd`: 960px q74, `hd`: 1920px q92 native)
- `?mode=tulip` or `?mode=rose` — initial flower mode

### 2. Controls

- **Drag / Two-finger pinch / Mouse wheel**: Scrub bloom timeline
- **Arrow Left / Arrow Right**: Seek `-0.5s` / `+0.5s`
- **Space / `R` / Restart button**: Restart intro
- **`1` / `2` / Speed button**: Cycle `0.5x`, `1.0x`, `1.5x`, `2.0x`
- **Hand Cam**: Off-main-thread Web Worker `HandLandmarker` (with legacy `hands.js` fallback), 3s calibration, 1.5% dead zone, 50ms velocity prediction, 300ms dropout hold, One Euro Filter + damped spring physics, and continuous alive loop at full bloom
- **Mode button**: 280ms cross-fade between Tulip and Rose
- **Sound button**: Toggle looped background audio

### 3. Render Master MP4s & Verify

```bash
# Render 1920x1080 landscape / 1080x1920 portrait tulip MP4s:
python generate_tulip_animation.py --aspect landscape --out tulip_landscape.mp4
python generate_tulip_animation.py --aspect portrait --out tulip_portrait.mp4

# Desktop viewer:
python play.py

# Verify geometry connectivity, encode contract, and temporal stability:
python verify_metrics.py --videos
```

### 4. Moon Mode (Real-Time WebGL2)

- **Cycle**: `tulip` → `rose` → `moon` → `tulip`
- **Hand Control**:
  - **Close Fist & Move**: 1:1 360° trackball rotation inside the center safe zone (`0.28–0.72` X/Y); holding a fist in the **Safe Inner Edge Ring** (`< 0.28` or `> 0.72`, peaking by `0.14` / `0.86` inside webcam FOV) drives continuous 360° spin on sides, top, bottom, and corners with PiP edge glow feedback.
  - **Open Hand to Release**: Smooth 2D trackball inertia (`260 ms` cooldown prevents accidental zoom).
  - **Pinch Fingers**: Relative pinch-to-zoom (`1.0x–2.4x`) with `0.035` deadzone and floor/ceiling ratchet.
- **Audio**: Looped per-mode background music (`tulip`, `rose`, `moon`) is enabled by default unless muted via the **Sound** button.
- **Assets**: `python scripts/build_moon_assets.py --assets moon/assets` (procedural star field fallback when `stars.csv` is absent)
- **Credits**: Moon colour and elevation data courtesy of NASA/GSFC Scientific Visualization Studio and the LRO LROC/LOLA teams (public domain).
