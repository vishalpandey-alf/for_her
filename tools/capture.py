#!/usr/bin/env python3
"""Headless capture of the dev harness. Prints console errors; saves the canvas PNG.

usage: capture.py "<query string>" out.png [--size 1024]
Uses SwiftShader (software WebGL2), so timing numbers are NOT representative of real GPUs.
"""
import argparse
import base64
import os
import sys

from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument("query")
ap.add_argument("out")
ap.add_argument("--size", type=int, default=1024)
ap.add_argument("--port", type=int, default=8123)
a = ap.parse_args()

q = a.query.lstrip("?")
if "size=" not in q:
    q += f"&size={a.size}"
if "dpr=" not in q:
    q += "&dpr=1"
url = f"http://127.0.0.1:{a.port}/dev/moon_test.html?{q}"
with sync_playwright() as p:
    launch_kw = dict(headless=True,
                     args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--no-sandbox"])
    if os.path.exists("/usr/bin/google-chrome"):
        launch_kw["executable_path"] = "/usr/bin/google-chrome"
    b = p.chromium.launch(**launch_kw)
    pg = b.new_page(viewport={"width": a.size, "height": a.size})
    logs = []
    pg.on("console", lambda m: logs.append(f"[{m.type}] {m.text}") if m.type in ("error", "warning") else None)
    pg.on("pageerror", lambda e: logs.append(f"[pageerror] {e}"))
    pg.goto(url)
    pg.wait_for_function("window.__ready !== undefined", timeout=90000)
    ready = pg.evaluate("window.__ready")
    errs = pg.evaluate("window.__errors")
    if ready is True:
        data = pg.evaluate("window.__capture()")
        open(a.out, "wb").write(base64.b64decode(data.split(",", 1)[1]))
        print("stats:", pg.evaluate("JSON.stringify(window.__moon.getStats())"))
    b.close()
print("ready:", ready)
for e in errs + logs:
    print("LOG:", e[:600])
sys.exit(0 if ready is True and not errs else 1)
