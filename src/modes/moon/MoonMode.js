// Moon mode lifecycle for the existing app: creates/shows the canvas, owns the renderer and its
// requestAnimationFrame loop, wires pointer/wheel/pinch input, and tears everything down on exit.
//
// Integration surface for main.js (all other state stays inside this class):
//   const moon = new MoonMode({ container, indexUrl });
//   await moon.mount();                 // when switching INTO Moon  (cross-fades the canvas in, 280 ms)
//   await moon.unmount();               // when switching OUT of Moon (fades out, then frees all GPU memory)
//   moon.getProgress() / setProgress(p) // progress bar: rotation angle / 360 deg
//   moon.getAngleDeg()                  // HUD "ROTATE: n deg"
//   moon.rotateBy(+-5)                  // arrow keys
//   moon.setSpeed(0.5..2) / restart()   // speed button / Restart
//   moon.handBegin() / handUpdate(x, pinch01) / handEnd()   // Hand Cam (feed it main.js's OneEuro-filtered values)
//   moon.getStats()                     // ?debug=1 HUD: tier, fps, slow frames, texture size, GPU MB

import { MoonRenderer } from './MoonRenderer.js';
import { MoonController } from './MoonController.js';

export class MoonMode {
  constructor({ container, indexUrl, base = '', search = (typeof location !== 'undefined' ? location.search : ''),
                fadeMs = 280, canvasId = 'moonWebgl', handleInput = true, renderer = {} } = {}) {
    if (!container) throw new Error('MoonMode: container is required');
    this.container = container; this.indexUrl = indexUrl; this.base = base; this.search = search;
    this.fadeMs = fadeMs; this.canvasId = canvasId; this.handleInput = handleInput; this.rendererOpts = renderer;
    this.ctl = new MoonController();
    this.renderer = null; this.canvas = null;
    this.active = false;
    this._raf = 0; this._last = 0; this._ro = null; this._ptrs = new Map(); this._pinchD = 0; this._lastMoveT = 0;
    this._busy = null;
    this._onVis = () => { if (document.hidden) this._stopLoop(); else if (this.active) this._startLoop(); };
  }

  async mount() {
    if (this._busy) await this._busy;
    if (this.active) return;
    this._busy = this._mount();
    try { await this._busy; } finally { this._busy = null; }
  }

  async _mount() {
    const canvas = document.createElement('canvas');
    canvas.id = this.canvasId;
    Object.assign(canvas.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block',
      opacity: '0', transition: `opacity ${this.fadeMs}ms ease`, touchAction: 'none', background: '#000',
    });
    this.container.appendChild(canvas);
    this.canvas = canvas;
    this.renderer = new MoonRenderer(canvas, this.rendererOpts);
    this.renderer.onContextRestored = () => { this.unmount().then(() => this.mount()).catch((e) => console.error('[moon] recovery failed', e)); };
    try {
      await this.renderer.init({ indexUrl: this.indexUrl, base: this.base, search: this.search });
    } catch (e) {
      await this._teardown();
      throw e;
    }
    this.ctl.restart();
    this.renderer.restartReveal();
    this._fit();
    if (typeof ResizeObserver !== 'undefined') { this._ro = new ResizeObserver(() => this._fit()); this._ro.observe(this.container); }
    if (this.handleInput) this._bindInput();
    document.addEventListener('visibilitychange', this._onVis);
    this.active = true;
    this._startLoop();
    void canvas.offsetWidth;           // commit opacity:0 so the transition runs
    canvas.style.opacity = '1';
  }

  async unmount({ immediate = false } = {}) {
    this._stopLoop();
    this.renderer?.abortDownloads();
    if (this._busy) await this._busy.catch(() => {});
    if (!this.active && !this.canvas) return;
    this.active = false;
    if (this.canvas) this.canvas.style.opacity = '0';
    if (!immediate && this.fadeMs > 0) await new Promise((r) => setTimeout(r, this.fadeMs));
    await this._teardown();
  }

  async _teardown() {
    this._stopLoop();
    document.removeEventListener('visibilitychange', this._onVis);
    this._ro?.disconnect(); this._ro = null;
    this._unbindInput();
    this.renderer?.dispose(); this.renderer = null;
    this.canvas?.remove(); this.canvas = null;
    this.active = false;
  }

  // ------------------------------------------------------------- loop --
  _startLoop() {
    if (this._raf || !this.renderer) return;
    this._last = performance.now();
    const tick = (t) => {
      this._raf = requestAnimationFrame(tick);
      const dt = (t - this._last) / 1000; this._last = t;
      this.ctl.update(dt);
      const r = this.renderer;
      if (!r) return;
      r.update(Math.min(dt, 0.1));
      r.setQuat(this.ctl.quat); r.setZoom(this.ctl.zoom);
      r.render();
    };
    this._raf = requestAnimationFrame(tick);
  }
  _stopLoop() { if (this._raf) cancelAnimationFrame(this._raf); this._raf = 0; }

  _fit() {
    if (!this.renderer || !this.canvas) return;
    const r = this.canvas.getBoundingClientRect();
    this.renderer.resize(Math.max(1, r.width), Math.max(1, r.height), window.devicePixelRatio || 1);
  }

  // ---------------------------------------------------------- app API --
  getProgress() { return this.ctl.getProgress(); }
  setProgress(p) { this.ctl.setProgress(p); }
  getAngleDeg() { return this.ctl.getAngleDeg(); }
  getZoom() { return this.ctl.getZoom(); }
  setZoom01(z01) { this.ctl.setZoom01(z01); }
  rotateBy(deg) { this.ctl.rotateBy(deg); }
  setSpeed(m) { this.ctl.setSpeed(m); }
  restart() { this.ctl.restart(); this.renderer?.restartReveal(); }
  handBegin() { this.ctl.handBegin(); }
  handUpdate(x, pinch01, rollRad = null, y = null, edgeX = 0, edgeY = 0) { this.ctl.handUpdate(x, pinch01, rollRad, y, edgeX, edgeY); }
  handEnd() { this.ctl.handEnd(); }
  getStats() { return this.renderer ? this.renderer.getStats() : null; }

  // ------------------------------------------------------------ input --
  _bindInput() {
    const c = this.canvas;
    this._h = {
      down: (e) => {
        c.setPointerCapture?.(e.pointerId);
        this._ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this._ptrs.size === 1) { this.ctl.dragStart(); this._lastMoveT = e.timeStamp; }
        else { this.ctl.dragEnd(); this._pinchD = this._pinchDist(); }
        e.preventDefault();
      },
      move: (e) => {
        const p = this._ptrs.get(e.pointerId);
        if (!p) return;
        const dx = e.clientX - p.x, dy = e.clientY - p.y;
        p.x = e.clientX; p.y = e.clientY;
        if (this._ptrs.size === 1) {
          const dt = Math.max(0.001, (e.timeStamp - this._lastMoveT) / 1000); this._lastMoveT = e.timeStamp;
          this.ctl.dragMove(dx, dy, dt, this.renderer ? this.renderer.getRadiusCss() : 300);
        } else if (this._ptrs.size === 2) {
          const d = this._pinchDist();
          if (this._pinchD > 0 && d > 0) this.ctl.pinch(d / this._pinchD);
          this._pinchD = d;
        }
        e.preventDefault();
      },
      up: (e) => {
        this._ptrs.delete(e.pointerId);
        c.releasePointerCapture?.(e.pointerId);
        if (this._ptrs.size === 0) this.ctl.dragEnd();
        else if (this._ptrs.size === 1) this.ctl.dragStart();   // a finger remains: resume dragging without a jump
      },
      wheel: (e) => { this.ctl.wheel(e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY); e.preventDefault(); },
    };
    c.addEventListener('pointerdown', this._h.down);
    c.addEventListener('pointermove', this._h.move);
    c.addEventListener('pointerup', this._h.up);
    c.addEventListener('pointercancel', this._h.up);
    c.addEventListener('wheel', this._h.wheel, { passive: false });
  }
  _unbindInput() {
    const c = this.canvas, h = this._h;
    if (c && h) {
      c.removeEventListener('pointerdown', h.down); c.removeEventListener('pointermove', h.move);
      c.removeEventListener('pointerup', h.up); c.removeEventListener('pointercancel', h.up);
      c.removeEventListener('wheel', h.wheel);
    }
    this._h = null; this._ptrs.clear();
  }
  _pinchDist() {
    const v = [...this._ptrs.values()];
    return v.length < 2 ? 0 : Math.hypot(v[0].x - v[1].x, v[0].y - v[1].y);
  }
}
