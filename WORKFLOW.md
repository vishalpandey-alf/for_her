# Flower Animation Workflow

**Last verified:** 2026-12-02; Windows 11; Python 3.13.1; Node 22.13.0; bundled FFmpeg 9.0.2-essentials_build.

## Table of contents

- [One-page overview](#one-page-overview)
- [Glossary](#glossary)
- [Repository map](#repository-map)
- [Setup](#setup)
- [Workflow A: Render the animation](#workflow-a-render-the-animation)
- [Workflow B: Package media](#workflow-b-package-media)
- [Workflow C: Build and run the web app](#workflow-c-build-and-run-the-web-app)
- [Workflow D: Deploy to Netlify](#workflow-d-deploy-to-netlify)
- [How the player works](#how-the-player-works)
- [Day-to-day task recipes](#day-to-day-task-recipes)
- [Testing and quality](#testing-and-quality)
- [Troubleshooting](#troubleshooting)
- [Known gaps and decisions log](#known-gaps-and-decisions-log)
- [Workflow change log](#workflow-change-log)
- [Maintenance](#maintenance)

## One-page overview

This project procedurally renders 3D botanical flower animations, then plays them in a browser with mode switching, scrubbing, audio, and optional Hand Cam.

The three steps are:

1. Render offline: Python creates PNG frames and encodes MP4 files.
2. Package media: FFmpeg makes delivery renditions and writes a hashed manifest.
3. Serve a static web player: Flask, Vite, and Frozen-Flask create the local app or `site/`.

### Big picture

```mermaid
flowchart LR
  A[Render machine] --> B[MP4 masters and tails]
  B --> C[build/media delivery files]
  C --> D[Netlify site and media]
  D --> E[Browser player]
  E --> F[Touch, keyboard, wheel, and Hand Cam]
```

This diagram means that offline Python rendering produces media, packaging creates deployable versions, Netlify hosts the static player, and the browser turns inputs into playback actions.

### What runs where

| Place | Runs now | Main result |
|---|---|---|
| Build machine | Python generators, FFmpeg, `build_frames.py`, Vite, Flask export | MP4 files, `.pack` files, `build/`, `static/dist/`, `site/` |
| Netlify | `pip install`, `npm ci`, Vite build, static export | Published `site/` |
| User browser | JavaScript, WebGL quad (`src/main.js`), `Clip`/`Deck` (`src/framepack.js`), Web Worker `HandLandmarker` (`src/hand.worker.js`) | Composited WebP frames and controls |

### Current status

- Works: tulip and rose intro renders, tulip and rose tails, Flask server, Vite bundle, media packaging, static export, Netlify configuration.
- Works: bundling of tulip and rose audio, hashed media names, and static manifest generation.
- In progress or environment-dependent: real mobile-device testing, CDN hosting, and a measured full-clip render budget.
- Planned: CI documentation linting and a complete fresh-clone automation.
- No committed generated media is required. Media, frame folders, `build/`, `site/`, `static/dist/`, and `.env` are excluded by [.gitignore](.gitignore).

## Glossary

Alphabetical terms used in this document:

- **All-intra:** An encode where each frame is an independently usable keyframe. The master tulip and rose renders use `-g 1 -bf 0`.
- **Bridge:** The beginning of a tail clip that moves from the intro or post-bloom scene into the repeating loop.
- **Chunk:** A group of render frames that is encoded or written together. The renderers also save individual frames for resume.
- **Compositor:** The WebGL quad shader (`src/main.js`) that mixes one or two `ImageBitmap` textures (`uImg0`, `uImg1`) and draws them on `<canvas id="tulipWebgl">`.
- **Content hash:** A short SHA-256-derived identifier used to create a cache-safe media or `.pack` filename. The app currently uses 12 characters.
- **Deck / Clip:** Classes in `src/framepack.js` that stream `.pack` files over HTTP Range requests and maintain a windowed `ImageBitmap` decode cache.
- **Endless Bloom:** The mode in which the tail clip repeats after the intro instead of stopping.
- **GOP:** A group of pictures between keyframes. A GOP length of 1 means one keyframe per frame.
- **Hand Cam:** Optional MediaPipe Hands camera control that converts detected hand position and pinch state into bloom scrubbing.
- **Intro:** The full-length opening animation before the repeated tail.
- **Keyframe:** A video frame that can be decoded without relying on earlier frames.
- **Loop:** The repeating periodic section at the end of a tail clip.
- **MAD:** Mean absolute difference. It compares corresponding image pixels across frames to measure motion or seam discontinuity.
- **Manifest:** JSON describing available modes and the filenames or URLs of intro, tail, and audio files.
- **Master:** A source MP4 produced by a Python generator, with high seekability and a contract suitable for testing.
- **Mode:** A flower choice. The current registry contains `tulip` and `rose`.
- **PlaybackController:** The JavaScript class that owns playback state and one point of media seeking.
- **QA gate:** An automatic pass/fail check that rejects an unsafe render.
- **Range request (206):** A byte-range HTTP request used to seek or download part of a video. The server advertises `Accept-Ranges: bytes`.
- **Rendition:** A transcoded delivery version. It is smaller or differently keyframe-spaced than the master.
- **Seam:** The boundary where a loop stops and starts again.
- **Tail:** The bridge plus loop MP4 used for continuous playback.
- **uMix:** A shader uniform that mixes texture A and texture B. `0` selects A; `1` selects B.
- **uZoom:** A shader uniform that changes cover-crop zoom for tulip or rose framing.
- **VideoTexture:** A Three.js texture updated from an HTML `<video>` element.
- **VideoPool:** A four-element cap on browser video elements used for intro, tail, switching, and standby playback.
- **Wrap:** Moving from the end of the loop back to its first periodic frame.

## Repository map

```text
.
├── generate_tulip_animation.py       source; tulip master and tail renderer
├── generate_rose_animation (1).py    source; rose master and tail renderer
├── server.py                         source; Flask local server and JSON APIs
├── templates/index.html              source; HTML shell
├── src/main.js                       source; WebGL frame-pack player, signal pipeline, ?debug=1 HUD
├── src/hand.worker.js                source; off-main-thread MediaPipe HandLandmarker Web Worker
├── src/framepack.js                  source; Range-streaming WebP Clip and Deck decode cache
├── static/js/modes/                  source; mode registry and manifest loader
├── static/vendor/mediapipe/          source assets; vendored Tasks Vision WASM + .task and legacy hands fallback
├── scripts/build_frames.py           source; MP4 -> WebP .pack builder and frames_index.json
├── scripts/build_media.py            source; legacy MP4 transcode and audio manifest generation
├── scripts/export_site.py            source; Frozen-Flask static export
├── vite.config.js                    source; Vite bundle configuration
├── package.json                      source; Node scripts and dependencies
├── requirements.txt                  source; Python dependencies
├── netlify.toml                      source; Netlify build configuration
├── _headers                          source; deployed HTTP headers
├── _redirects                        source; API redirect aliases
├── verify_metrics.py                 source; tulip connectivity and video checks
├── ffmpeg.exe                        generated/dependency binary; gitignored
├── .env                              local configuration; must not be committed
├── build/                            generated; gitignored
├── site/                             generated/deployed export; gitignored
├── static/dist/                      generated Vite output; gitignored
├── *_frames_*/                       generated PNG frame folders; gitignored
└── *.mp4                             generated masters, tails, and previews; gitignored
```

Never commit `.env`, credentials, FFmpeg binaries, MP4 files, PNG frames, `build/`, `site/`, or `static/dist/`.

## Setup

### Prerequisites

| Tool or package | Required version or status | How the repo uses it |
|---|---|---|
| Windows 11 or macOS/Linux | Windows commands are primary | Shell syntax differs on Windows |
| Python | 3.13.1 verified locally; README says 3.10+; Netlify uses 3.12 | Generators and Flask |
| Node.js | 22.13.0 verified locally; Netlify uses 20 | Vite |
| FFmpeg | 9.0.2 verified locally; repository also has `ffmpeg.exe` | Frame encoding and probing |
| NumPy | 2.5.3 measured | Array and 3D math |
| OpenCV | 4.11.0.86 measured | Frame writes and verification |
| Flask | 3.1.0 measured | Local server and APIs |
| Frozen-Flask | 1.0.2 measured | Static export |
| imageio-ffmpeg | 0.8.1 measured | FFmpeg fallback |

> **Warning:** Do not use a personal absolute path in committed documentation or configuration.

### First-time install

Run these commands from the repository root.

Windows:

```powershell
py -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
npm ci
```

macOS/Linux:

```bash
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install --upgrade pip
python3 -m pip install -r requirements.txt
npm ci
```

You should see package installation complete without missing-module errors.

### Smoke-test both generators

Tulip:

```bash
python generate_tulip_animation.py --selftest
```

Verified output:

```text
Tulip self-test: 319 elements, 15 flowers, 0 failures
```

Rose:

```bash
python "generate_rose_animation (1).py" --selftest
```

Verified output:

```text
Connectivity self-test: 18/18 heads fully attached and growth-synced
```

The rose script's own parser and test describe the required 18-head result. It was run successfully on 2026-12-02.

### Start the dev server

```bash
python server.py
```

You should see a message containing `http://localhost:5000`.

Verify the modes API:

```bash
curl.exe -sS http://localhost:5000/data/modes.json
```

On macOS/Linux, replace `curl.exe` with `curl`.

Verified result: HTTP 200 and JSON containing `tulip` and `rose`.

Open `http://localhost:5000`.

### Setup fixes

| Symptom | Cause | Fix |
|---|---|---|
| `ffmpeg` is not recognized | FFmpeg is not on `PATH` | Use `ffmpeg.exe` at the repo root, or add FFmpeg to `PATH` |
| Wrong Python packages | Another interpreter is active | Run `python -m pip install -r requirements.txt` |
| `ModuleNotFoundError: cv2` | OpenCV package missing | Run `python -m pip install opencv-python` |
| `ModuleNotFoundError: flask` | Flask missing | Run `python -m pip install flask` |
| `npm` cannot find Vite | Dependencies not installed | Run `npm ci` |

## Workflow A: Render the animation

> **Purpose:** Create source MP4 intros or tail clips from procedural Python geometry.  
> **When to run:** After changing geometry, timing, framing, or tails.  
> **Time and disk needed:** 30-frame smoke: 51.2 seconds and 0.88 MB; full renders are `[not run]` and are estimates until measured on the target machine.

### Render pipeline

```mermaid
flowchart TD
  A[Parameters and aspect] --> B[Render PNG frames in memory or workers]
  B --> C[Encode chunk or full MP4]
  C --> D{QA passed?}
  D -->|yes| E[Final deliverable]
  D -->|no| F[Keep work frames and temp MP4]
  F --> G[Fix parameter or strategy]
  G --> B
```

This pipeline means that parameters become frames, FFmpeg encodes those frames, QA decides whether the result is usable, and QA failures retain work for diagnosis.

### Tulip exact commands

Both tulip render commands use 30 FPS and 900 frames. Source: `DURATION = 30.0`, `FPS = 30`, and `TOTAL_FRAMES = 900` in `generate_tulip_animation.py`.

Tulip intro, landscape:

```bash
python generate_tulip_animation.py --aspect landscape --out tulip_landscape.mp4
```

Tulip intro, portrait:

```bash
python generate_tulip_animation.py --aspect portrait --out tulip_portrait.mp4
```

Expected: 1920x1080 or 1080x1920; 30 FPS; 900 frames; 30.0 seconds; an all-intra H.264 MP4.

Tulip tail, landscape:

```bash
python generate_tulip_animation.py --aspect landscape --tail --bridge 3.0 --loop 16.0 --petal-strategy s2 --out tulip_tail_landscape.mp4
```

Tulip tail, portrait:

```bash
python generate_tulip_animation.py --aspect portrait --tail --bridge 3.0 --loop 16.0 --petal-strategy s2 --out tulip_tail_portrait.mp4
```

Expected: 570 frames at 30 FPS, from `3.0 + 16.0 = 19.0` seconds.

### Rose exact commands

Rose source constants are 18.0 seconds, 30 FPS, and 540 frames. Source: `generate_rose_animation (1).py`.

Rose intro, portrait:

```bash
python "generate_rose_animation (1).py" --aspect portrait --out rose_portrait.mp4
```

Rose intro, landscape:

```bash
python "generate_rose_animation (1).py" --aspect landscape --out rose_landscape.mp4
```

Rose tail, portrait:

```bash
python "generate_rose_animation (1).py" --aspect portrait --tail --bridge 3.0 --loop 16.0 --petal-strategy s1 --out rose_tail_portrait.mp4
```

Rose tail, landscape:

```bash
python "generate_rose_animation (1).py" --aspect landscape --tail --bridge 3.0 --loop 16.0 --petal-strategy s1 --out rose_tail_landscape.mp4
```

Expected: intros are 540 frames and 18.0 seconds; tails are 570 frames and 19.0 seconds.

### Optional preview and short render

Tulip preview frames:

```bash
python generate_tulip_animation.py --aspect portrait --preview
```

Rose preview frames:

```bash
python "generate_rose_animation (1).py" --aspect portrait --preview --at 0,4,8,12,18
```

Thirty-frame tulip smoke render, verified:

```bash
python generate_tulip_animation.py --aspect landscape --frames 30 --out workflow_smoke.mp4
```

Verified on 2026-12-02: 30 frames, 51.2 seconds, 0.88 MB. It should print progress and `Render complete`.

> **Tip:** Remove `workflow_smoke.mp4` after testing. It is ignored and must not be published.

### Resume and clean rerender

Tulip renders frames through a multiprocessing pool. Existing PNG files are not an explicitly resumable tulip full-render sidecar system in the current source. The tulip tail renderer looks in a frame folder and skips missing names only within that tail folder.

Rose full and tail renders use named PNG files and skip existing files. The rose full renderer:

- Uses `<output>_frames_<width>x<height>/`.
- Writes each frame to a temporary PNG name before atomic rename.
- Skips PNG names already present.
- Uses `ROSE_KEEP_FRAMES=0` to delete the frame folder after success or failure; its default is keep.

To resume a rose render, rerun the same command with the same output name and aspect:

```bash
python "generate_rose_animation (1).py" --aspect portrait --out rose_portrait.mp4
```

To force a clean rose rerender, delete only the resolved frame folder:

```powershell
Remove-Item -Recurse -Force rose_portrait_frames_1080x1920
```

On macOS/Linux:

```bash
rm -rf rose_portrait_frames_1080x1920
```

> **Warning:** Verify the exact frame-folder name before deleting it. Do not use recursive deletion on the repository root.

The tulip tail function defaults to keeping work frames. Rose work frames default to keeping unless `ROSE_KEEP_FRAMES=0`.

### QA gates

| Gate | What it measures | Threshold | Failure | Action |
|---|---|---|---|---|
| Join gate | Mean bridge difference at the bridge-to-loop boundary | Source check; code prints pass/fail | `gate_join` is false | Inspect bridge and loop boundaries; change bridge or petal timing |
| Wrap gate | MAD from first loop frame to last loop frame | `mad_wrap <= 1.3 * median_loop_mad` | A large loop wrap difference | Change periodic motion or strategy; render again |
| Spike gate | Maximum tail MAD | `max_tail_mad <= 2.0` | Sudden visual jump | Find the first failing frame and inspect its geometry |
| Encode contract | H.264, 30 FPS, frame count, dimensions, faststart | Source or generated contract | Missing codec, FPS, frame count, or atom order | Re-run FFmpeg or rebuild the master |

The join and wrap values are defined in both tail renderers. Source: `generate_tulip_animation.py` and `generate_rose_animation (1).py`.

Portrait petal teleport worked example:

1. Render the affected portrait tail.
2. Read `QA` for `median_loop_mad`, `wrap_mad`, and `max_tail_mad`.
3. If `wrap_mad` exceeds `1.3 * median_loop_mad`, the loop boundary has a visible discontinuity.
4. Try `--petal-strategy s1` or `--petal-strategy s2` as supported by the flower script.
5. Rerun the tail and require `QA [PASS]`.

This example is the current repository behavior. It does not claim a measured portrait result from the spec.

### Disk and time budget

| Asset | Measured or source | Time | Disk |
|---|---|---|---|
| 30 tulip frames | 2026-12-02 local run | 51.2 s | 0.88 MB |
| Tulip master landscape | existing file, measured | `[not run]` full render | 51.71 MB |
| Tulip master portrait | existing file, measured | `[not run]` full render | 81.15 MB |
| Rose master portrait | existing file, measured | `[not run]` full render | 54.56 MB |
| Tulip tail landscape | existing file, measured | `[not run]` full render | 9.61 MB |
| Tulip tail portrait | existing file, measured | `[not run]` full render | 16.50 MB |
| Full tulip frame folder | estimate; PNG count equals up to 900 | `[not run]` | estimate, not measured |

> **Warning:** Frame folders can use substantially more disk than the MP4. Delete only the specific folder after the final MP4 passes QA.

## Workflow B: Package media

> **Purpose:** Convert masters into browser-safe delivery renditions and create a content-addressed manifest.  
> **When to run:** After new masters pass QA.  
> **Time and disk needed:** The verified packaging run took less than 2 minutes after source assets were present and produced 129.16 MB in `site/media/` and `build/media/`.

### Master versus delivery

The master is a source MP4 with all-intra encoding, H.264, yuv420p, CRF 18, `-g 1`, and `-bf 0` where generated. `build_media.py` writes separate delivery renditions:

| Rendition | Intro setting | Tail setting | Why |
|---|---|---|---|
| Master | `-g 1 -bf 0 -crf 18` | `-g 1 -bf 0 -crf 18` | Maximum frame seeking and source quality |
| Delivery intro | `-g 2 -bf 0 -crf 23` | not used | Smaller scrubbing representation |
| Delivery tail | not used | `-g 30 -bf 0 -crf 22`, forced keyframe at 3.0 s | Smaller loop file with a keyframe at bridge end |

All delivery renditions use H.264 High profile, level 4.2, yuv420p, `+faststart`, and no audio. Audio is transcoded separately to MP3 at 160 kb/s.

The repository's master intro and tail commands use all-intra `-g 1`; there is no current `-g 10` delivery mode.

### Package command

```bash
python scripts/build_media.py
```

Verified output ends with:

```text
Delivery media complete: 129.16 MB total -> build\media_index.json
```

It writes:

- `build/media/<mode>/<kind>_<aspect>.mp4`
- `build/media/<mode>/audio.mp3`
- `site/media/<mode>/<hashed>.mp4`
- `site/media/<mode>/audio.<hash>.mp3`
- `build/media_index.json`

### Hashing and manifest

Every delivery file is copied to a filename containing the first 12 hexadecimal characters of its SHA-256 hash. The script combines audio and media hashes to build a 12-character mode version.

Current manifest shape:

```json
{
  "tulip": {
    "audio": "/media/tulip/audio.c33589d42cc5.mp3",
    "intro": {
      "landscape": "/media/tulip/intro_landscape.0e2cbe0dc064.mp4",
      "portrait": "/media/tulip/intro_portrait.e53e8b806aec.mp4"
    },
    "tail": {
      "landscape": "/media/tulip/tail_landscape.89b3a6c6d657.mp4",
      "portrait": "/media/tulip/tail_portrait.1becd901f3de.mp4"
    },
    "version": "mode-version-derived-from-hashes"
  }
}
```

The illustrative mode version placeholder is not a value from the verified manifest.

Field meanings:

- `intro.landscape` and `intro.portrait`: hashed MP4 URLs.
- `tail.landscape` and `tail.portrait`: hashed repeating tail URLs.
- `audio`: MP3 URL.
- `version`: 12-character hash of all mode asset hashes.

At runtime, `/data/manifest/<mode>.json` combines `build/media_index.json` with loop duration and aspect URLs.

### Contract checks

For a delivery file:

```bash
ffprobe -v error -show_entries stream=codec_name,profile,pix_fmt,width,height,r_frame_rate -show_entries format=duration,size -of json site/media/tulip/intro_landscape.<hash>.mp4
```

Replace `<hash>` with a real hash from `build/media_index.json`.

The packaging script itself verifies:

- H.264 High profile;
- yuv420p;
- 30 FPS.

To verify MP4 faststart:

```bash
ffprobe -v trace site/media/tulip/intro_landscape.<hash>.mp4
```

Look for `moov` before `mdat`. A full contract check can use `verify_metrics.py --videos` for the tulip masters.

### Hygiene guard

`python scripts/export_site.py` fails if `site/` contains:

- any `.png`;
- any `.mp4` filename without at least two dots, which identifies an unhashed MP4.

It also refuses to export if `static/dist/` is missing.

## Workflow C: Build and run the web app

> **Purpose:** Produce the JavaScript player and frozen static site.  
> **When to run:** Before local preview or each Netlify deployment.  
> **Time and disk needed:** Vite build was 7.22 seconds locally. Static export was successful; final size is reported by `build_media.py`.

### Build path

```mermaid
flowchart LR
  A[Flask templates] --> D[Frozen-Flask]
  B[Vite src/main.js] --> C[static/dist bundle]
  C --> D
  E[build/media_index.json] --> D
  F[static/vendor MediaPipe] --> D
  D --> G[site static HTML JSON and assets]
```

This diagram means Flask supplies templates and JSON routes, Vite supplies the JavaScript bundle, packaging supplies hashed media, and Frozen-Flask freezes the result into `site/`.

### Local development

Start Flask:

```bash
python server.py
```

Start Vite separately when editing JavaScript:

```bash
npm run dev
```

Vite is configured to build `src/main.js` into `static/dist/`.

### Production build

`build/frames_index.json` must exist before `npm run build` because `src/main.js` imports it:

```bash
pip install opencv-python
npm ci
python scripts/build_frames.py --tiers sd   # or omit --tiers for hd,sd
npm run build
python scripts/export_site.py
```

The Vite build should end with a `static/dist/.vite/manifest.json` entry and a hashed JS bundle.

The export should print:

```text
Static site exported cleanly to <repo>\site
```

It does not freeze dynamic video routes by design. Frozen output preserves `site/media/` (including `site/media/frames/<mode>/*.pack`).

### Preview static output

```bash
npx serve site
```

Open the printed URL (e.g. `http://localhost:3000/?debug=1`). Note: `npx serve` supports HTTP `Range` requests required for incremental `.pack` streaming.

### Configuration

| Variable | Default | Effect |
|---|---|---|
| `ENDLESS_BLOOM` | false in server; Netlify true | Enables tail-loop playback |
| `ENABLE_ROSE` | true | Enables or disables rose mode |
| `DEFAULT_MODE` | tulip | Initial mode |
| `MEDIA_BASE_URL` | empty | Prefix for externally hosted media |
| `MEDIA_ROOT` | repository root | Alternate local media root |
| `USE_STATIC_MEDIA` | false locally; export sets true | Reads `build/media_index.json` |
| `ALLOWED_ORIGINS` | empty | Allows named origins for CORS |
| `PORT` | 5000 | Flask listen port |

`config.json` does not exist in the current repository. The runtime configuration is injected into the template as `appConfig` JSON.

The `?mode=` query is read by `src/main.js`. It accepts only `tulip` or `rose`; invalid values fall back to saved mode or `DEFAULT_MODE`.

### Deployed folder

Netlify publishes `site/`, including:

- `index.html`;
- `/data/modes.json`;
- `/data/manifest/tulip.json`;
- `/data/manifest/rose.json`;
- `static/dist/`;
- `static/vendor/`;
- `site/media/`;
- `_headers`;
- `_redirects`.

Do not deploy `build/`, frame folders, `.env`, source Python, or Git metadata.

## Workflow D: Deploy to Netlify

> **Purpose:** Publish the static player and media.  
> **When to run:** After a packaging and static-export smoke test.  
> **Time and disk needed:** Netlify build is measured only as configured below; network upload time depends on 129.16 MB or a subsequent media set.

### One-time setup

1. Create a Netlify site.
2. Connect the GitHub repository.
3. Set the build command to the command in `netlify.toml`.
4. Set the publish directory to `site`.
5. Set Python to 3.12 and Node to 20; these values are in `netlify.toml`.
6. Set `ENDLESS_BLOOM=true`, `ENABLE_ROSE=true`, and `DEFAULT_MODE=tulip`.
7. Add a custom domain only after preview verification.

Netlify reads:

```text
pip install -r requirements.txt
npm ci
npm run build
python scripts/export_site.py
```

Do not set secrets in `netlify.toml`.

### Normal release

```mermaid
sequenceDiagram
  participant B as Build machine
  participant M as Media host
  participant N as Netlify
  participant P as Preview or browser
  B->>B: Package masters
  B->>M: Upload hashed media
  B->>B: Publish manifest
  B->>N: Deploy site
  N->>P: Verify preview
  P->>N: Verify production
```

This sequence means media is uploaded before its manifest, and the site is deployed only after the player has a release URL to reference.

1. Render and pass QA.
2. Run `python scripts/build_media.py`.
3. Upload new hashed files to the media host before changing the manifest.
4. Publish `build/media_index.json`.
5. Run `npm run build` and `python scripts/export_site.py`.
6. Deploy a Netlify preview.
7. Verify manifest, media range requests, and mode switching.
8. Promote the preview or trigger production deploy.

### Rollback

Netlify:

1. Open Deploys.
2. Choose the last known-good deploy.
3. Publish or restore that deploy.
4. Do not roll back the manifest to a release whose media has already been removed.

Media:

- Keep the prior 12-character-hashed files and manifest entry until one release cycle has passed.
- Restore the prior manifest entry and deploy again.

### Netlify files

#### `netlify.toml`

- `build.command`: installs Python packages, installs Node packages, builds Vite, then exports the static site.
- `publish`: deploys `site/`.
- `PYTHON_VERSION=3.12`: Netlify Python runtime.
- `NODE_VERSION=20`: Netlify Node runtime.
- `ENDLESS_BLOOM=true`: enables tail looping.
- `ENABLE_ROSE=true`: enables rose mode.
- `DEFAULT_MODE=tulip`: selects tulip initially.

#### `_headers`

- blocks MIME sniffing;
- sets referrer and permissions policies;
- defines a Content Security Policy;
- disables caching for `/`, `/index.html`, and `/data/*`;
- marks static bundles and media immutable;
- enables range requests for `/media/*`.

> **Warning:** The CSP allows camera only with `camera=(self)`. External MediaPipe scripts are also permitted from jsDelivr, but local vendored files are preferred.

#### `_redirects`

The file maps `/api/modes`, `/api/manifest/tulip`, and `/api/manifest/rose` to static JSON paths.

### Media hosting and CDN

Media is currently included under `site/media/` and packaged into `build/media/`. To switch to a CDN:

1. Upload the same hashed files.
2. Set `MEDIA_BASE_URL` to an origin such as `https://media.example.com`.
3. Configure CORS for the page origin.
4. Set `ALLOWED_ORIGINS` when needed.
5. Preserve `/media/<mode>/<filename>` paths or update the manifest accordingly.
6. Because the template adds `crossorigin="anonymous"` when `MEDIA_BASE_URL` is non-empty, the CDN must allow the page origin.

### Bandwidth

The verified delivered media set measured 129.16 MB. Browser bandwidth increases further if audio and multiple renditions are downloaded.

To estimate a load:

```bash
python -c "import os; print(sum(os.path.getsize(os.path.join(r,f)) for r,_,fs in os.walk('site/media') for f in fs))"
```

For Netlify usage, open the Netlify site analytics or billing usage page. The repository does not contain a Netlify usage credential or API script.

## How the player works

> **Purpose:** Explain the browser playback state machine and render path.  
> **When to run:** Read before changing playback or mode switching.  
> **Time and disk needed:** No build time or disk allocation; editing is done in `src/main.js`.

### State machine

```mermaid
stateDiagram-v2
  [*] --> LOADING
  LOADING --> INTRO: intro.avail >= 15 or complete
  INTRO --> LOOP: intro complete
  LOOP --> LOOP: wrap tt at end to LOOP_START (3.0s)
  INTRO --> SCRUB: touch, bar, wheel, keys, or Hand Cam
  LOOP --> SCRUB: touch, bar, wheel, keys, or Hand Cam
  SCRUB --> INTRO: scrub end (when Hand Cam off)
  INTRO --> SWITCHING: mode button
  LOOP --> SWITCHING: mode button
  SWITCHING --> INTRO: 280 ms cross-fade complete
```

This state machine means playback starts in `LOADING`, advances `INTRO` then wraps in `LOOP`, branches to `SCRUB` on user/hand input, and cross-fades in `SWITCHING`.

### Frame-pack streaming & decode cache

`src/framepack.js` replaces `<video>` seeking with `Clip` and `Deck`:
- `Clip` downloads a `.pack` file via `fetch` with `Range` resume, detects complete WebP frames (`avail`), and decodes a sliding window (`want(i, dir, stride)`) via `createImageBitmap` (`MAX_INFLIGHT = 3`) into a bounded `ImageBitmap` cache (`CACHE_BYTES`, 140 MB default or 90 MB on `<= 2 GB` devices).
- `Deck` downloads `intro` first, then `tail`, so initial playback is not starved of bandwidth.

### Render path

```mermaid
flowchart LR
  A[Clip ImageBitmap] --> B[WebGL Texture uA]
  B --> C[WebGL Quad Shader]
  C --> D[canvas#tulipWebgl]
  E[Incoming Deck uB] --> C
  F[uMix] --> C
  G[uZoomA / uZoomB] --> C
```

`uMix` is 0 for `uA` and 1 for `uB`. Mode switching cross-fades `uMix` over `CROSSFADE_MS` (280 ms). `uZoomA` / `uZoomB` come from `registry.js` (`zoomLandscape`, `zoomPortrait`). WebGL uses `desynchronized: true` and DPR capped at `2.5`. Adaptive quality downgrades `hd` (1920px q92) to `sd` (960px q74) mid-session if `decode-miss > 3%` for 2 seconds.

### Inputs

| Input | Result |
|---|---|
| Touch drag / Mouse drag | Scrubs `S.t` across intro duration |
| Two-finger pinch | Scrubs bloom timeline |
| Wheel | Seeks `S.t` and resumes `INTRO` after 450 ms timer |
| Arrow left/right | Seeks `-0.5s` / `+0.5s` |
| Progress bar click | Seeks to bar position |
| Space / `R` | Restarts animation (`restartAnimation()`) |
| `1` / `2` | Selects speed `1.0x` or `2.0x` (button cycles `0.5x`, `1.0x`, `1.5x`, `2.0x`) |
| Hand Cam | Off-main-thread Web Worker `HandLandmarker` (`src/hand.worker.js`, legacy `hands.js` fallback), 3s calibration, 1.5% dead zone, 50ms prediction, 300ms dropout hold, `OneEuroFilter`, damped spring (`SPRING_K`, `SPRING_C`), alive full-bloom transition into `INTRO` -> `LOOP`, and Moon mode Safe Inner Edge Ring 360° spin + relative pinch-to-zoom |
| Mode button | Switches across `tulip` → `rose` → `moon` → `tulip` (280 ms cross-fade between Tulip and Rose) |

### 280 ms mode switch

1. Set `S.phase = 'SWITCHING'`.
2. Reuse `S.prefetch` deck if ready, or construct a new `Deck` and start downloading.
3. Wait until incoming `intro.get(0)` is decoded and `intro.avail >= 8 || intro.complete`.
4. Cross-fade `uMix` from `0` to `1` over `CROSSFADE_MS` (280 ms) using `uImg1`.
5. Dispose old `Deck`, swap `S.deck`, and enter `INTRO` (or `SCRUB` if `hand.active`).

### iOS and Android

- iPhone and iPad require user interaction before unmuted audio. The player keeps video muted and unlocks audio on user events.
- Low Power Mode or background tabs can reduce request animation frame speed.
- iOS fullscreen behavior is browser-dependent and may not expose an app-style fullscreen control.
- The WebGL pixel ratio is capped by code to reduce GPU memory and heat.
- Android Chrome usually permits muted inline video and needs the same user gesture for audio.

## Day-to-day task recipes

### Re-render one tail

Purpose: update geometry and verify one flower tail.

```bash
python "generate_rose_animation (1).py" --aspect portrait --tail --bridge 3.0 --loop 16.0 --petal-strategy s1 --out rose_tail_portrait.mp4
```

Verification: inspect the final line for `QA [PASS]`, `wrap_mad`, and `max_tail_mad`. Then run `python scripts/build_media.py`.

### Add a new flower mode

1. Add assets and a manifest entry to `MODE_CONFIG` in `server.py`.
2. Add the mode to `ALLOWED_MODES`.
3. Add registry values to `static/js/modes/registry.js`.
4. Add intro and tail MP4 masters.
5. Add asset entries to `scripts/build_media.py`.
6. Update `_mode_available()` requirements and Frozen-Flask routes.
7. Run the self-tests and static export.

Verification: `/data/modes.json` reports `available: true` and the mode button switches successfully.

### Change loop or bridge length

Pass new values to the generator:

```bash
python generate_tulip_animation.py --aspect landscape --tail --bridge 3.5 --loop 12.0 --out tulip_tail_landscape.mp4
```

Update `MODE_CONFIG` loop settings in `server.py` for runtime manifests. Verification: the manifest reports matching loop times and the tail duration is `(bridge + loop) * 30`.

### Update rose framing without rerendering

Edit `zoomLandscape` or `zoomPortrait` in `static/js/modes/registry.js`. Then rebuild:

```bash
npm run build
python scripts/export_site.py
```

Verification: switch to rose and confirm its framing in landscape and portrait.

### Publish a new media version safely

1. Run self-tests.
2. Render and pass QA.
3. Run `python scripts/build_media.py`.
4. Upload the new `site/media/` files to the media host.
5. Publish `build/media_index.json` or the corresponding CDN manifest.
6. Export and deploy a preview.
7. Verify both aspects and both modes.

Verification: every URL returns HTTP 200 or 206 and every filename contains a 12-character hash.

### Debug a stall

Open browser developer tools and enable console logging. Source events include media `loadeddata`, `playing`, `waiting`, `stalled`, `error`, and seek events in `src/main.js`.

Look for:

- `[PlaybackController]` messages;
- media error codes;
- CORS failures;
- a `404` manifest or asset;
- `VideoPool exhausted`.

Verification: the intended state appears in console and the progress bar advances.

### Check bandwidth and files

```bash
python scripts/build_media.py
python -c "import os; print(sum(os.path.getsize(os.path.join(r,f)) for r,_,fs in os.walk('build/media') for f in fs))"
```

On Windows, format bytes:

```powershell
$b = (Get-ChildItem -Recurse .\build\media -File | Measure-Object Length -Sum).Sum
"{0:N2} MB" -f ($b / 1MB)
```

## Testing and quality

### Test pyramid

| Level | Command | Covers | Pass criterion |
|---|---|---|---|
| Unit / connectivity | `python verify_metrics.py` | Tulip geometry, 18 heads and 18 necks | 18/18, 18/18, no timing violations |
| Integration / video | `python verify_metrics.py --videos` | MP4 dimensions, FPS, frame count, moov order, luma and frame jumps | Existing tulip MP4s pass |
| Generator | `python generate_tulip_animation.py --selftest` | Scene and frame smoke | 319 elements, 15 flowers, 0 failures |
| Generator | `python "generate_rose_animation (1).py" --selftest` | Rose geometry and growth sync | 18/18 heads attached |
| Builder | `python scripts/build_media.py` | Transcoding, hash, manifest, media contract | Command finishes and `media_index.json` exists |
| Static export | `python scripts/export_site.py` | Frozen routes, Vite assets, hygiene guard | `Static site exported cleanly` |
| 30-frame render | `python generate_tulip_animation.py --aspect landscape --frames 30 --out workflow_smoke.mp4` | Actual frame and encode pipeline | MP4 opens and has 30 frames |
| Playwright e2e | `[not run]`: no Playwright dependency or script found | Browser controls and mode switching | Pending CI implementation |
| Visual regression | `[not run]`: no visual snapshot test found | Screenshots across devices | Pending implementation |
| Soak | `[not run]`: no soak script found | Long-running loop stability | Pending implementation |

### Real-device checklist

- iPhone: autoplay, audio gesture, portrait and landscape, low power, Safari, range requests.
- Android: muted autoplay, Chrome, portrait and landscape, camera permission, low memory.
- Touch: drag, pinch, bar, pause, mode switch.
- Hand Cam: permissions, stop/start, detection loss, device camera fallback.
- Network: cold load, slow 3G simulation, CDN failure, CORS failure.

### Performance budgets

| Item | Target or measured status | Source |
|---|---|---|
| Tulip master duration | 30 s / 900 frames / target | generator constants |
| Rose master duration | 18 s / 540 frames / target | generator constants |
| Tail duration | 19 s / 570 frames / target | `3.0 + 16.0` constants |
| Intro keyframe interval | 1 frame for master; target or contract | generator |
| Delivery intro GOP | 2 frames | `build_media.py` |
| Delivery tail GOP | 30 frames | `build_media.py` |
| Mode cross-fade | 280 ms | `src/main.js` |
| WebGL pixel ratio | capped in code; exact cap needs source review | `src/main.js` |
| 60-120 FPS physics | target claim in source; not continuously measured | `src/main.js` |
| Bundle size | 510.60 kB minified / 129.55 kB gzip, measured locally | Vite build |
| Delivered media set | 129.16 MB, measured locally | `build_media.py` |

## Troubleshooting

| Symptom | Likely cause | How to confirm | Fix |
|---|---|---|---|
| Animation freezes after bloom; progress bar jumps to 0 | native loop or progress rollback, or seek guard conflict | Console has `Progress decreased` or stall event | Keep native loop off, seek tail to `loopStart`, verify `_assertMonotonicAndRender` |
| Black canvas on deployed site | CORS or missing `crossorigin`, 404 media, WebGL failure | Network panel shows blocked or 404; console shows CORS | Set `MEDIA_BASE_URL`, allow origin, add `crossorigin`, and verify media |
| Video will not autoplay on iPhone | audio or unmuted policy | Safari blocks play and only user tap unlock works | Keep video muted, call play after a gesture, use playsinline |
| Scrubbing is laggy | keyframe interval too large | Probe delivery GOP and seek every second | Use all-intra master or lower delivery GOP |
| Seam or flash at loop wrap | tail endpoints differ or seek lands off-loop | Compare wrap MAD and check exact loop boundary | Re-render with a passing wrap gate and seek to `loopStart` |
| Petals teleport in portrait | portait periodic geometry not continuous | Inspect `wrap_mad` and first/last loop frames | Try supported petal strategy and rerender portrait tail |
| Render stops halfway | process interrupted or incomplete PNG encode | Look for missing `f_%04d.png` files | Rerun with same output and aspect; rose resumes existing PNGs |
| Huge disk usage | retained frame folders or work MP4s | Find `*_frames_*` folders and large PNGs | Delete only named completed frame folders |
| 404 or wrong video after deploy | stale manifest or unhashed filename | Compare manifest URL with files in `site/media/` | Rebuild, reupload all hashed media, publish manifest and deploy |
| Hand Cam blocked | camera permission or CSP | Browser permission prompt is denied or camera script is blocked | Allow camera, keep CSP `camera=(self)`, and serve MediaPipe assets locally |
| `ffmpeg` command not found | FFmpeg absent or not on PATH | `ffmpeg -version` fails | Use repo `ffmpeg.exe` or add system FFmpeg to PATH |
| `opencv` import fails | wrong package or environment | `python -c "import cv2"` fails | Install `opencv-python` in the active environment |
| Wrong Python interpreter | virtual environment not active | `python -V` differs from expected | Reactivate `.venv` or use `py` |
| Vite export says missing `static/dist` | Vite build was skipped | `static/dist/.vite/manifest.json` missing | Run `npm run build`, then export |
| Export finds stray PNG | generated PNG in `site/` | Export prints `Stray PNG found` | Remove the named file and rebuild |
| Export finds unhashed MP4 | delivery filename lacks hash dots | Export prints `Unhashed MP4 found` | Run `build_media.py` or remove and republish hashed output |
| Media range request does not return 206 | server or CDN lacks range support | Use `curl -I` or `Range: bytes=0-999` | Add `Accept-Ranges: bytes` and preserve range handler |

## Known gaps and decisions log

### Repository deviations

- The spec list names `SPEC_1_ENDLESS_BLOOM.md` through `SPEC_4_PREMIUM_NETLIFY_APP.md`, but those files are not present in this checkout.
- P1-P7 and D1-D6 records named in the spec are not present in the repository. This document records the current code behavior only.
- There is no Playwright, visual-regression, soak, or CI lint configuration in `package.json` or the repository map.
- The spec asks for `-g 10`; no current script emits `-g 10`. Intro delivery uses `-g 2`, and tail delivery uses `-g 30`.
- The spec asks for `KEEP_WORK`; the code uses tulip frame retention defaults and `ROSE_KEEP_FRAMES=0` for rose deletion.
- There is no `-chunk` CLI in the generators. Rose frame resume is file based and tulip tails keep named work frames.
- Exact full-render times, final frame-folder disk budgets, and real-device budgets remain unmeasured.
- A fresh-clone dry run is pending. The setup, self-tests, dev API, Vite build, static export, media packaging, and 30-frame render were verified in the existing checkout.
- The 30-frame smoke file was removed after verification.

### Decisions

| ID | Decision | Current answer | Date |
|---|---|---|---|
| W1 | One workflow file or linked docs | One `WORKFLOW.md` | 2026-12-02 |
| W2 | Developer or owner audience weighting | Developer-first with plain-English release steps | 2026-12-02 |
| W3 | Include estimated tables now | Include estimates and measured values only when labeled | 2026-12-02 |
| W4 | Windows-first or equal commands | Windows-first, with macOS/Linux alternatives | 2026-12-02 |
| P1-P7 | Priorities not found | `[not found in repo]` | 2026-12-02 |
| D1-D6 | Decisions not found | `[not found in repo]` | 2026-12-02 |

## Workflow change log

| Date | What changed | Verified by |
|---|---|---|
| 2026-12-02 | Created `WORKFLOW.md` from repository source and live local checks | Tulip and rose self-tests, Vite build, media build, static export, server API, 30-frame tulip render |

## Maintenance

- Add a CI command that runs Markdown lint and link checking.
- Add a CI command that runs `--help` for both Python generators and verifies the documented flags.
- Update this file in the same pull request that changes a CLI flag, environment variable, folder layout, or QA threshold.
- Refresh the `Last verified` line after a release.
- Run media packaging before static export.
- Preserve at least one prior manifest and hashed media set for rollback.
