// Flower player: WebP frame packs drawn on one WebGL quad. No <video> seeking, no Three.js.
import FRAMES from '../build/frames_index.json';
import { getModeConfig, nextMode, otherMode, isValidMode } from '../static/js/modes/registry.js';
import { fetchModes, fetchManifest } from '../static/js/modes/manifest.js';
import { Toast } from '../static/js/ui/Toast.js';
import { Deck } from './framepack.js';
import { MoonMode } from './modes/moon/MoonMode.js';
import { palmRollFromLandmarks } from './modes/moon/MoonController.js';

// ---------------------------------------------------------------- tuning
const LOOP_START = 3.0;          // tail loops from this time (s) back to itself
const HAND_MAX_SPEED = 6;        // max hand-scrub speed, x real time
const SPRING_K = 240;            // bloom spring stiffness (lower = softer)
const SPRING_C = 28;             // bloom spring damping
const BLOOM_FILTER = [2.6, 0.25, 1.0]; // OneEuro minCutoff, beta, dCutoff (lower minCutoff = smoother)
const CROSSFADE_MS = 280;
const CACHE_BYTES = (navigator.deviceMemory && navigator.deviceMemory <= 2 ? 90 : 140) * 1024 * 1024;

// ---------------------------------------------------------------- config / DOM
const APP_CFG = JSON.parse(document.getElementById('appConfig')?.textContent || '{}');
const ENABLE_ROSE = Boolean(APP_CFG.enableRose);
const DEFAULT_MODE = APP_CFG.defaultMode || 'tulip';
const MEDIA_BASE_URL = (APP_CFG.mediaBaseUrl || '').replace(/\/+$/, '');
const URL_PARAMS = new URLSearchParams(location.search);
const DEBUG = URL_PARAMS.get('debug') === '1';
const FPS = FRAMES.fps || 30;

let savedMode = null;
try { savedMode = localStorage.getItem('flower_mode'); } catch (_) { }
const rawMode = URL_PARAMS.get('mode');
let startMode = isValidMode(rawMode) ? rawMode : (isValidMode(savedMode) ? savedMode : DEFAULT_MODE);
if ((!ENABLE_ROSE || !FRAMES.rose) && startMode === 'rose') startMode = 'tulip';

const $ = (id) => document.getElementById(id);
const canvas = $('tulipWebgl'), viewport = $('viewport'), moonContainer = $('moonContainer');
const restartBtn = $('restartBtn'), speedBtn = $('speedBtn'), speedLabel = $('speedLabel');
const handCamBtn = $('handCamBtn'), handCamLabel = $('handCamLabel');
const soundBtn = $('soundBtn'), soundLabel = $('soundLabel'), bgAudio = $('bgAudio');
const handGuideModal = $('handGuideModal'), handGuideTitle = $('handGuideTitle'), handGuideSub = $('handGuideSub');
const handGuideSteps = $('handGuideSteps'), handGuideProceed = $('handGuideProceed'), handGuideCredit = $('handGuideCredit');
const sceneSwitcher = $('sceneSwitcher'), sceneIndicator = $('sceneIndicator');
const sceneBtns = sceneSwitcher ? [...sceneSwitcher.querySelectorAll('.scene-btn')] : [];
const toast = new Toast($('errorToast'));
const controlsPill = $('controlsPill');
const bloomHud = $('bloomHud'), bloomText = $('bloomText');
const gestureHint = $('gestureHint');
const handCamPip = $('handCamPip'), webcamVideo = $('webcamVideo'), handCanvas = $('handCanvas');
const handCtx = handCanvas.getContext('2d'), handStatus = $('handStatus');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function pickTier() {
  const q = URL_PARAMS.get('tier');
  if (q === 'sd' || q === 'hd') return q;
  const c = navigator.connection;
  const slow = c && (c.saveData || /2g|3g/.test(c.effectiveType || ''));
  return (slow || (navigator.deviceMemory && navigator.deviceMemory <= 2)) ? 'sd' : 'hd';
}
let TIER = pickTier();

// ---------------------------------------------------------------- state
let modeCfg = getModeConfig(startMode);
let moonMode = null;
const isRealtime = (m = S.mode) => getModeConfig(m).kind === 'realtime';
const S = {
  mode: startMode, aspect: '', deck: null,
  phase: 'LOADING',            // LOADING | INTRO | LOOP | SCRUB | SWITCHING | REALTIME
  t: 0,                        // intro time (s)
  tt: 0,                       // tail time (s)
  speed: 1, paused: false,
  scrubTarget: 0, scrubRate: Infinity,
  sw: null, pendingAspect: null, prefetch: null,
  idxVel: 0, lastIdx: -1, dir: 1, stalled: false,
  roseAvailable: ENABLE_ROSE && Boolean(FRAMES.rose),
  moonAvailable: false,
};
const hand = {
  active: false, mp: null, worker: null, workerReady: false, useWorker: false,
  busy: false, stride: 1, n: 0, results: 0, hz: 0, infMs: 0, lastHzAt: 0,
  calStart: 0, calMin: 1, calMax: 0, lastFiltered: 0,
  val: 0, vel: 0, valAt: 0, lastSeenAt: 0, lastPipAt: 0,
};
let bloomStart = modeCfg.bloomStartSec, bloomEnd = modeCfg.bloomEndSec;
const bloomSpring = { val: 0, vel: 0 };
let targetBloomNorm = 0;

const neededAspect = () => (innerWidth >= innerHeight ? 'landscape' : 'portrait');
const zoomFor = (mode, aspect) => { const c = getModeConfig(mode); return aspect === 'landscape' ? (c.zoomLandscape || 1) : (c.zoomPortrait || 1); };

function makeDeck(mode, aspect) {
  const m = FRAMES[mode] && FRAMES[mode][aspect];
  if (!m) return null;
  const set = m[TIER] || m.hd || m.sd;
  if (!set || !set.intro) return null;
  const opts = { baseUrl: MEDIA_BASE_URL, cacheBytes: CACHE_BYTES, onError: (e) => toast.show('Download failed (' + e.message + ')', () => { toast.hide(); retryDownloads(mode); }) };
  return new Deck(mode, aspect, set, FPS, zoomFor(mode, aspect), opts);
}
function retryDownloads(failedMode) { // rebuild the current deck or retry failed mode switch
  if (failedMode && failedMode !== S.mode) {
    if (S.phase === 'SWITCHING' && S.sw) { S.sw.deck.dispose(); S.sw = null; switchingTarget = null; S.phase = 'INTRO'; setSwitcherBusy(false); }
    switchMode(failedMode);
    return;
  }
  const old = S.deck; if (!old) return;
  const d = makeDeck(S.mode, S.aspect); if (!d) return;
  d.start(S.phase === 'LOOP'); S.deck = d; old.dispose();
}

const introT = () => (S.phase === 'LOOP' ? S.deck.dur : S.t);

// ---------------------------------------------------------------- WebGL
class Gfx {
  constructor(cv) {
    const gl = cv.getContext('webgl', { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
    if (!gl) throw new Error('WebGL unavailable');
    this.gl = gl; this.cv = cv; this.last = [null, null];
    const vs = 'attribute vec2 p;varying vec2 vUv;void main(){vUv=p*0.5+0.5;gl_Position=vec4(p,0.0,1.0);}';
    const fs = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 vUv;
uniform sampler2D uA; uniform sampler2D uB;
uniform vec2 uView; uniform vec2 uSizeA; uniform vec2 uSizeB;
uniform float uZoomA; uniform float uZoomB; uniform float uMix;
vec2 coverUv(vec2 uv, vec2 view, vec2 tex, float zoom){
  float va = view.x / max(view.y, 1.0), ta = tex.x / max(tex.y, 1.0);
  vec2 s = vec2(1.0);
  if (va > ta) s.y = ta / va; else s.x = va / ta;
  return ((uv - 0.5) * s) / max(zoom, 0.5) + 0.5;
}
vec3 samp(sampler2D t, vec2 uv){
  vec2 c = clamp(uv, 0.003, 0.997);
  if (uv.y < 0.003 && c.x > 0.30 && c.x < 0.70) {
    vec3 l = texture2D(t, vec2(0.22, 1.0 - 0.008)).rgb;
    vec3 r = texture2D(t, vec2(0.78, 1.0 - 0.008)).rgb;
    return mix(l, r, (c.x - 0.30) / 0.40);
  }
  return texture2D(t, vec2(c.x, 1.0 - c.y)).rgb;
}
void main(){
  vec3 col = samp(uA, coverUv(vUv, uView, uSizeA, uZoomA));
  if (uMix > 0.001) col = mix(col, samp(uB, coverUv(vUv, uView, uSizeB, uZoomB)), uMix);
  gl_FragColor = vec4(col, 1.0);
}`;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(pr, 0, 'p'); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.u = {};['uA', 'uB', 'uView', 'uSizeA', 'uSizeB', 'uZoomA', 'uZoomB', 'uMix'].forEach((n) => { this.u[n] = gl.getUniformLocation(pr, n); });
    gl.uniform1i(this.u.uA, 0); gl.uniform1i(this.u.uB, 1);
    this.tex = [0, 1].map((i) => {
      const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    });
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (gl.UNPACK_COLORSPACE_CONVERSION_WEBGL) gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    cv.addEventListener('webglcontextlost', (e) => e.preventDefault());
    cv.addEventListener('webglcontextrestored', () => location.reload());
    this.resize();
  }
  resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2.5);
    const w = Math.max(1, Math.round(innerWidth * dpr)), h = Math.max(1, Math.round(innerHeight * dpr));
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
    this.gl.viewport(0, 0, w, h);
  }
  /** returns true if a new texture upload happened */
  set(slot, bmp, w, h, zoom) {
    const gl = this.gl;
    const sizeU = slot ? this.u.uSizeB : this.u.uSizeA;
    gl.uniform2f(sizeU, w, h); gl.uniform1f(slot ? this.u.uZoomB : this.u.uZoomA, zoom);
    if (this.last[slot] === bmp) return false;
    gl.activeTexture(gl.TEXTURE0 + slot); gl.bindTexture(gl.TEXTURE_2D, this.tex[slot]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    this.last[slot] = bmp;
    return true;
  }
  draw(mix) {
    const gl = this.gl;
    gl.uniform2f(this.u.uView, this.cv.width, this.cv.height);
    gl.uniform1f(this.u.uMix, mix);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
let gfx;
try { gfx = new Gfx(canvas); } catch (e) { console.error(e); toast.show('WebGL is required for this animation.'); }
let needsRender = true;
addEventListener('resize', () => { if (gfx) gfx.resize(); needsRender = true; scheduleAspectCheck(); updateSceneIndicator(S.mode); });
addEventListener('orientationchange', () => setTimeout(() => { if (gfx) gfx.resize(); needsRender = true; scheduleAspectCheck(); updateSceneIndicator(S.mode); }, 150));

// ---------------------------------------------------------------- audio
const audio = { src: '', mutedByUser: false, cache: {} };
function updateSoundBtn() {
  if (!soundBtn || !bgAudio) return;
  const playing = !audio.mutedByUser && !bgAudio.paused;
  const txt = audio.mutedByUser ? 'Muted' : (playing ? 'Sound On' : 'Sound');
  if (soundLabel) soundLabel.textContent = txt;
  soundBtn.classList.toggle('active', playing);
  soundBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
}
function tryPlayAudio() {
  if (!bgAudio || !audio.src || audio.mutedByUser || document.hidden) { updateSoundBtn(); return; }
  bgAudio.loop = true;
  const p = bgAudio.play();
  if (p && p.then) p.then(updateSoundBtn).catch(updateSoundBtn); else updateSoundBtn();
}
function setAudioSource(url) {
  if (!bgAudio || !url) return;
  if (audio.src !== url) { audio.src = url; bgAudio.src = url; bgAudio.loop = true; bgAudio.currentTime = 0; bgAudio.load(); }
  tryPlayAudio();
}
function loadAudioFor(mode) {
  if (audio.cache[mode]) { setAudioSource(audio.cache[mode]); return Promise.resolve(); }
  return fetchManifest(mode).then((m) => {
    if (m && m.audio) { audio.cache[mode] = m.audio; if (S.mode === mode || switchingTarget === mode) setAudioSource(m.audio); }
  }).catch((e) => console.warn('Audio manifest failed:', e));
}
function prefetchAudioManifests() {
  ['tulip', 'rose', 'moon'].forEach((m) => {
    if (isModeEnabled(m) && !audio.cache[m]) {
      fetchManifest(m).then((res) => { if (res && res.audio) audio.cache[m] = res.audio; }).catch(() => { });
    }
  });
}
if (bgAudio) {
  bgAudio.loop = true; bgAudio.volume = 0.85;
  bgAudio.addEventListener('canplay', () => {
    if (!audio.mutedByUser && audio.src && bgAudio.paused && !document.hidden) tryPlayAudio();
  });
  const unlock = (e) => {
    if (soundBtn && e.target && (e.target === soundBtn || soundBtn.contains(e.target))) return;
    if (!audio.mutedByUser && audio.src && bgAudio.paused && !document.hidden) tryPlayAudio();
  };
  ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown'].forEach((n) => addEventListener(n, unlock, { capture: true, passive: true }));
}
soundBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (audio.mutedByUser || bgAudio.paused) { audio.mutedByUser = false; tryPlayAudio(); }
  else { audio.mutedByUser = true; bgAudio.pause(); updateSoundBtn(); }
  triggerControlsActive();
});

// ---------------------------------------------------------------- mode UI
function isModeEnabled(m) {
  if (m === 'tulip') return Boolean(FRAMES.tulip);
  if (m === 'rose') return S.roseAvailable;
  if (m === 'moon') return S.moonAvailable;
  return false;
}
function nextAvailableMode(mode) {
  let cur = mode;
  for (let i = 0; i < 3; i++) {
    cur = nextMode(cur);
    if (isModeEnabled(cur)) return cur;
  }
  return 'tulip';
}
function updateSceneIndicator(mode) {
  if (!sceneIndicator || !sceneBtns.length) return;
  const btn = sceneBtns.find((b) => b.dataset.mode === mode);
  if (!btn) return;
  sceneIndicator.style.width = `${btn.offsetWidth}px`;
  sceneIndicator.style.transform = `translateX(${btn.offsetLeft - 2}px)`;
}
function setSwitcherBusy(busy) {
  sceneBtns.forEach((b) => {
    b.disabled = busy;
    if (busy) b.setAttribute('aria-busy', 'true');
    else b.removeAttribute('aria-busy');
  });
}
function applyModeUI(mode) {
  const cfg = getModeConfig(mode);
  const r = document.documentElement.style;
  r.setProperty('--accent', cfg.accent); r.setProperty('--accent-dark', cfg.accentDark); r.setProperty('--accent-glow', cfg.accentGlow);
  document.title = cfg.title;
  modeCfg = cfg; bloomStart = cfg.bloomStartSec; bloomEnd = cfg.bloomEndSec;
  document.body.classList.toggle('theme-dark', isRealtime(mode));
  sceneBtns.forEach((b) => {
    const m = b.dataset.mode;
    const active = m === mode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
    if (m === 'rose') b.style.display = S.roseAvailable ? '' : 'none';
    if (m === 'moon') b.style.display = S.moonAvailable ? '' : 'none';
  });
  requestAnimationFrame(() => updateSceneIndicator(mode));
  if (soundBtn) soundBtn.style.display = 'flex';
  try { localStorage.setItem('flower_mode', mode); } catch (_) { }
}

// ---------------------------------------------------------------- transport
function enterLoop() {
  const d = S.deck;
  S.phase = 'LOOP';
  S.tt = d.tail ? 0 : Math.max(0, d.dur - 6);
  setProgress(1);
}
function loopBounds() {
  const d = S.deck, clip = d.tail || d.intro;
  const end = clip.frames / FPS;
  return { clip, start: d.tail ? Math.min(LOOP_START, Math.max(0, end - 1)) : Math.max(0, d.dur - 6), end };
}
function scrubTo(sec, rate = Infinity) {
  if (!S.deck || S.phase === 'SWITCHING' || S.phase === 'LOADING') return;
  const d = S.deck;
  const target = clamp(sec, 0, d.dur);
  if (S.phase !== 'SCRUB') {
    S.phase = 'SCRUB';
    S.t = Math.min(target, Math.max(0, (d.intro.avail - 1) / FPS));
  }
  S.scrubTarget = target; S.scrubRate = rate;
  needsRender = true;
}
let wheelTimer = 0;
function endScrub() {
  if (hand.active) return;
  clearTimeout(wheelTimer);
  if (S.phase === 'SCRUB') S.phase = 'INTRO';
}
function seekTo(sec) { scrubTo(sec); endScrub(); }

function restartAnimation() {
  if (hand.active) stopHandTracking();
  if (S.phase === 'SWITCHING') return;
  if (isRealtime() && moonMode) {
    moonMode.restart(); setProgress(0); showMoonHud();
    if (bgAudio && audio.src) { bgAudio.currentTime = 0; tryPlayAudio(); }
    requestWakeLock(); triggerControlsActive(); return;
  }
  if (!S.deck) return;
  clearTimeout(wheelTimer);
  targetBloomNorm = 0; bloomSpring.val = 0; bloomSpring.vel = 0;
  S.t = 0; S.tt = 0; S.phase = 'INTRO'; S.stalled = false;
  resetAdapt();
  setProgress(0); needsRender = true;
  if (bgAudio && audio.src) { bgAudio.currentTime = 0; tryPlayAudio(); }
  requestWakeLock();
  triggerControlsActive();
}

function setProgress() {}

let hudPct = -1, hudLabel = '', hudUnit = '%', hudTimeout = 0;
function showBloomHud(pct, label = 'BLOOM', persist = false, unit = '%') {
  const maxVal = unit === '°' ? 360 : 100;
  const c = Math.round(clamp(pct, 0, maxVal));
  if (c !== hudPct || label !== hudLabel || unit !== hudUnit) {
    hudPct = c; hudLabel = label; hudUnit = unit;
    bloomText.textContent = `${label}: ${c}${unit}`;
  }
  if (!bloomHud.classList.contains('visible')) bloomHud.classList.add('visible');
  if (!hand.active && !persist) {
    clearTimeout(hudTimeout);
    hudTimeout = setTimeout(() => bloomHud.classList.remove('visible'), 1300);
  }
}
function showMoonHud(persist = false) {
  if (!moonMode) return;
  const deg = moonMode.getAngleDeg();
  const z = moonMode.getZoom ? moonMode.getZoom() : 1;
  const text = (hand.active && moonHand.grab)
    ? (moonHand.edge ? `Spin 360° · ${deg}°` : `Orbiting · ${deg}°`)
    : (z > 1.06 ? `Zoom ${z.toFixed(1)}x` : `Orbiting · ${deg}°`);
  if (text !== hudLabel) {
    hudLabel = text; hudPct = deg; hudUnit = '°';
    bloomText.textContent = text;
  }
  if (!bloomHud.classList.contains('visible')) bloomHud.classList.add('visible');
  if (!hand.active && !persist) {
    clearTimeout(hudTimeout);
    hudTimeout = setTimeout(() => bloomHud.classList.remove('visible'), 1300);
  }
}
const bloomNormFor = (sec) => clamp((sec - bloomStart) / (bloomEnd - bloomStart), 0, 1);

// speed
const speedSteps = [0.5, 1.0, 1.5, 2.0]; let speedIdx = 1;
function setSpeed(i, spd) {
  speedIdx = i; S.speed = spd;
  if (speedLabel) speedLabel.textContent = spd.toFixed(1) + 'x';
  if (isRealtime() && moonMode) moonMode.setSpeed(spd);
}
speedBtn.addEventListener('click', (e) => { e.stopPropagation(); const i = (speedIdx + 1) % speedSteps.length; setSpeed(i, speedSteps[i]); triggerControlsActive(); });
restartBtn.addEventListener('click', (e) => { e.stopPropagation(); restartAnimation(); });

// controls fade
let idleTimer = 0;
function triggerControlsActive() {
  controlsPill.classList.remove('faded');
  clearTimeout(idleTimer);
  if (!hand.active) idleTimer = setTimeout(() => controlsPill.classList.add('faded'), 3500);
}
addEventListener('mousemove', triggerControlsActive);
addEventListener('touchstart', triggerControlsActive, { passive: true });

// wake lock / visibility
let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock && !document.hidden) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch (_) { }
}
document.addEventListener('visibilitychange', () => {
  S.paused = document.hidden;
  if (document.hidden) { if (bgAudio) bgAudio.pause(); } else { tryPlayAudio(); requestWakeLock(); }
});

// ---------------------------------------------------------------- mode switch
function prefetchOther() {
  const target = nextAvailableMode(S.mode);
  if (isRealtime(S.mode) || isRealtime(target) || !isModeEnabled(target) || target === S.mode) return;
  if (S.prefetch && S.prefetch.mode === target && S.prefetch.aspect === S.aspect) return;
  if (S.prefetch) S.prefetch.deck.dispose();
  const deck = makeDeck(target, S.aspect);
  if (!deck) { S.prefetch = null; return; }
  deck.intro.start();
  S.prefetch = { mode: target, aspect: S.aspect, deck };
}
let switchSeq = 0;
let switchingTarget = null;
async function switchToMoon(seq) {
  const prevMode = S.mode;
  const prevPhase = S.phase === 'SWITCHING' ? 'INTRO' : S.phase;
  S.phase = 'SWITCHING';
  toast.hide();
  // Free old flower downloads/decoders immediately so Moon gets 100% of network and CPU.
  if (S.deck) { S.deck.dispose(); S.deck = null; }
  if (S.pendingAspect) { S.pendingAspect.deck.dispose(); S.pendingAspect = null; }
  if (S.prefetch) { S.prefetch.deck.dispose(); S.prefetch = null; }
  loadAudioFor('moon');
  moonContainer.style.display = 'block';
  const m = new MoonMode({ container: moonContainer, indexUrl: '/data/manifest/moon.json', base: MEDIA_BASE_URL, search: location.search });
  try {
    await m.mount();
  } catch (e) {
    console.error(e);
    moonContainer.style.display = 'none';
    if (seq !== switchSeq) return;
    switchingTarget = null;
    if (!isRealtime(prevMode)) {
      S.aspect = neededAspect();
      const restored = makeDeck(prevMode, S.aspect);
      if (restored) { restored.start(); S.deck = restored; }
    }
    S.mode = prevMode;
    S.phase = prevPhase;
    applyModeUI(prevMode);
    toast.show('Could not load Moon mode.');
    return;
  }
  if (seq !== switchSeq) {
    await m.unmount({ immediate: true });
    return;
  }
  switchingTarget = null;
  moonMode = m;
  moonMode.setSpeed(S.speed);
  S.mode = 'moon'; S.phase = 'REALTIME';
  applyModeUI('moon');
  setProgress(moonMode.getProgress());
  if (hand.active) showHandGuide('moon');
}
async function switchFromMoon(target, seq) {
  S.phase = 'SWITCHING';
  toast.hide();
  S.aspect = neededAspect();
  let deck;
  if (S.prefetch && S.prefetch.mode === target && S.prefetch.aspect === S.aspect) { deck = S.prefetch.deck; S.prefetch = null; }
  else deck = makeDeck(target, S.aspect);
  if (!deck) {
    if (seq !== switchSeq) return;
    switchingTarget = null;
    S.phase = 'REALTIME';
    applyModeUI('moon');
    toast.show('That animation is not available yet.');
    return;
  }
  // Stop Moon's RAF loop & downloads immediately and start flower download in parallel.
  const leavingMoon = moonMode;
  moonMode = null;
  const unmountP = leavingMoon ? leavingMoon.unmount({ immediate: true }) : Promise.resolve();
  hideHandGuide();
  deck.start();
  const t0 = performance.now();
  while (seq === switchSeq && deck.intro.avail < 1 && !deck.intro.complete && performance.now() - t0 < 15000) {
    await new Promise((r) => setTimeout(r, 16));
  }
  if (seq !== switchSeq) {
    deck.dispose();
    await unmountP;
    if (seq === switchSeq) moonContainer.style.display = 'none';
    return;
  }
  if (deck.intro.avail >= 1) {
    deck.intro.want(0, 1, 1);
    const d0 = performance.now();
    while (seq === switchSeq && !deck.intro.get(0) && performance.now() - d0 < 1000) {
      await new Promise((r) => setTimeout(r, 16));
    }
  }
  if (seq !== switchSeq) {
    deck.dispose();
    await unmountP;
    return;
  }
  const b0 = deck.intro.get(0);
  if (b0 && gfx) { gfx.set(0, b0, deck.intro.w, deck.intro.h, deck.zoom); gfx.draw(0); }
  await unmountP;
  if (seq !== switchSeq) {
    deck.dispose();
    return;
  }
  moonContainer.style.display = 'none';
  switchingTarget = null;
  S.deck = deck; S.mode = target; S.t = 0; S.tt = 0; S.lastIdx = -1; S.stalled = false;
  S.phase = hand.active ? 'SCRUB' : 'INTRO';
  S.scrubTarget = 0; S.scrubRate = HAND_MAX_SPEED;
  resetAdapt();
  applyModeUI(target);
  loadAudioFor(target);
  if (hand.active) { targetBloomNorm = 0; bloomSpring.val = 0; bloomSpring.vel = 0; showHandGuide(target); }
  setProgress(0); needsRender = true;
}
function switchMode(target) {
  if (!isModeEnabled(target) || S.phase === 'LOADING') return;
  if (target === S.mode && !switchingTarget && S.phase !== 'SWITCHING') return;
  if (target === switchingTarget) return;
  if (S.sw) { S.sw.deck.dispose(); S.sw = null; }
  const seq = ++switchSeq;
  switchingTarget = target;
  applyModeUI(target);
  loadAudioFor(target);
  if (isRealtime(target)) { switchToMoon(seq); return; }
  if (isRealtime(S.mode) || moonMode) { switchFromMoon(target, seq); return; }
  let deck;
  if (S.prefetch && S.prefetch.mode === target && S.prefetch.aspect === S.aspect) { deck = S.prefetch.deck; S.prefetch = null; }
  else deck = makeDeck(target, S.aspect);
  if (!deck) { switchingTarget = null; applyModeUI(S.mode); toast.show('That animation is not available yet.'); return; }
  if (S.deck) S.deck.pause();
  deck.start();
  if (deck.intro.avail >= 1) deck.intro.want(0, 1, 1);
  toast.hide();
  S.sw = { deck, target, since: performance.now(), t0: 0, before: S.phase === 'SWITCHING' ? 'INTRO' : S.phase };
  S.phase = 'SWITCHING';
  needsRender = true;
}
function finishSwitch(ok) {
  const sw = S.sw; S.sw = null;
  switchingTarget = null;
  if (!ok) {
    sw.deck.dispose();
    S.phase = sw.before;
    if (S.deck) S.deck.resume();
    applyModeUI(S.mode);
    toast.show('Could not load the other animation.', () => { toast.hide(); switchMode(sw.target); });
    return;
  }
  const old = S.deck;
  S.deck = sw.deck; S.mode = sw.target; S.t = 0; S.tt = 0; S.lastIdx = -1; S.stalled = false;
  S.phase = hand.active ? 'SCRUB' : 'INTRO';
  S.scrubTarget = 0; S.scrubRate = HAND_MAX_SPEED;
  if (old) old.dispose();
  if (S.pendingAspect) { S.pendingAspect.deck.dispose(); S.pendingAspect = null; }
  resetAdapt();
  applyModeUI(S.mode);
  loadAudioFor(S.mode);
  prefetchAudioManifests();
  scheduleHandPrewarm();
  if (bgAudio && audio.src) bgAudio.currentTime = 0;
  if (hand.active) { targetBloomNorm = 0; bloomSpring.val = 0; bloomSpring.vel = 0; showHandGuide(S.mode); }
  setProgress(0); needsRender = true;
}
sceneBtns.forEach((btn) => {
  btn.addEventListener('click', (e) => { e.stopPropagation(); switchMode(btn.dataset.mode); triggerControlsActive(); });
  btn.addEventListener('mouseenter', prefetchOther);
  btn.addEventListener('focus', prefetchOther);
});

// ---------------------------------------------------------------- orientation / aspect change
let aspectTimer = 0;
function scheduleAspectCheck() { clearTimeout(aspectTimer); aspectTimer = setTimeout(checkAspect, 200); }
function checkAspect() {
  if (!S.deck || S.phase === 'SWITCHING' || S.phase === 'LOADING') return;
  const a = neededAspect();
  if (a === S.aspect) { if (S.pendingAspect) { S.pendingAspect.deck.dispose(); S.pendingAspect = null; } return; }
  if (S.pendingAspect && S.pendingAspect.aspect === a) return;
  if (S.pendingAspect) S.pendingAspect.deck.dispose();
  const deck = makeDeck(S.mode, a);
  if (!deck) { S.pendingAspect = null; return; }
  deck.start(S.phase === 'LOOP');
  S.pendingAspect = { aspect: a, deck };
}
function tryCommitAspect() {
  const pa = S.pendingAspect; if (!pa) return;
  const d = pa.deck;
  const inLoop = S.phase === 'LOOP';
  let ready;
  if (inLoop && d.tail) ready = d.tail.avail > LOOP_START * FPS + 20 || d.tail.complete;
  else { const i = Math.floor(introT() * FPS); ready = d.intro.avail > i + 20 || d.intro.complete; }
  if (!ready) return;
  const old = S.deck;
  S.deck = d; S.aspect = pa.aspect; S.pendingAspect = null; S.lastIdx = -1;
  if (inLoop && d.tail) S.tt = LOOP_START;
  else if (inLoop) S.tt = Math.max(0, d.dur - 6);
  old.dispose();
  if (S.prefetch) { S.prefetch.deck.dispose(); S.prefetch = null; }
  needsRender = true;
}

// ---------------------------------------------------------------- render loop
let lastNow = performance.now(), lastCheck = 0;
const stat = { frames: 0, slow: 0, ticks: 0, miss: 0, fpsAt: performance.now(), fps: 0, fpsN: 0 };

function currentFrame() {
  const d = S.deck;
  if (S.phase === 'LOOP') { const { clip } = loopBounds(); return [clip, Math.min(clip.frames - 1, Math.floor(S.tt * FPS + 1e-6))]; }
  return [d.intro, Math.min(d.intro.frames - 1, Math.floor(S.t * FPS + 1e-6))];
}

function advance(dt) {
  const d = S.deck, intro = d.intro;
  S.stalled = false;
  if (S.paused) return;
  if (S.phase === 'LOADING') {
    if (intro.avail >= Math.min(15, intro.frames) || intro.complete) S.phase = 'INTRO';
    return;
  }
  if (S.phase === 'INTRO') {
    const lim = intro.complete ? d.dur : Math.max(0, (intro.avail - 1) / FPS);
    const next = S.t + dt * S.speed;
    if (next > lim) { S.t = Math.min(S.t, lim); S.stalled = true; }
    else S.t = next;
    if (S.t >= d.dur - 0.5 / FPS && intro.complete) { enterLoop(); return; }
    setProgress(S.t / d.dur);
  } else if (S.phase === 'LOOP') {
    const { clip, start, end } = loopBounds();
    const lim = clip.complete ? Infinity : Math.max(0, (clip.avail - 1) / FPS);
    let next = S.tt + dt * S.speed;
    if (next > lim) { next = Math.min(S.tt, lim); S.stalled = true; }
    if (next >= end) next = start + ((next - end) % Math.max(0.1, end - start));
    S.tt = next;
  } else if (S.phase === 'SCRUB') {
    const lim = intro.complete ? d.dur : Math.max(0, (intro.avail - 1) / FPS);
    const target = Math.min(S.scrubTarget, lim);
    const step = S.scrubRate * dt;
    S.t += clamp(target - S.t, -step, step);
    setProgress(S.t / d.dur);
  }
}

function render(now) {
  const d = S.deck;
  let mix = 0, changed = needsRender;
  if (d) {
    const [clip, idx] = currentFrame();
    if (S.phase !== 'SWITCHING') {
      if (idx !== S.lastIdx && S.lastIdx >= 0 && Math.abs(idx - S.lastIdx) <= 60) S.dir = Math.sign(idx - S.lastIdx);
      const dir = S.dir;
      S.idxVel = Math.max(Math.abs(idx - S.lastIdx) > 60 ? 0 : Math.abs(idx - S.lastIdx), S.idxVel * 0.9);
      S.lastIdx = idx;
      const stride = Math.max(1, Math.round(S.idxVel));
      clip.want(idx, dir, stride);
      if (S.phase === 'LOOP' && clip.complete) { // warm the wrap-around target
        const { start, end } = loopBounds();
        if (S.tt > end - 0.6) { const si = Math.floor(start * FPS); for (let k = 0; k < 6; k++) clip.decode(si + k); }
      }
    }
    let bmp = clip.get(idx);
    stat.ticks++;
    if (!bmp) { stat.miss++; bmp = clip.nearest(idx); }
    if (bmp) changed = gfx.set(0, bmp, clip.w, clip.h, d.zoom) || changed;
    else if (S.phase !== 'SWITCHING') return;
  }
  if (S.phase === 'SWITCHING' && S.sw) {
    const sw = S.sw, ic = sw.deck.intro;
    ic.want(0, 1, 1);
    const b0 = ic.get(0);
    if (!sw.t0 && b0) sw.t0 = now;
    if (!sw.t0 && now - sw.since > 15000) { finishSwitch(false); return; }
    if (sw.t0) {
      mix = d ? clamp((now - sw.t0) / CROSSFADE_MS, 0, 1) : 1;
      gfx.set(1, b0, ic.w, ic.h, sw.deck.zoom);
      changed = true;
      if (mix >= 1) { gfx.draw(1); finishSwitch(true); return; }
    }
  }
  if (changed) { gfx.draw(mix); needsRender = false; stat.frames++; }
}

const adapt = { ticks: 0, miss: 0, since: performance.now(), badMs: 0 };
function resetAdapt() { adapt.badMs = 0; adapt.ticks = 0; adapt.miss = 0; adapt.since = performance.now(); }
function checkAdaptiveQuality(now) {
  if (TIER !== 'hd' || URL_PARAMS.get('tier') === 'hd' || !S.deck || S.phase === 'SWITCHING' || S.phase === 'LOADING' || S.phase === 'REALTIME') return;
  if (!S.deck.intro.complete || (S.phase === 'LOOP' && S.deck.tail && !S.deck.tail.complete)) {
    adapt.badMs = 0; adapt.ticks = 0; adapt.miss = 0; adapt.since = now; return;
  }
  const elapsed = now - adapt.since;
  if (elapsed < 500) return;
  const rate = adapt.ticks >= 15 ? adapt.miss / adapt.ticks : 0;
  adapt.badMs = rate > 0.25 ? adapt.badMs + elapsed : 0;
  adapt.ticks = 0; adapt.miss = 0; adapt.since = now;
  if (adapt.badMs >= 5000 && FRAMES[S.mode]?.[S.aspect]?.sd) {
    adapt.badMs = 0;
    TIER = 'sd';
    const d = makeDeck(S.mode, S.aspect);
    if (d) {
      const old = S.deck;
      d.start(S.phase === 'LOOP');
      S.deck = d; S.lastIdx = -1;
      old.dispose();
      needsRender = true;
    }
  }
}

function tick(now) {
  requestAnimationFrame(tick);
  const raw = now - lastNow; lastNow = now;
  const dt = clamp(raw * 0.001, 0.001, 0.05);
  if (DEBUG && raw > 25) stat.slow++;
  if (isRealtime() && moonMode && moonMode.active) {
    setProgress(moonMode.getProgress());
    if (hand.active) showMoonHud(true);
    if (DEBUG) debugTick(now);
    return;
  }
  if ((!S.deck && !(S.phase === 'SWITCHING' && S.sw)) || !gfx) return;

  // hand-driven bloom (with 50ms velocity prediction + 300ms dropout hold/ease)
  if (hand.active && S.phase !== 'SWITCHING' && S.phase !== 'LOADING') {
    const gap = now - hand.lastSeenAt;
    if (gap > 300) {
      const curNorm = bloomNormFor(introT());
      hand.val += (curNorm - hand.val) * Math.min(1, dt * 2.5);
      hand.vel = 0;
      targetBloomNorm = hand.val;
    } else {
      const predDt = Math.min(0.05, Math.max(0, (now - hand.valAt) * 0.001));
      targetBloomNorm = clamp(hand.val + hand.vel * predDt, 0, 1);
    }
    stepSpring(bloomSpring, targetBloomNorm, dt, SPRING_K, SPRING_C);
    const fullOpen = bloomSpring.val >= 0.93 && targetBloomNorm >= 0.90;
    const isAlive = S.phase === 'INTRO' || S.phase === 'LOOP';
    if (fullOpen) {
      if (S.phase === 'SCRUB') S.phase = 'INTRO';
      showBloomHud(100, 'HAND BLOOM');
    } else if (!isAlive || targetBloomNorm < 0.85) {
      const targetSec = bloomStart + bloomSpring.val * (bloomEnd - bloomStart);
      if (S.phase === 'LOOP') {
        S.phase = 'SCRUB';
        S.t = Math.min(bloomEnd, Math.max(0, (S.deck.intro.avail - 1) / FPS));
      } else if (S.phase === 'INTRO' && S.t > bloomEnd) {
        S.t = bloomEnd;
      }
      if (S.phase !== 'SCRUB' || Math.abs(S.scrubTarget - targetSec) >= 0.015) scrubTo(targetSec, HAND_MAX_SPEED);
      showBloomHud(bloomSpring.val * 100, 'HAND BLOOM');
    } else {
      showBloomHud(100, 'HAND BLOOM');
    }
  }

  advance(dt);
  if (S.phase === 'SWITCHING') needsRender = true;
  const tBefore = stat.ticks, mBefore = stat.miss;
  render(now);
  adapt.ticks += stat.ticks - tBefore;
  adapt.miss += stat.miss - mBefore;

  if (now - lastCheck > 250) {
    lastCheck = now;
    checkAdaptiveQuality(now);
    tryCommitAspect();
    // background prefetch of the other mode once our own intro is downloaded
    if ((S.phase === 'LOOP' || S.phase === 'INTRO') && S.deck.intro.complete && !S.prefetch) {
      const c = navigator.connection; if (!(c && c.saveData)) prefetchOther();
    }
  }
  if (DEBUG) debugTick(now);
}

function stepSpring(st, target, dt, k, c) {
  const d = Math.min(dt, 0.04);
  st.vel = (st.vel + (target - st.val) * k * d) * Math.exp(-c * d);
  st.val += st.vel * d;
  return st.val;
}

// ---------------------------------------------------------------- debug overlay
let dbgEl = null, dbgAt = 0;
function debugTick(now) {
  if (!dbgEl) {
    dbgEl = document.createElement('div');
    dbgEl.style.cssText = 'position:fixed;top:4px;left:4px;z-index:99;font:11px/1.35 monospace;color:#0f0;background:rgba(0,0,0,.7);padding:4px 6px;border-radius:6px;pointer-events:none;white-space:pre';
    document.body.appendChild(dbgEl);
  }
  stat.fpsN++;
  if (now - dbgAt < 500) return;
  const secs = (now - stat.fpsAt) / 1000;
  stat.fps = stat.fpsN / secs; stat.fpsAt = now; stat.fpsN = 0; dbgAt = now;
  if (isRealtime() && moonMode) {
    const st = moonMode.getStats();
    dbgEl.textContent =
      `mode moon  tier ${st ? st.tier : '?'} (target ${st ? st.targetTier : '?'})\n` +
      `fps ${st ? st.fps : 0}  slow ${st ? st.slowFrames : 0}  tex ${st ? st.texture : '-'}\n` +
      `gpuTextureMB ${st ? st.gpuTextureMB : 0}\n` +
      `hand ${hand.active ? hand.hz.toFixed(0) + ' Hz  inf ' + hand.infMs.toFixed(1) + ' ms' : 'off'}`;
    return;
  }
  const [clip] = S.deck ? currentFrame() : [null];
  dbgEl.textContent =
    `tier ${TIER}  phase ${S.phase}${S.stalled ? ' (STALL)' : ''}\n` +
    `tick fps ${stat.fps.toFixed(0)}  slow(>25ms) ${stat.slow}\n` +
    `decode-miss ${stat.ticks ? (100 * stat.miss / stat.ticks).toFixed(1) : 0}%\n` +
    `hand ${hand.active ? hand.hz.toFixed(0) + ' Hz  inf ' + hand.infMs.toFixed(1) + ' ms  stride ' + hand.stride : 'off'}\n` +
    (clip ? `cache ${clip.cache.size}/${clip.maxCache}  dl ${clip.avail}/${clip.frames}` : '');
}

// ---------------------------------------------------------------- touch / mouse gestures
let isDragging = false, dragMoved = false, dragStartX = 0, dragStartY = 0, dragStartTime = 0, pinchStartDist = 0, pinchStartTime = 0;
const touchDist = (a, b) => Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
function gestureSeek(sec, label) {
  scrubTo(sec);
  showBloomHud(bloomNormFor(sec) * 100, label);
}
viewport.addEventListener('touchstart', (e) => {
  gestureHint.classList.add('hidden');
  if (hand.active || !S.deck) return;
  if (e.touches.length === 2) {
    pinchStartDist = touchDist(e.touches[0], e.touches[1]);
    pinchStartTime = introT();
    scrubTo(pinchStartTime); dragMoved = true;
  } else if (e.touches.length === 1) {
    isDragging = true; dragMoved = false;
    dragStartX = e.touches[0].clientX; dragStartY = e.touches[0].clientY; dragStartTime = introT();
  }
  triggerControlsActive();
}, { passive: false });
viewport.addEventListener('touchmove', (e) => {
  if (hand.active || !S.deck) return;
  e.preventDefault();
  const dur = S.deck.dur;
  if (e.touches.length === 2 && pinchStartDist > 0) {
    const ratio = (touchDist(e.touches[0], e.touches[1]) - pinchStartDist) / Math.min(innerWidth, innerHeight);
    gestureSeek(clamp(pinchStartTime + ratio * 20, 0, dur), 'PINCH BLOOM');
  } else if (e.touches.length === 1 && isDragging) {
    const dx = e.touches[0].clientX - dragStartX, dy = dragStartY - e.touches[0].clientY;
    if (Math.hypot(dx, dy) > 8) {
      dragMoved = true;
      const primary = Math.abs(dx) > Math.abs(dy) ? dx : dy;
      gestureSeek(clamp(dragStartTime + (primary / (Math.max(innerWidth, innerHeight) * 0.65)) * dur, 0, dur), 'BLOOM');
    }
  }
}, { passive: false });
viewport.addEventListener('touchend', () => {
  if (hand.active) return;
  triggerControlsActive();
  if (dragMoved) endScrub();
  isDragging = false; dragMoved = false; pinchStartDist = 0;
});
viewport.addEventListener('mousedown', (e) => {
  if (hand.active || e.button !== 0 || !S.deck) return;
  isDragging = true; dragMoved = false; dragStartX = e.clientX; dragStartY = e.clientY; dragStartTime = introT();
  gestureHint.classList.add('hidden');
});
addEventListener('mousemove', (e) => {
  if (!isDragging || hand.active || !S.deck) return;
  const dx = e.clientX - dragStartX, dy = dragStartY - e.clientY;
  if (Math.hypot(dx, dy) > 6) {
    dragMoved = true;
    const primary = Math.abs(dx) > Math.abs(dy) ? dx : dy;
    const dur = S.deck.dur;
    gestureSeek(clamp(dragStartTime + (primary / (Math.max(innerWidth, innerHeight) * 0.55)) * dur, 0, dur), 'BLOOM');
  }
});
addEventListener('mouseup', () => {
  if (!isDragging || hand.active) return;
  triggerControlsActive();
  if (dragMoved) endScrub();
  isDragging = false; dragMoved = false;
});
viewport.addEventListener('wheel', (e) => {
  if (hand.active || !S.deck) return;
  e.preventDefault();
  gestureSeek(clamp(introT() + (-e.deltaY) * 0.012, 0, S.deck.dur), 'BLOOM');
  clearTimeout(wheelTimer); wheelTimer = setTimeout(endScrub, 450);
  triggerControlsActive();
}, { passive: false });

addEventListener('keydown', (e) => {
  if (e.code === 'Space' || e.code === 'KeyR') { e.preventDefault(); restartAnimation(); }
  else if (e.key === '1') setSpeed(1, 1.0);
  else if (e.key === '2') setSpeed(3, 2.0);
  else if (e.key === 'ArrowRight') {
    if (isRealtime() && moonMode) { moonMode.rotateBy(5); showMoonHud(); }
    else if (S.deck) seekTo(introT() + 0.5);
  } else if (e.key === 'ArrowLeft') {
    if (isRealtime() && moonMode) { moonMode.rotateBy(-5); showMoonHud(); }
    else if (S.deck) seekTo(introT() - 0.5);
  }
  triggerControlsActive();
});

if (moonContainer) {
  let moonPtrDown = false;
  moonContainer.addEventListener('pointerdown', () => { moonPtrDown = true; gestureHint.classList.add('hidden'); triggerControlsActive(); });
  moonContainer.addEventListener('pointermove', () => { if (moonPtrDown && isRealtime() && moonMode) showMoonHud(); });
  moonContainer.addEventListener('pointerup', () => { moonPtrDown = false; triggerControlsActive(); });
  moonContainer.addEventListener('pointercancel', () => { moonPtrDown = false; });
  moonContainer.addEventListener('wheel', () => { if (isRealtime() && moonMode) showMoonHud(); triggerControlsActive(); }, { passive: true });
}

// ---------------------------------------------------------------- hand tracking (MediaPipe legacy hands.js, main thread, adaptive rate)
class OneEuroFilter {
  constructor(minCutoff, beta, dCutoff) { this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff; this.reset(); }
  alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / Math.max(dt, 1e-4)); }
  filter(x, t) {
    if (this.xPrev === null || this.tPrev === null) { this.xPrev = x; this.dxPrev = 0; this.tPrev = t; return x; }
    const dt = Math.max(0.004, Math.min(0.15, t - this.tPrev)); this.tPrev = t;
    const dx = (x - this.xPrev) / dt;
    const dxHat = this.dxPrev + this.alpha(this.dCutoff, dt) * (dx - this.dxPrev); this.dxPrev = dxHat;
    const xHat = this.xPrev + this.alpha(this.minCutoff + this.beta * Math.abs(dxHat), dt) * (x - this.xPrev);
    this.xPrev = xHat; return xHat;
  }
  reset() { this.xPrev = null; this.dxPrev = 0; this.tPrev = null; }
}
const fBloom = new OneEuroFilter(...BLOOM_FILTER);
const fPalmX = new OneEuroFilter(...BLOOM_FILTER);

function loadScript(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${url}"]`)) return resolve();
    const s = document.createElement('script'); s.src = url; s.crossOrigin = 'anonymous';
    const timer = setTimeout(() => { s.remove(); reject(new Error('Script timeout: ' + url)); }, timeoutMs);
    s.onload = () => { clearTimeout(timer); resolve(); };
    s.onerror = () => { clearTimeout(timer); s.remove(); reject(new Error('Script failed: ' + url)); };
    document.head.appendChild(s);
  });
}
async function loadScriptWithFallback(local, cdn) { try { await loadScript(local); } catch (_) { await loadScript(cdn, 15000); } }

function initHandWorker(timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    if (hand.worker && hand.workerReady) return resolve(hand.worker);
    if (hand.worker) { try { hand.worker.terminate(); } catch (_) { } hand.worker = null; }
    let settled = false;
    const w = new Worker(new URL('./hand.worker.js', import.meta.url), { type: 'module' });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { w.terminate(); } catch (_) { }
      reject(new Error('Hand worker init timeout'));
    }, timeoutMs);
    w.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.type === 'ready' && !settled) {
        settled = true; clearTimeout(timer);
        hand.worker = w; hand.workerReady = true;
        resolve(w);
        return;
      }
      if (msg.type === 'error' && !settled) {
        settled = true; clearTimeout(timer);
        try { w.terminate(); } catch (_) { }
        reject(new Error(msg.message || 'Hand worker init failed'));
        return;
      }
      if (msg.type === 'result') {
        hand.busy = false;
        hand.infMs = hand.infMs * 0.85 + (msg.infMs || 0) * 0.15;
        if (hand.infMs > 24) hand.stride = 2;
        else if (hand.infMs < 14) hand.stride = 1;
        processLandmarks(msg.landmarks, msg.confidence, webcamVideo);
      }
    };
    w.onerror = (err) => {
      if (!settled) {
        settled = true; clearTimeout(timer);
        try { w.terminate(); } catch (_) { }
        reject(new Error(err && err.message ? err.message : 'Hand worker error'));
      }
      hand.busy = false;
    };
    w.postMessage({ type: 'init' });
  });
}

function pumpHand() {
  let lastT = -1;
  const step = () => {
    if (!hand.active) return;
    requestAnimationFrame(step);
    const ct = webcamVideo.currentTime;
    if (webcamVideo.readyState < 2 || ct === lastT) return; // no new camera frame yet
    lastT = ct;
    hand.n++;
    if (hand.busy || hand.n % hand.stride !== 0) return;
    hand.busy = true;
    if (hand.useWorker && hand.workerReady) {
      createImageBitmap(webcamVideo).then((bitmap) => {
        if (!hand.active || !hand.worker) { if (bitmap.close) bitmap.close(); hand.busy = false; return; }
        hand.worker.postMessage({ type: 'frame', bitmap, ts: performance.now() }, [bitmap]);
      }).catch(() => { hand.busy = false; });
    } else {
      const t0 = performance.now();
      hand.mp.send({ image: webcamVideo }).catch(() => { }).finally(() => {
        hand.busy = false;
        hand.infMs = hand.infMs * 0.85 + (performance.now() - t0) * 0.15;
        // adapt: if inference is slow, process every 2nd camera frame to leave time for rendering
        if (hand.infMs > 20) hand.stride = 2; else if (hand.infMs < 11) hand.stride = 1;
      });
    }
  };
  requestAnimationFrame(step);
}

const MOON_EMA_ALPHA = 0.25;
const CURL_ON = 1.22, CURL_OFF = 1.38; // scale-invariant finger curl hysteresis (tip/knuckle dist to wrist)
const fMoonX = new OneEuroFilter(2.2, 0.35, 1.0);
const fMoonY = new OneEuroFilter(2.2, 0.35, 1.0);
// Moon Hand Cam state: relative-anchor clutch-and-drag + 360 joystick spin + zoom cooldown on release.
const moonHand = { has: false, grab: false, x: 0.5, y: 0.5, anchorX: 0.5, anchorY: 0.5, zoom: 0, zoomAnchor: null, zoomBase: 0, edge: false, edgeX: 0, edgeY: 0, releaseAt: 0, releaseFrames: 0 };

const HAND_GUIDES = {
  moon: {
    title: 'Moon Hand Control',
    sub: 'Use simple hand gestures in front of your camera',
    credit: 'Moon data: NASA/GSFC SVS, LROC/LOLA · Stars: ESA Hipparcos',
    steps: [
      {
        title: '1. Close Fist & Move',
        desc: 'Grab & move left/right/up/down to spin 360°',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 11V8a2 2 0 0 1 4 0v2"/><path d="M11 10V7a2 2 0 0 1 4 0v3"/><path d="M15 10V8a2 2 0 0 1 4 0v5a6 6 0 0 1-6 6h-2a5 5 0 0 1-5-5v-3a2 2 0 0 1 4 0"/><path d="M3 5l-2 2 2 2"/><path d="M21 5l2 2-2 2"/></svg>',
      },
      {
        title: '2. Open Hand to Release',
        desc: 'Moon glides smoothly while you re-center your hand',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>',
      },
      {
        title: '3. Pinch Fingers',
        desc: 'Move thumb & index apart or together to zoom 1.0x–2.4x',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="9" r="2.2"/><circle cx="16" cy="9" r="2.2"/><path d="M10.5 9h3"/><path d="M5 17l4-4"/><path d="M19 17l-4-4"/></svg>',
      },
    ],
  },
  tulip: {
    title: 'Tulip Hand Control',
    sub: 'Control the tulip bloom effortlessly with your hand',
    credit: '',
    steps: [
      {
        title: '1. Pinch or Close Fist',
        desc: 'Bring thumb & index together (or close fist) to close the petals',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="2.2"/><circle cx="14" cy="10" r="2.2"/><path d="M8 18l3-4"/><path d="M16 18l-3-4"/></svg>',
      },
      {
        title: '2. Open Hand Wide',
        desc: 'Spread your fingers open to bloom the tulip completely',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>',
      },
      {
        title: '3. Keep Hand Centered',
        desc: 'Hold your hand clearly inside the camera preview for smooth response',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="12" cy="12" r="3"/></svg>',
      },
    ],
  },
  rose: {
    title: 'Rose Hand Control',
    sub: 'Control the rose bloom effortlessly with your hand',
    credit: '',
    steps: [
      {
        title: '1. Pinch or Close Fist',
        desc: 'Bring thumb & index together (or close fist) to close the rose',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="2.2"/><circle cx="14" cy="10" r="2.2"/><path d="M8 18l3-4"/><path d="M16 18l-3-4"/></svg>',
      },
      {
        title: '2. Open Hand Wide',
        desc: 'Spread your fingers open to bloom the rose completely',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>',
      },
      {
        title: '3. Keep Hand Centered',
        desc: 'Hold your hand clearly inside the camera preview for smooth response',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="12" cy="12" r="3"/></svg>',
      },
    ],
  },
};

function showHandGuide(mode = S.mode) {
  if (!handGuideModal) return;
  const g = HAND_GUIDES[mode] || HAND_GUIDES.tulip;
  if (handGuideTitle) handGuideTitle.textContent = g.title;
  if (handGuideSub) handGuideSub.textContent = g.sub;
  if (handGuideSteps) {
    handGuideSteps.innerHTML = g.steps.map((s) => (
      `<div class="guide-row"><div class="guide-graphic" aria-hidden="true">${s.icon}</div>` +
      `<div class="guide-text"><strong>${s.title}</strong><span>${s.desc}</span></div></div>`
    )).join('');
  }
  if (handGuideCredit) {
    handGuideCredit.textContent = g.credit;
    handGuideCredit.style.display = g.credit ? '' : 'none';
  }
  handGuideModal.classList.add('open');
}
function hideHandGuide() {
  if (handGuideModal) handGuideModal.classList.remove('open');
}
if (handGuideProceed) {
  handGuideProceed.addEventListener('click', (e) => { e.stopPropagation(); hideHandGuide(); });
}
if (handGuideModal) {
  handGuideModal.addEventListener('click', (e) => { if (e.target === handGuideModal) hideHandGuide(); });
}

let handPrewarmStarted = false;
function scheduleHandPrewarm() {
  if (handPrewarmStarted || hand.workerReady) return;
  const c = navigator.connection;
  if (c && c.saveData) return;
  handPrewarmStarted = true;
  const run = () => { if (!hand.workerReady) initHandWorker(15000).catch(() => { }); };
  if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 2500 });
  else setTimeout(run, 1200);
}

async function initHandBackend() {
  try {
    await initHandWorker();
    return true;
  } catch (wErr) {
    console.warn('Hand worker unavailable, falling back to legacy hands.js:', wErr);
    await loadScriptWithFallback('/static/vendor/mediapipe/hands/hands.js', '/static/vendor/mediapipe/hands/hands.js');
    if (!hand.mp) {
      hand.mp = new window.Hands({ locateFile: (f) => `/static/vendor/mediapipe/hands/${f}` });
      hand.mp.setOptions({ maxNumHands: 1, modelComplexity: 0, minDetectionConfidence: 0.58, minTrackingConfidence: 0.58 });
      hand.mp.onResults(onHandResults);
      await hand.mp.initialize();
    }
    return false;
  }
}

async function startHandTracking() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast.show('Camera access requires HTTPS or localhost. Touch pinch & drag are active!'); return;
  }
  if ((!S.deck && !(isRealtime() && moonMode?.active)) || S.phase === 'SWITCHING' || S.phase === 'LOADING') return;
  if (handCamLabel) handCamLabel.textContent = 'Hand Control...';
  handCamBtn.disabled = true;
  try {
    const isPortrait = innerHeight > innerWidth;
    handCanvas.width = isPortrait ? 120 : 160;
    handCanvas.height = isPortrait ? 160 : 120;
    const camPromise = navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: isPortrait ? 240 : 320 }, height: { ideal: isPortrait ? 320 : 240 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    const [usedWorker, stream] = await Promise.all([initHandBackend(), camPromise]);
    webcamVideo.srcObject = stream;
    await webcamVideo.play();

    const now = performance.now();
    hand.active = true; hand.useWorker = usedWorker; hand.busy = false; hand.n = 0; hand.stride = 1;
    hand.results = 0; hand.lastHzAt = now;
    hand.calStart = now; hand.calMin = 1; hand.calMax = 0;
    hand.lastSeenAt = now; hand.valAt = now; hand.vel = 0; hand.lastPipAt = 0;
    fBloom.reset();
    fPalmX.reset();
    fMoonX.reset(); fMoonY.reset();
    moonHand.has = false; moonHand.grab = false; moonHand.edge = false; moonHand.edgeX = 0; moonHand.edgeY = 0; moonHand.zoomAnchor = null; moonHand.releaseFrames = 0;
    if (isRealtime() && moonMode) {
      // Clutch-and-drag starts released; closing fist grabs the Moon.
      showHandGuide('moon');
    } else {
      const startSec = introT();
      const norm = bloomNormFor(startSec);
      bloomSpring.val = norm; bloomSpring.vel = 0; targetBloomNorm = norm;
      hand.val = norm; hand.lastFiltered = norm;
      scrubTo(startSec, HAND_MAX_SPEED);
      showHandGuide(S.mode);
    }
    pumpHand();

    handCamBtn.classList.add('active');
    if (handCamLabel) handCamLabel.textContent = 'Hand Control ON';
    handCamBtn.disabled = false;
    handCamPip.classList.add('active'); gestureHint.classList.remove('hidden');
    setTimeout(() => gestureHint.classList.add('hidden'), 5000);
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'NotFoundError')) console.warn(err);
    else console.error(err);
    hand.active = false;
    if (handCamLabel) handCamLabel.textContent = 'Hand Control OFF';
    handCamBtn.disabled = false;
    toast.show('Camera unavailable (' + err.message + '). Use touch or drag.', () => startHandTracking());
  }
}
function stopHandTracking() {
  hand.active = false;
  hideHandGuide();
  moonHand.has = false; moonHand.grab = false; moonHand.edge = false; moonHand.edgeX = 0; moonHand.edgeY = 0; moonHand.zoomAnchor = null; moonHand.releaseFrames = 0;
  if (isRealtime() && moonMode) moonMode.handEnd();
  if (webcamVideo.srcObject) { webcamVideo.srcObject.getTracks().forEach((t) => t.stop()); webcamVideo.srcObject = null; }
  handCamBtn.classList.remove('active');
  if (handCamLabel) handCamLabel.textContent = 'Hand Control OFF';
  handCamPip.classList.remove('active'); gestureHint.classList.add('hidden'); bloomHud.classList.remove('visible');
  endScrub(); triggerControlsActive();
}
handCamBtn.addEventListener('click', (e) => { e.stopPropagation(); hand.active ? stopHandTracking() : startHandTracking(); });

const dist2D = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const smoothStep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
let lastStatus = '';
function setHandStatus(s) { if (s !== lastStatus) { lastStatus = s; handStatus.textContent = s; } }

function onHandResults(results) {
  const lm = results.multiHandLandmarks && results.multiHandLandmarks[0] ? results.multiHandLandmarks[0] : null;
  const conf = lm ? 1 : 0;
  processLandmarks(lm, conf, results.image || webcamVideo);
}

function processLandmarks(lm, confidence, pipSource) {
  const now = performance.now();
  hand.results++;
  if (now - hand.lastHzAt >= 1000) { hand.hz = hand.results * 1000 / (now - hand.lastHzAt); hand.results = 0; hand.lastHzAt = now; }
  if (!hand.active) return;

  const drawPip = now - hand.lastPipAt >= 66;
  const cw = handCanvas.width, ch = handCanvas.height;
  const sw = (pipSource && (pipSource.videoWidth || pipSource.width)) || cw;
  const sh = (pipSource && (pipSource.videoHeight || pipSource.height)) || ch;
  const srcAspect = sw / Math.max(1, sh), dstAspect = cw / Math.max(1, ch);
  let sx = 0, sy = 0, cropW = sw, cropH = sh;
  if (srcAspect > dstAspect) { cropW = sh * dstAspect; sx = (sw - cropW) * 0.5; }
  else if (srcAspect < dstAspect) { cropH = sw / dstAspect; sy = (sh - cropH) * 0.5; }
  const mapX = (nx) => ((nx * sw - sx) / cropW) * cw;
  const mapY = (ny) => ((ny * sh - sy) / cropH) * ch;
  if (drawPip) {
    hand.lastPipAt = now;
    if (pipSource) handCtx.drawImage(pipSource, sx, sy, cropW, cropH, 0, 0, cw, ch);
  }

  if (lm && confidence >= 0.55) {
    hand.lastSeenAt = now;
    const palmScale = Math.max(0.06, Math.hypot(dist2D(lm[0], lm[9]) * 0.78, dist2D(lm[5], lm[17]) * 0.88));
    const pinchDist = dist2D(lm[4], lm[8]) / palmScale;
    const spread = (dist2D(lm[0], lm[8]) + dist2D(lm[0], lm[12]) + dist2D(lm[0], lm[16]) + dist2D(lm[0], lm[20])) / (4 * palmScale);
    let raw = 0.62 * smoothStep(0.18, 1.05, pinchDist) + 0.38 * smoothStep(0.75, 1.72, spread);

    // 3-second calibration: track min/max raw bloom and rescale to 0..1
    if (now - hand.calStart <= 3000) {
      hand.calMin = Math.min(hand.calMin, raw);
      hand.calMax = Math.max(hand.calMax, raw);
    }
    const span = hand.calMax - hand.calMin;
    if (span >= 0.20) raw = clamp((raw - hand.calMin) / span, 0, 1);

    const filtered = fBloom.filter(raw, now * 0.001);
    const palmX = fPalmX.filter(lm[9].x, now * 0.001);
    // 1.5% dead zone to suppress small tremor
    const nextVal = Math.abs(filtered - hand.lastFiltered) < 0.015 ? hand.lastFiltered : filtered;
    hand.lastFiltered = nextVal;

    const dtSec = Math.max(0.008, (now - hand.valAt) * 0.001);
    const instVel = clamp((nextVal - hand.val) / dtSec, -4, 4);
    hand.vel = hand.vel * 0.5 + instVel * 0.5;
    hand.val = nextVal;
    hand.valAt = now;
    targetBloomNorm = nextVal;

    const moonActive = isRealtime() && moonMode && moonMode.active;
    if (moonActive) {
      const pinchZoom = smoothStep(0.18, 1.15, pinchDist);
      // Scale-invariant fist detection: middle/ring/pinky tip-to-wrist vs knuckle-to-wrist ratio.
      const curl = (
        dist2D(lm[0], lm[12]) / Math.max(0.02, dist2D(lm[0], lm[9])) +
        dist2D(lm[0], lm[16]) / Math.max(0.02, dist2D(lm[0], lm[13])) +
        dist2D(lm[0], lm[20]) / Math.max(0.02, dist2D(lm[0], lm[17]))
      ) / 3;
      const wantGrab = moonHand.grab ? (curl < CURL_OFF) : (curl < CURL_ON);

      // Rigid 5-point palm/fist centroid (wrist + 4 knuckles), mirrored X to match PiP.
      const rawX = 1 - (lm[0].x + lm[5].x + lm[9].x + lm[13].x + lm[17].x) * 0.2;
      const rawY = (lm[0].y + lm[5].y + lm[9].y + lm[13].y + lm[17].y) * 0.2;
      const cx = fMoonX.filter(rawX, now * 0.001);
      const cy = fMoonY.filter(rawY, now * 0.001);

      if (!moonHand.has) {
        moonHand.has = true;
        moonHand.x = cx; moonHand.y = cy;
        moonHand.anchorX = cx; moonHand.anchorY = cy;
        moonHand.zoom = clamp((moonMode.getZoom() - 1.0) / 1.4, 0, 1);
        moonHand.zoomAnchor = null; moonHand.zoomBase = moonHand.zoom;
        moonHand.grab = wantGrab; moonHand.edge = false; moonHand.edgeX = 0; moonHand.edgeY = 0;
        moonHand.releaseAt = 0; moonHand.releaseFrames = 0;
        if (wantGrab) moonMode.handBegin();
      } else if (wantGrab !== moonHand.grab) {
        if (!wantGrab && ++moonHand.releaseFrames < 2) {
          // Ignore single-frame curl flicker so 360 spin doesn't drop mid-gesture.
        } else {
          moonHand.releaseFrames = 0;
          moonHand.grab = wantGrab; moonHand.edge = false; moonHand.edgeX = 0; moonHand.edgeY = 0;
          moonHand.zoomAnchor = null;
          if (wantGrab) {
            fMoonX.reset(); fMoonY.reset();
            const sx = fMoonX.filter(rawX, now * 0.001), sy = fMoonY.filter(rawY, now * 0.001);
            moonHand.x = sx; moonHand.y = sy;
            moonHand.anchorX = sx; moonHand.anchorY = sy;
            moonMode.handBegin();
          } else {
            moonHand.releaseAt = now;
            moonMode.handEnd(); // release -> Moon coasts on 2D trackball inertia
          }
        }
      } else {
        moonHand.releaseFrames = 0;
      }

      if (moonHand.grab) {
        moonHand.x = cx; moonHand.y = cy;
        // Safe inner edge ring (0.28..0.72 center = 1:1 drag; outer ring 0.14..0.28 / 0.72..0.86 = full 360 spin inside FOV).
        const sx = cx - 0.5, sy = cy - 0.5;
        const edgeX = Math.sign(sx) * smoothStep(0.22, 0.36, Math.abs(sx));
        const edgeY = Math.sign(sy) * smoothStep(0.22, 0.36, Math.abs(sy));
        moonHand.edgeX = edgeX; moonHand.edgeY = edgeY;
        moonHand.edge = Math.abs(edgeX) > 0.05 || Math.abs(edgeY) > 0.05;
        moonMode.handUpdate(moonHand.x, null, null, moonHand.y, edgeX, edgeY);
      } else {
        moonHand.edge = false; moonHand.edgeX = 0; moonHand.edgeY = 0;
        // 260 ms cooldown after releasing fist, then relative pinch-to-zoom from current open-hand baseline.
        if (now - moonHand.releaseAt > 260) {
          if (moonHand.zoomAnchor === null) {
            moonHand.zoomAnchor = pinchZoom;
            moonHand.zoomBase = clamp((moonMode.getZoom() - 1.0) / 1.4, 0, 1);
            moonHand.zoom = moonHand.zoomBase;
          } else {
            const diff = pinchZoom - moonHand.zoomAnchor;
            const activeDiff = Math.abs(diff) <= 0.035 ? 0 : diff - Math.sign(diff) * 0.035;
            if (activeDiff !== 0) {
              const rawTarget = moonHand.zoomBase + activeDiff * 1.5;
              let targetZoom = rawTarget;
              if (rawTarget <= 0) {
                targetZoom = 0; moonHand.zoomBase = 0; moonHand.zoomAnchor = pinchZoom;
              } else if (rawTarget >= 1) {
                targetZoom = 1; moonHand.zoomBase = 1; moonHand.zoomAnchor = pinchZoom;
              }
              moonHand.zoom += MOON_EMA_ALPHA * (targetZoom - moonHand.zoom);
              moonMode.setZoom01(moonHand.zoom);
            }
          }
        }
      }
    }

    if (drawPip) {
      if (moonActive && moonHand.grab) {
        // Inner safe-zone guide box + glowing active edge/corner indicator (handCanvas is CSS scaleX(-1) mirrored).
        handCtx.save();
        handCtx.strokeStyle = 'rgba(120,220,255,0.22)';
        handCtx.lineWidth = 1;
        handCtx.setLineDash([4, 4]);
        handCtx.strokeRect(cw * 0.28, ch * 0.28, cw * 0.44, ch * 0.44);
        handCtx.setLineDash([]);
        if (moonHand.edgeX < -0.05) {
          const g = handCtx.createLinearGradient(cw, 0, cw * 0.76, 0);
          g.addColorStop(0, `rgba(120,220,255,${0.55 * Math.abs(moonHand.edgeX)})`); g.addColorStop(1, 'rgba(120,220,255,0)');
          handCtx.fillStyle = g; handCtx.fillRect(cw * 0.76, 0, cw * 0.24, ch);
        } else if (moonHand.edgeX > 0.05) {
          const g = handCtx.createLinearGradient(0, 0, cw * 0.24, 0);
          g.addColorStop(0, `rgba(120,220,255,${0.55 * moonHand.edgeX})`); g.addColorStop(1, 'rgba(120,220,255,0)');
          handCtx.fillStyle = g; handCtx.fillRect(0, 0, cw * 0.24, ch);
        }
        if (moonHand.edgeY < -0.05) {
          const g = handCtx.createLinearGradient(0, 0, 0, ch * 0.24);
          g.addColorStop(0, `rgba(120,220,255,${0.55 * Math.abs(moonHand.edgeY)})`); g.addColorStop(1, 'rgba(120,220,255,0)');
          handCtx.fillStyle = g; handCtx.fillRect(0, 0, cw, ch * 0.24);
        } else if (moonHand.edgeY > 0.05) {
          const g = handCtx.createLinearGradient(0, ch, 0, ch * 0.76);
          g.addColorStop(0, `rgba(120,220,255,${0.55 * moonHand.edgeY})`); g.addColorStop(1, 'rgba(120,220,255,0)');
          handCtx.fillStyle = g; handCtx.fillRect(0, ch * 0.76, cw, ch * 0.24);
        }
        handCtx.restore();
      }
      handCtx.strokeStyle = (moonActive && moonHand.grab) ? 'rgba(120,220,255,0.95)' : 'rgba(248,165,194,0.92)';
      handCtx.lineWidth = 2.5;
      handCtx.beginPath(); handCtx.moveTo(mapX(lm[4].x), mapY(lm[4].y)); handCtx.lineTo(mapX(lm[8].x), mapY(lm[8].y)); handCtx.stroke();
      [lm[4], lm[8], lm[12], lm[16], lm[20]].forEach((pt, i) => {
        handCtx.fillStyle = (moonActive && moonHand.grab) ? '#78dcff' : (i < 2 ? '#ffd6a5' : '#f8a5c2');
        handCtx.beginPath(); handCtx.arc(mapX(pt.x), mapY(pt.y), i < 2 ? 4.5 : 3, 0, 2 * Math.PI); handCtx.fill();
      });
    }
    if (moonActive) {
      const zooming = !moonHand.grab && moonHand.zoomAnchor !== null && Math.abs(smoothStep(0.18, 1.15, pinchDist) - moonHand.zoomAnchor) > 0.035;
      const label = moonHand.grab ? (moonHand.edge ? 'Spin' : 'Grab') : (zooming ? 'Zoom' : 'Open');
      setHandStatus(`${label} ${Math.round(moonMode.getAngleDeg())}° · ${moonMode.getZoom().toFixed(1)}x`);
    } else setHandStatus(`Bloom ${Math.round(targetBloomNorm * 100)}%`);
  } else {
    // Hand lost: 450 ms grace during active edge spin so brief border flickers don't kill spin.
    const lostGrace = (moonHand.grab && moonHand.edge) ? 450 : 250;
    if (moonHand.has && now - hand.lastSeenAt > lostGrace) {
      const wasGrab = moonHand.grab;
      moonHand.has = false; moonHand.grab = false; moonHand.edge = false; moonHand.edgeX = 0; moonHand.edgeY = 0; moonHand.zoomAnchor = null;
      if (wasGrab && moonMode && moonMode.active) moonMode.handEnd();
    }
    setHandStatus('Show Hand');
  }
}

// ---------------------------------------------------------------- boot
async function init() {
  if (!gfx) return;
  const [modes] = await Promise.allSettled([fetchModes()]);
  if (modes.status === 'fulfilled') {
    const rose = modes.value.modes.find((m) => m.id === 'rose');
    S.roseAvailable = Boolean(rose && rose.available) && Boolean(FRAMES.rose);
    const moon = modes.value.modes.find((m) => m.id === 'moon');
    S.moonAvailable = Boolean(moon && moon.available);
  }
  if (!S.roseAvailable && S.mode === 'rose') S.mode = 'tulip';
  if (!S.moonAvailable && S.mode === 'moon') S.mode = 'tulip';
  applyModeUI(S.mode);
  loadAudioFor(S.mode);
  prefetchAudioManifests();
  scheduleHandPrewarm();

  if (isRealtime(S.mode)) {
    moonContainer.style.display = 'block';
    moonMode = new MoonMode({ container: moonContainer, indexUrl: '/data/manifest/moon.json', base: MEDIA_BASE_URL, search: location.search });
    await moonMode.mount();
    moonMode.setSpeed(S.speed);
    S.phase = 'REALTIME';
    setProgress(moonMode.getProgress());
    requestWakeLock();
    return;
  }

  S.aspect = neededAspect();
  const deck = makeDeck(S.mode, S.aspect);
  if (!deck) { toast.show('Animation frames are missing. Run scripts/build_frames.py.'); return; }
  S.deck = deck;
  deck.start();
  requestWakeLock();
}

window.__app = { S, hand, FRAMES, getMoonMode: () => moonMode };
requestAnimationFrame(tick);
init();