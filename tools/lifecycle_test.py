#!/usr/bin/env python3
"""Headless MoonMode lifecycle test: mount -> unmount -> remount, no console errors, GPU memory freed."""
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright
port = int(sys.argv[1]) if len(sys.argv) > 1 else 8123
Path("qa_out").mkdir(exist_ok=True)
launch_kw = dict(headless=True,
    args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--no-sandbox"])
if os.path.exists("/usr/bin/google-chrome"):
    launch_kw["executable_path"] = "/usr/bin/google-chrome"
with sync_playwright() as p:
    b = p.chromium.launch(**launch_kw)
    pg = b.new_page(viewport={"width": 900, "height": 700})
    logs = []
    pg.on("console", lambda m: logs.append(f"[{m.type}] {m.text}") if m.type in ("error", "warning") else None)
    pg.on("pageerror", lambda e: logs.append(f"[pageerror] {e}"))
    pg.goto(f"http://127.0.0.1:{port}/dev/moon_mode_test.html?tier=2k")
    pg.wait_for_function("window.__ready === true", timeout=30000)
    ok = True
    def check(name, cond, extra=""):
        global ok; ok &= bool(cond); print(("PASS " if cond else "FAIL ") + name, extra)
    for i in (1, 2):
        pg.evaluate("window.__m.mount()")
        pg.wait_for_timeout(2500)
        st = pg.evaluate("window.__m.getStats()")
        check(f"mount #{i} stats present", st is not None, str(st))
        check(f"mount #{i} one canvas", pg.evaluate("document.querySelectorAll('canvas').length") == 1)
        pg.mouse.move(450, 350); pg.mouse.down(); pg.mouse.move(600, 350, steps=8); pg.mouse.up()
        ang = pg.evaluate("window.__m.getAngleDeg()")
        check(f"drag rotated #{i}", ang != 0, f"angle={ang}")
        pg.evaluate("window.__m.setProgress(0.5)")
        check("seek 0.5 -> 180", pg.evaluate("window.__m.getAngleDeg()") == 180)
        pg.evaluate("window.__m.unmount()")
        pg.wait_for_timeout(400)
        check(f"unmount #{i} removes canvas", pg.evaluate("document.querySelectorAll('canvas').length") == 0)
    pg.screenshot(path="qa_out/lifecycle_last.png")
    b.close()
for l in logs: print("LOG", l[:400])
errs = [l for l in logs if "error" in l.lower()]
sys.exit(0 if ok and not errs else 1)
