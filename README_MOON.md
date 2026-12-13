# Moon mode: steps (a) and (b)

Status: asset pipeline, stars format, static renderer, dev harness and QA tooling are in place and smoke-tested
with **placeholder** data. Nothing here has been run on real NASA data yet (the build sandbox blocks NASA hosts).

## 1. Download the real data (once, on your machine)

Put these in `assets/moon/`:

| File | Source |
|---|---|
| `lroc_color_16bit_srgb_8k.tif` | https://svs.gsfc.nasa.gov/4720 (CGI Moon Kit, colour map, 8k) |
| `ldem_16_uint.tif` (5760x2880, 31.7 MB; ldem_64_uint.tif also works) | same page, LOLA displacement map |
| `stars.csv` | Hipparcos main catalogue, e.g. VizieR I/239/hip_main, export CSV with `RAdeg, DEdeg, Vmag, B-V` (Vmag <= 6.5). The HYG CSV (`ra` in hours, `dec`, `mag`, `ci`) also works. |

**Check before trusting relief:** the DN->metres scaling for the LOLA file is read from the SVS page. The script defaults to
`--height-scale 0.5 --height-offset -10000` and refuses to run if the resulting range is not roughly -9 km..+11 km.
If it stops, read the scaling note on the SVS page and pass the right values.

## 2. Build

```bash
python scripts/build_moon_assets.py                 # real data -> site/media/moon/*, build/moon_index.json
python scripts/build_moon_assets.py --synthetic     # PLACEHOLDER data, pipeline/shader smoke test only
```

It prints the initial payload (2k + stars, budget 3 MB) and the full set (budget 20 MB).

## 3. Look at it

```bash
python tools/dev_server.py 8123      # then open:
# http://127.0.0.1:8123/dev/moon_test.html?tier=4k&radius=0.455&yaw=-5.49&pitch=5.79&debug=1
```

Params: `tier yaw pitch zoom phase radius relief sat exposure moonGain starGain vignette reveal spin size dpr debug`.

## 4. QA (test 1 and 2)

```bash
python tools/moon_qa.py measure REF.jpg --overlay overlay.png
python tools/capture.py "tier=8k&radius=0.455&yaw=-5.49&pitch=5.79" render.png --size 1024
python tools/moon_qa.py compare REF.jpg render.png side_by_side.png
```

Reference numbers (north-up photo, 2576 px): disc diameter 91.6% of width; highland/mare display ratio **2.48**
(linear 7.19); mean HSV saturation **0.034**; the second photo is rotated, so only tone is comparable (p90/p10 3.60, saturation 0.020).

## 5. Drop-in modules (what to copy into the repo)

| File | Role |
|---|---|
| `src/modes/moon/MoonRenderer.js`, `shaders.js` | WebGL2 renderer (Moon, stars, bloom/halo, tone map) |
| `src/modes/moon/MoonController.js` | Pure rotation/zoom/inertia/Hand Cam logic (unit-tested in Node) |
| `src/modes/moon/MoonMode.js` | Lifecycle: `mount()`, `unmount()`, input, rAF loop, app API |
| `scripts/build_moon_assets.py` | Builds `site/media/moon/*` + `build/moon_index.json` |
| `tests/moon_controller.test.mjs` | `node --test tests/moon_controller.test.mjs` (15 tests) |
| `tools/lifecycle_test.py` | Headless mount/unmount/remount check (start `tools/dev_server.py` first) |

```js
const moon = new MoonMode({ container, indexUrl: '/media/moon/moon_index.json' });
await moon.mount();  await moon.unmount();
moon.getProgress(); moon.setProgress(p); moon.getAngleDeg(); moon.rotateBy(5);
moon.setSpeed(1); moon.restart(); moon.handBegin(); moon.handUpdate(x, pinch01, rollRad, y, edgeX, edgeY); moon.handEnd();
```
Hand Cam tuning constants live at the top of `MoonController.js` (`HAND_SPRING_K/C`, `EDGE_SPIN_SPEED`, `HAND_X_SIGN`). `src/main.js` maps fist position to a safe inner edge ring (`0.28..0.72` center = 1:1 drag; outer ring `0.14..0.28` / `0.72..0.86` = continuous 360° spin inside webcam FOV) and uses relative pinch-to-zoom (`1.0x–2.4x`) after a `260 ms` release cooldown.
Glow constants are in `DEFAULTS` in `MoonRenderer.js` (`bloom`, `halo`, `bloomThreshold`).

## Credit

Moon data: NASA/GSFC/Scientific Visualization Studio and the LRO LROC/LOLA teams (public domain). Stars: ESA Hipparcos.
The two reference photos are used for validation only, never as texture sources.
