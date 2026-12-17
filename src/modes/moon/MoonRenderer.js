// Real-time Moon renderer (WebGL2, no mesh, no Three.js).
//
// Analytic sphere, LRO colour + LOLA slope relief, Lommel-Seeliger lighting, fixed stars,
// photographic bloom + halo (half/quarter-res separable gaussians on a linear float scene),
// filmic composite. Rotation/zoom state lives in MoonController; this class only draws.
//
// Architecture: this class owns every GL resource it creates and frees all of
// them in dispose(), so leaving Moon mode cannot leak GPU memory. Nothing is
// allocated per frame: matrices and scratch values are preallocated.

import { FULLSCREEN_VS, STAR_VS, STAR_FS, MOON_FS, GLOW_DOWN_FS, GLOW_UP_FS, COMPOSITE_FS } from './shaders.js';

export const MOON_SPIN_PERIOD_S = 60; // used from step (c) onward
const TIER_ORDER = ['2k', '4k', '8k'];
const TAU = Math.PI * 2;
const MIP_OVERHEAD = 4 / 3;

export const DEFAULTS = Object.freeze({
  phaseDeg: 14,       // slightly off-axis warm-neutral light for 3D crater relief
  relief: 2.8,        // slope-map multiplier for crisp crater rims & micro-shadows
  sat: 0.28,          // desaturation, tuned against telescopic reference
  exposure: 0.90,     // ACESFilmic exposure (0.85-1.0) to prevent highlight clipping
  moonGain: 1.0,
  starGain: 1.0,
  vignette: 0.12,
  glow: 0.06,         // glare pyramid composite gain
  glowMix: 0.62,      // dual-filter upsample blend
  glowLevels: 6,      // glare pyramid depth
  radiusFrac: 0.36,   // disc radius as a fraction of min(width, height) at zoom 1
  starFovDeg: 50,     // vertical field of view of the fixed star sky
  starCenterRaDeg: 83,
  starCenterDecDeg: 5,
  surgeB0: 1.0,       // opposition surge amplitude
  surgeH: 0.06,       // opposition surge angular width (radians)
  maxPixels: 4.2e6,   // fixed per-frame fill budget; DPR is reduced to stay under it
});

/** Pick a texture tier from device capability. `?tier=` can force one (clamped to what the GPU supports). */
export function pickTier(gl, search = '') {
  const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const cap = maxTex >= 8192 ? '8k' : maxTex >= 4096 ? '4k' : '2k';
  const forced = new URLSearchParams(search).get('tier');
  if (TIER_ORDER.includes(forced)) {
    return TIER_ORDER[Math.min(TIER_ORDER.indexOf(forced), TIER_ORDER.indexOf(cap))];
  }
  const nav = typeof navigator !== 'undefined' ? navigator : {};
  const mem = nav.deviceMemory || 4;
  const conn = nav.connection;
  const slowConn = !!(conn && (
    conn.saveData ||
    conn.effectiveType === 'slow-2g' ||
    conn.effectiveType === '2g' ||
    conn.effectiveType === '3g' ||
    (typeof conn.downlink === 'number' && conn.downlink < 1.0)
  ));
  const mobile = /Android|iPhone|iPad|iPod|Mobi/i.test(nav.userAgent || '') ||
    ((nav.maxTouchPoints || 0) > 1 && typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
  if (slowConn) return '2k';
  if (mobile) return TIER_ORDER[Math.min(1, TIER_ORDER.indexOf(cap))]; // mobile default 4k
  if (cap === '8k' && mem >= 4) return '8k';
  return cap === '8k' ? '4k' : cap;
}

export class MoonRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    const isMobile = /Android|iPhone|iPad|iPod|Mobi/i.test(nav.userAgent || '') ||
      ((nav.maxTouchPoints || 0) > 1 && typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
    const defaultMaxPx = isMobile ? 1.8e6 : DEFAULTS.maxPixels;
    this.p = { ...DEFAULTS, maxPixels: defaultMaxPx, ...opts };
    this.gl = null;
    this.ready = false;
    this.lost = false;
    this._wasLost = false;
    this.disposed = false;
    this.tier = null;
    this.tierW = 0;
    this._abort = new AbortController();
    this._yaw = 0;       // radians; + moves the surface to the right (eastward spin)
    this._pitch = 0;
    this._quat = null;
    this._zoom = 1;
    this._t = 0;         // reveal clock, seconds
    this._revealStars = 0;
    this._revealMoon = 0;
    this._w = 0; this._h = 0; this._dpr = 1;
    this._tex = { color: null, sx: null, sy: null };
    this._texBytes = 0;
    this._stats = { frames: 0, slow: 0, fps: 0, last: 0 };
    this._viewFromBody = new Float32Array(9);
    this._bodyFromView = new Float32Array(9);
    this._starCount = 0;
    this._starRaw = null;
    this._fbo = null; this._sceneTex = null;
    this._glow = null;
    this.onContextLost = null;
    this.onContextRestored = null;
    this._onLost = (e) => { e.preventDefault(); this.lost = true; this._wasLost = true; this.ready = false; this.onContextLost?.(); };
    this._onRestored = () => { this.lost = false; this.onContextRestored?.(); };
    canvas.addEventListener('webglcontextlost', this._onLost, false);
    canvas.addEventListener('webglcontextrestored', this._onRestored, false);
  }

  // ------------------------------------------------------------ lifecycle --
  /**
   * @param {object} o
   * @param {string} o.indexUrl  URL of build/moon_index.json (or its deployed copy)
   * @param {string} [o.tier]    '2k'|'4k'|'8k'; default chosen from the device
   * @param {string} [o.base]    prefix for the index's /media/... URLs
   */
  async init({ indexUrl, tier, base = '', search = '' } = {}) {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      powerPreference: 'high-performance', preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('WebGL2 is required for Moon mode');
    this.gl = gl;
    this._base = base;
    this._aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    const floatOk = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
    this._sceneFormat = floatOk ? { internal: gl.RGBA16F, type: gl.HALF_FLOAT } : { internal: gl.RGBA8, type: gl.UNSIGNED_BYTE };
    this._buildPrograms();
    this._emptyVao = gl.createVertexArray();

    const res = await fetch(indexUrl, { signal: this._abort.signal });
    if (!res.ok) throw new Error(`moon index ${res.status}`);
    this.index = await res.json();
    this.targetTier = tier || pickTier(gl, search);
    if (!this.index.tiers[this.targetTier]) {
      // Fall back to the largest tier that was actually built.
      const have = TIER_ORDER.filter((t) => this.index.tiers[t]);
      this.targetTier = have[have.length - 1];
    }
    this.p.slopeMax = this.index.slopeMax;
    this.p.lonOffset = (this.index.lonOffsetDeg || 0) / 360;
    // Progressive load: fetch stars and 2k textures in parallel so Moon appears fast.
    const first = this.index.tiers['2k'] ? '2k' : this.targetTier;
    await Promise.all([this._loadStars(), this._loadTier(first)]);
    if (this.disposed || this.lost) return;
    this.ready = true;
    if (this.targetTier !== first) {
      this._loadTier(this.targetTier, { yieldBetween: true }).catch((e) => {
        if (!this.disposed && e.name !== 'AbortError') console.warn('[moon] tier upgrade failed', e);
      });
    }
    if (this._w) this.resize(this._w, this._h, this._dpr);
  }

  abortDownloads() {
    this._abort.abort();
  }

  dispose() {
    this.disposed = true;
    this.ready = false;
    this._abort.abort();
    this.canvas.removeEventListener('webglcontextlost', this._onLost);
    this.canvas.removeEventListener('webglcontextrestored', this._onRestored);
    const gl = this.gl;
    if (gl && !gl.isContextLost() && !this._wasLost) {
      for (const t of Object.values(this._tex)) if (t) gl.deleteTexture(t);
      if (this._sceneTex) gl.deleteTexture(this._sceneTex);
      if (this._fbo) gl.deleteFramebuffer(this._fbo);
      this._destroyGlowTargets();
      if (this._starBuf) gl.deleteBuffer(this._starBuf);
      if (this._starVao) gl.deleteVertexArray(this._starVao);
      if (this._emptyVao) gl.deleteVertexArray(this._emptyVao);
      for (const pr of Object.values(this._prog || {})) gl.deleteProgram(pr.program);
      gl.getExtension('WEBGL_lose_context')?.loseContext(); // releases the context itself
    }
    this._tex = { color: null, sx: null, sy: null };
    this._texBytes = 0;
    this.gl = null;
  }

  // --------------------------------------------------------------- state --
  setYaw(rad) { this._yaw = rad; this._quat = null; }
  getYaw() { return this._yaw; }
  setPitch(rad) { const lim = 85 * Math.PI / 180; this._pitch = Math.max(-lim, Math.min(lim, rad)); this._quat = null; }
  getPitch() { return this._pitch; }
  setQuat(q) { this._quat = q; }
  setZoom(z) { this._zoom = Math.max(1, Math.min(2.4, z)); }
  getZoom() { return this._zoom; }
  setPhaseDeg(d) { this.p.phaseDeg = d; }
  /** Rotation angle / 360 deg, in [0, 1). Drives the progress bar. */
  getProgress() { return ((this._yaw % TAU) + TAU) % TAU / TAU; }
  /** Jump the reveal clock (QA captures use this to skip the fade-in). */
  setRevealTime(t) { this._t = t; this._updateReveal(); }
  restartReveal() { this._t = 0; this._yaw = 0; this._pitch = 0; this._quat = null; this._updateReveal(); }

  /** Disc radius in CSS px at the current zoom (the controller uses it to convert drag px to degrees). */
  getRadiusCss() { return this.p.radiusFrac * Math.min(this._w, this._h) * this._zoom; }

  getStats() {
    const s = this._stats;
    return {
      tier: this.tier, targetTier: this.targetTier, fps: Math.round(s.fps), slowFrames: s.slow,
      texture: this.tierW ? `${this.tierW}x${this.tierW / 2}` : '-',
      gpuTextureMB: +(this._texBytes / 1048576).toFixed(1),
    };
  }

  update(dt) {
    this._t += dt;
    this._updateReveal();
  }

  _updateReveal() {
    const sm = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
    this._revealStars = sm(0, 2, this._t);   // stars fade in over 2 s
    this._revealMoon = sm(0.6, 4.6, this._t); // Moon emerges from darkness, settled by ~5 s
  }

  // -------------------------------------------------------------- sizing --
  resize(cssW, cssH, dpr = 1) {
    this._w = cssW; this._h = cssH; this._dpr = dpr;
    // Fixed fill budget: shrink the effective DPR instead of letting 4K screens blow the frame time.
    let eff = Math.max(0.5, dpr);
    const px = cssW * cssH * eff * eff;
    if (px > this.p.maxPixels) eff *= Math.sqrt(this.p.maxPixels / px);
    this._effDpr = eff;
    const W = Math.max(1, Math.round(cssW * eff)), H = Math.max(1, Math.round(cssH * eff));
    this.canvas.width = W; this.canvas.height = H;
    this.W = W; this.H = H;
    const gl = this.gl;
    if (!gl) return;
    this._makeSceneTarget(W, H);
    this._uploadStarGeometry();
  }

  _makeSceneTarget(W, H) {
    const gl = this.gl;
    if (this._sceneTex) gl.deleteTexture(this._sceneTex);
    if (this._fbo) gl.deleteFramebuffer(this._fbo);
    this._sceneTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._sceneTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, this._sceneFormat.internal, W, H);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this._fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._sceneTex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('Moon scene framebuffer incomplete');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._makeGlowTargets(W, H);
  }

  _makeRT(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, this._sceneFormat.internal, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Moon glow framebuffer incomplete');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, w, h };
  }

  _makeGlowTargets(W, H) {
    this._destroyGlowTargets();
    const N = Math.max(1, this.p.glowLevels | 0);
    const down = [], up = new Array(N);
    let w = W, h = H;
    for (let i = 0; i < N; i++) {
      w = Math.max(2, w >> 1);
      h = Math.max(2, h >> 1);
      down.push(this._makeRT(w, h));
      if (i < N - 1) up[i] = this._makeRT(w, h);
    }
    up[N - 1] = down[N - 1];
    this._glow = { down, up };
  }

  _destroyGlowTargets() {
    const gl = this.gl;
    if (!this._glow || !gl) return;
    for (const r of this._glow.down) { gl.deleteTexture(r.tex); gl.deleteFramebuffer(r.fbo); }
    for (let i = 0; i < this._glow.up.length - 1; i++) {
      const r = this._glow.up[i];
      if (r) { gl.deleteTexture(r.tex); gl.deleteFramebuffer(r.fbo); }
    }
    this._glow = null;
  }

  // One full-screen pass into `dst` (null-safe: dst is a render target record).
  _pass(prog, dst, setup) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, dst.w, dst.h);
    gl.useProgram(prog.program);
    setup(prog.u);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  _bindTex(unit, tex) { const gl = this.gl; gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); }

  _renderGlow() {
    const gl = this.gl, { down, up } = this._glow, P = this.p;
    const N = down.length;
    gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST);
    gl.bindVertexArray(this._emptyVao);

    // DOWN pass: scene -> down[0] -> down[1] -> ... -> down[N-1]
    let srcTex = this._sceneTex, srcW = this.W, srcH = this.H;
    for (let i = 0; i < N; i++) {
      const dst = down[i];
      this._bindTex(0, srcTex);
      this._pass(this._prog.glowDown, dst, (u) => {
        gl.uniform1i(u.uSrc, 0);
        gl.uniform2f(u.uTexel, 1 / srcW, 1 / srcH);
        gl.uniform2f(u.uInvDst, 1 / dst.w, 1 / dst.h);
      });
      srcTex = dst.tex; srcW = dst.w; srcH = dst.h;
    }

    // UP pass: up[N-1] = down[N-1], then i = N-2 .. 0
    for (let i = N - 2; i >= 0; i--) {
      const d = down[i], low = up[i + 1], dst = up[i];
      this._bindTex(0, d.tex);
      this._bindTex(1, low.tex);
      this._pass(this._prog.glowUp, dst, (u) => {
        gl.uniform1i(u.uDown, 0);
        gl.uniform1i(u.uLow, 1);
        gl.uniform2f(u.uTexel, 1 / low.w, 1 / low.h);
        gl.uniform2f(u.uInvDst, 1 / dst.w, 1 / dst.h);
        gl.uniform1f(u.uMix, P.glowMix);
      });
    }
  }

  // --------------------------------------------------------------- shaders --
  _buildPrograms() {
    const gl = this.gl;
    const mk = (name, vs, fs, uniforms) => {
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          const log = gl.getShaderInfoLog(s); gl.deleteShader(s);
          throw new Error(`[moon:${name}] shader compile failed:\n${log}`);
        }
        return s;
      };
      const v = compile(gl.VERTEX_SHADER, vs), f = compile(gl.FRAGMENT_SHADER, fs);
      const program = gl.createProgram();
      gl.attachShader(program, v); gl.attachShader(program, f); gl.linkProgram(program);
      gl.deleteShader(v); gl.deleteShader(f);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`[moon:${name}] link failed:\n${gl.getProgramInfoLog(program)}`);
      }
      const u = {};
      for (const n of uniforms) u[n] = gl.getUniformLocation(program, n);
      return { program, u };
    };
    this._prog = {
      star: mk('star', STAR_VS, STAR_FS, ['uDpr', 'uFade', 'uGain']),
      moon: mk('moon', FULLSCREEN_VS, MOON_FS, [
        'uCenter', 'uRadius', 'uViewFromBody', 'uBodyFromView', 'uColor', 'uSlopeX', 'uSlopeY',
        'uLight', 'uSurge', 'uRelief', 'uSlopeMax', 'uLonOffset', 'uSat', 'uMoonGain']),
      glowDown: mk('glowDown', FULLSCREEN_VS, GLOW_DOWN_FS, ['uSrc', 'uTexel', 'uInvDst']),
      glowUp: mk('glowUp', FULLSCREEN_VS, GLOW_UP_FS, ['uDown', 'uLow', 'uTexel', 'uInvDst', 'uMix']),
      comp: mk('composite', FULLSCREEN_VS, COMPOSITE_FS, ['uScene', 'uGlowTex', 'uRes', 'uExposure', 'uVignette', 'uGlow']),
    };
  }

  // ---------------------------------------------------------------- assets --
  async _fetchBitmap(url) {
    const res = await fetch(this._base + url, { signal: this._abort.signal });
    if (!res.ok) throw new Error(`${url} -> ${res.status}`);
    const blob = await res.blob();
    // 'none': no colour-space conversion, so the 8-bit values reach the GPU untouched.
    return createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  }

  _makeTexture(bitmap, { srgb }) {
    const gl = this.gl;
    const w = bitmap.width, h = bitmap.height;
    const levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texStorage2D(gl.TEXTURE_2D, levels, srgb ? gl.SRGB8_ALPHA8 : gl.R8, w, h);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, srgb ? gl.RGBA : gl.RED, gl.UNSIGNED_BYTE, bitmap);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);          // longitude wraps
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);   // poles do not
    if (this._aniso) {
      const max = gl.getParameter(this._aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
      gl.texParameterf(gl.TEXTURE_2D, this._aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
    }
    const bytes = w * h * (srgb ? 4 : 1) * MIP_OVERHEAD;
    return { tex, bytes };
  }

  async _loadTier(name, { yieldBetween = false } = {}) {
    const t = this.index.tiers[name];
    const [c, sx, sy] = await Promise.all([t.color.url, t.slopeX.url, t.slopeY.url].map((u) => this._fetchBitmap(u)));
    const closeAll = () => { c.close(); sx.close(); sy.close(); };
    if (this.disposed || this.lost) { closeAll(); return; }
    const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
    const gl = this.gl;
    const nc = this._makeTexture(c, { srgb: true });
    c.close();
    if (yieldBetween) {
      await nextFrame();
      if (this.disposed || this.lost) { gl.deleteTexture(nc.tex); sx.close(); sy.close(); return; }
    }
    const nx = this._makeTexture(sx, { srgb: false });
    sx.close();
    if (yieldBetween) {
      await nextFrame();
      if (this.disposed || this.lost) { gl.deleteTexture(nc.tex); gl.deleteTexture(nx.tex); sy.close(); return; }
    }
    const ny = this._makeTexture(sy, { srgb: false });
    sy.close();
    if (this.disposed || this.lost) { gl.deleteTexture(nc.tex); gl.deleteTexture(nx.tex); gl.deleteTexture(ny.tex); return; }
    // Swap only after the new set is complete, then free the old one.
    for (const old of Object.values(this._tex)) if (old) gl.deleteTexture(old);
    this._tex = { color: nc.tex, sx: nx.tex, sy: ny.tex };
    this._texBytes = nc.bytes + nx.bytes + ny.bytes;
    this.tier = name;
    this.tierW = t.width;
  }

  async _loadStars() {
    const res = await fetch(this._base + this.index.stars.url, { signal: this._abort.signal });
    if (!res.ok) throw new Error(`stars -> ${res.status}`);
    const dv = new DataView(await res.arrayBuffer());
    if (dv.getUint32(0, false) !== 0x53545231) throw new Error('bad stars file'); // 'STR1'
    const n = dv.getUint32(4, true);
    const raw = new Float32Array(n * 6); // ra, dec, brightness, r, g, b
    for (let i = 0, o = 8; i < n; i++, o += 12) {
      const mag = dv.getUint8(o + 8) / 20 - 2;
      // Power-law in flux, compressed for display: most stars faint, a few bright.
      const k = Math.min(1, Math.max(0, (6.5 - mag) * 0.4 / 2.6));
      const b = 0.22 + 0.78 * Math.pow(k, 1.8);
      raw[i * 6] = dv.getFloat32(o, true);
      raw[i * 6 + 1] = dv.getFloat32(o + 4, true);
      raw[i * 6 + 2] = b;
      raw[i * 6 + 3] = dv.getUint8(o + 9) / 255;
      raw[i * 6 + 4] = dv.getUint8(o + 10) / 255;
      raw[i * 6 + 5] = dv.getUint8(o + 11) / 255;
    }
    this._starRaw = raw;
    this._starCount = n;
  }

  /** Project the catalogue onto the screen once per resize. The sky is fixed: it never moves with the Moon. */
  _uploadStarGeometry() {
    const gl = this.gl;
    if (!gl || !this._starRaw) return;
    const { starCenterRaDeg: ra0d, starCenterDecDeg: dec0d, starFovDeg } = this.p;
    const ra0 = ra0d * Math.PI / 180, dec0 = dec0d * Math.PI / 180;
    const f = [Math.cos(dec0) * Math.cos(ra0), Math.cos(dec0) * Math.sin(ra0), Math.sin(dec0)];
    // right = normalize(zAxis x f), up = f x right
    let r = [-f[1], f[0], 0]; const rl = Math.hypot(r[0], r[1]) || 1; r = [r[0] / rl, r[1] / rl, 0];
    const u = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]];
    const halfTan = Math.tan(starFovDeg * Math.PI / 360);
    const sx = this.H / this.W / halfTan, sy = 1 / halfTan; // NDC per unit of gnomonic coordinate
    const out = new Float32Array(this._starCount * 6);
    let m = 0;
    const src = this._starRaw;
    for (let i = 0; i < this._starCount; i++) {
      const ra = src[i * 6], dec = src[i * 6 + 1];
      const d = [Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec)];
      const z = d[0] * f[0] + d[1] * f[1] + d[2] * f[2];
      if (z < 0.2) continue;
      const x = (d[0] * r[0] + d[1] * r[1] + d[2] * r[2]) / z * sx;
      const y = (d[0] * u[0] + d[1] * u[1] + d[2] * u[2]) / z * sy;
      if (x < -1.02 || x > 1.02 || y < -1.02 || y > 1.02) continue;
      out[m * 6] = x; out[m * 6 + 1] = y;
      out[m * 6 + 2] = src[i * 6 + 2]; out[m * 6 + 3] = src[i * 6 + 3];
      out[m * 6 + 4] = src[i * 6 + 4]; out[m * 6 + 5] = src[i * 6 + 5];
      m++;
    }
    if (!this._starBuf) {
      this._starBuf = gl.createBuffer();
      this._starVao = gl.createVertexArray();
      gl.bindVertexArray(this._starVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this._starBuf);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 24, 8);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 24, 12);
      gl.bindVertexArray(null);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this._starBuf);
    gl.bufferData(gl.ARRAY_BUFFER, out.subarray(0, m * 6), gl.STATIC_DRAW);
    this._visibleStars = m;
  }

  // ---------------------------------------------------------------- render --
  _updateMatrices() {
    let m00, m01, m02, m10, m11, m12, m20, m21, m22;
    if (this._quat) {
      const [x, y, z, w] = this._quat;
      const xx = x * x, yy = y * y, zz = z * z;
      const xy = x * y, xz = x * z, yz = y * z;
      const wx = w * x, wy = w * y, wz = w * z;
      m00 = 1 - 2 * (yy + zz); m01 = 2 * (xy - wz);     m02 = 2 * (xz + wy);
      m10 = 2 * (xy + wz);     m11 = 1 - 2 * (xx + zz); m12 = 2 * (yz - wx);
      m20 = 2 * (xz - wy);     m21 = 2 * (yz + wx);     m22 = 1 - 2 * (xx + yy);
    } else {
      // M = Rx(pitch) * Ry(yaw), body -> view. Positive yaw moves the surface to the right
      // (eastward spin). Positive pitch tips the north pole toward the viewer.
      const cy = Math.cos(this._yaw), sy = Math.sin(this._yaw);
      const cp = Math.cos(this._pitch), sp = Math.sin(this._pitch);
      m00 = cy;       m01 = 0;  m02 = sy;
      m10 = sp * sy;  m11 = cp; m12 = -sp * cy;
      m20 = -cp * sy; m21 = sp; m22 = cp * cy;
    }
    const a = this._viewFromBody, b = this._bodyFromView;
    // GL wants column-major: element (row, col) -> [col * 3 + row].
    a[0] = m00; a[1] = m10; a[2] = m20; a[3] = m01; a[4] = m11; a[5] = m21; a[6] = m02; a[7] = m12; a[8] = m22;
    // Orthonormal, so the inverse is the transpose.
    b[0] = m00; b[1] = m01; b[2] = m02; b[3] = m10; b[4] = m11; b[5] = m12; b[6] = m20; b[7] = m21; b[8] = m22;
  }

  render() {
    const gl = this.gl;
    if (!gl || !this.ready || this.lost) return;
    const now = performance.now();
    const s = this._stats;
    if (s.last) {
      const dt = now - s.last;
      s.fps += (1000 / Math.max(dt, 1) - s.fps) * 0.08;
      if (dt > 25) s.slow++;
    }
    s.last = now; s.frames++;

    this._updateMatrices();
    const W = this.W, H = this.H, P = this.p;
    const radius = P.radiusFrac * Math.min(W, H) * this._zoom;
    const cx = W / 2, cy = H / 2;

    // ---- scene pass (linear) ----
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._fbo);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // stars: additive
    if (this._visibleStars && this._revealStars > 0) {
      const st = this._prog.star;
      gl.useProgram(st.program);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      gl.uniform1f(st.u.uDpr, this._effDpr);
      gl.uniform1f(st.u.uFade, this._revealStars);
      gl.uniform1f(st.u.uGain, P.starGain);
      gl.bindVertexArray(this._starVao);
      gl.drawArrays(gl.POINTS, 0, this._visibleStars);
    }

    // moon: premultiplied-over, scissored to the disc's bounding box
    if (this._tex.color && this._revealMoon > 0) {
      const mo = this._prog.moon;
      gl.useProgram(mo.program);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.SCISSOR_TEST);
      const x0 = Math.max(0, Math.floor(cx - radius - 4)), y0 = Math.max(0, Math.floor(cy - radius - 4));
      const x1 = Math.min(W, Math.ceil(cx + radius + 4)), y1 = Math.min(H, Math.ceil(cy + radius + 4));
      gl.scissor(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this._tex.color);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this._tex.sx);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this._tex.sy);
      const u = mo.u;
      gl.uniform1i(u.uColor, 0); gl.uniform1i(u.uSlopeX, 1); gl.uniform1i(u.uSlopeY, 2);
      gl.uniform2f(u.uCenter, cx, cy);
      gl.uniform1f(u.uRadius, radius);
      gl.uniformMatrix3fv(u.uViewFromBody, false, this._viewFromBody);
      gl.uniformMatrix3fv(u.uBodyFromView, false, this._bodyFromView);
      const ph = P.phaseDeg * Math.PI / 180;
      gl.uniform3f(u.uLight, Math.sin(ph), 0, Math.cos(ph)); // light from the camera, offset by the phase angle
      const g = Math.abs(ph);
      const surge = (1 + P.surgeB0 / (1 + Math.tan(g / 2) / P.surgeH)) / (1 + P.surgeB0);
      gl.uniform1f(u.uSurge, surge);
      gl.uniform1f(u.uRelief, P.relief);
      gl.uniform1f(u.uSlopeMax, P.slopeMax);
      gl.uniform1f(u.uLonOffset, P.lonOffset);
      gl.uniform1f(u.uSat, P.sat);
      gl.uniform1f(u.uMoonGain, P.moonGain * this._revealMoon);
      gl.bindVertexArray(this._emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.SCISSOR_TEST);
    }

    // ---- glow (glare pyramid) ----
    const glowAmt = this._revealMoon;           // glow ramps up with the Moon's reveal
    this._renderGlow();

    // ---- composite to screen ----
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    const co = this._prog.comp;
    gl.useProgram(co.program);
    this._bindTex(0, this._sceneTex); this._bindTex(1, this._glow.up[0].tex);
    gl.uniform1i(co.u.uScene, 0); gl.uniform1i(co.u.uGlowTex, 1);
    gl.uniform1f(co.u.uGlow, P.glow * glowAmt);
    gl.uniform2f(co.u.uRes, W, H);
    gl.uniform1f(co.u.uExposure, P.exposure);
    gl.uniform1f(co.u.uVignette, P.vignette);
    gl.bindVertexArray(this._emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
