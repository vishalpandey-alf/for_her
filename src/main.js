import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { getModeConfig, otherMode, isValidMode } from '../static/js/modes/registry.js';
import { fetchModes, fetchManifest } from '../static/js/modes/manifest.js';
import { VideoPool } from '../static/js/playback/VideoPool.js';
import { Toast } from '../static/js/ui/Toast.js';

const APP_CFG = JSON.parse(document.getElementById('appConfig')?.textContent || '{}');
const ENDLESS_BLOOM = Boolean(APP_CFG.endlessBloom);
const ENABLE_ROSE = Boolean(APP_CFG.enableRose);
const DEFAULT_MODE = APP_CFG.defaultMode || 'tulip';
const MEDIA_BASE_URL = (APP_CFG.mediaBaseUrl || '').replace(/\/+$/, '');
const URL_PARAMS = new URLSearchParams(window.location.search);
const RAW_MODE = URL_PARAMS.get('mode');
let savedMode = null;
try { savedMode = localStorage.getItem('flower_mode'); } catch (_) { }
let ACTIVE_MODE = isValidMode(RAW_MODE) ? RAW_MODE : (isValidMode(savedMode) ? savedMode : DEFAULT_MODE);
if (!ENABLE_ROSE && ACTIVE_MODE === 'rose') ACTIVE_MODE = 'tulip';
const DEBUG_TRACE = URL_PARAMS.get('debug') === '1';

let video = document.getElementById('tulipVideo');
let tailVideo = document.getElementById('tailVideo');

if (DEBUG_TRACE) {
  const log = (window.__ebTrace = []);
  const t0 = performance.now();
  const stamp = () => ((performance.now() - t0) / 1000).toFixed(3);
  const events = ['seeking', 'seeked', 'waiting', 'stalled', 'pause', 'play', 'ended', 'ratechange'];
  [video, tailVideo].forEach((el, idx) => {
    const tag = idx === 0 ? 'A' : 'B';
    events.forEach((ev) => {
      el.addEventListener(ev, () => {
        const entry = { t: stamp(), el: tag, type: 'event:' + ev, ct: +el.currentTime.toFixed(3), seeking: el.seeking, paused: el.paused, rate: el.playbackRate };
        log.push(entry);
        if (log.length > 2000) log.shift();
        console.log('[EB_TRACE]', JSON.stringify(entry));
      });
    });
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    if (desc && desc.set && desc.get) {
      Object.defineProperty(el, 'currentTime', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(val) {
          const from = desc.get.call(this);
          const stack = (new Error().stack || '').split('\n').slice(1, 5).map(s => s.trim()).join(' | ');
          const entry = { t: stamp(), el: tag, type: 'set:currentTime', from: +from.toFixed(3), to: +Number(val).toFixed(3), seeking: this.seeking, stack };
          log.push(entry);
          if (log.length > 2000) log.shift();
          console.log('[EB_TRACE]', JSON.stringify(entry));
          return desc.set.call(this, val);
        }
      });
    }
  });
}

const webglCanvas = document.getElementById('tulipWebgl');
const viewport = document.getElementById('viewport');
const restartBtn = document.getElementById('restartBtn');
const speedBtn = document.getElementById('speedBtn');
const handCamBtn = document.getElementById('handCamBtn');
const modeBtn = document.getElementById('modeBtn');
const soundBtn = document.getElementById('soundBtn');
const bgAudio = document.getElementById('bgAudio');
const toast = new Toast(document.getElementById('errorToast'));
const progressBar = document.getElementById('progressBar');
const progressTrack = document.getElementById('progressTrack');
const controlsPill = document.getElementById('controlsPill');
const bloomHud = document.getElementById('bloomHud');
const bloomText = document.getElementById('bloomText');
const bloomMiniFill = document.getElementById('bloomMiniFill');
const gestureHint = document.getElementById('gestureHint');

// Hand Tracking DOM
const handCamPip = document.getElementById('handCamPip');
const webcamVideo = document.getElementById('webcamVideo');
const handCanvas = document.getElementById('handCanvas');
const handCtx = handCanvas.getContext('2d');
const handStatus = document.getElementById('handStatus');

// Mode-aware bloom & duration defaults (updated from /api/manifest/<mode>)
let modeCfg = getModeConfig(ACTIVE_MODE);
let DURATION = ACTIVE_MODE === 'rose' ? 18.0 : 30.0;
let BLOOM_START_SEC = modeCfg.bloomStartSec;
let BLOOM_END_SEC = modeCfg.bloomEndSec;
const BLOOM_FULL_THRESHOLD = 0.78;
let bloomMode = 'LIVE_LOOP'; // 'LIVE_LOOP' | 'GESTURE_SCRUB' | 'BLOOMED_ALIVE'
let handTrackingActive = false;

// ------------------------------------------------------------------------
// 1. PLAYBACK CONTROLLER (SINGLE OWNER OF currentTime + STATE MACHINE)
// ------------------------------------------------------------------------
class PlaybackController {
  constructor(videoA, videoB) {
    this.pool = new VideoPool(videoA, videoB, 4);
    this.videoA = videoA;
    this.videoB = videoB;
    this._boundEls = new WeakSet();
    this.state = 'INTRO'; // 'INTRO' | 'TAIL_BRIDGE' | 'LOOP' | 'SCRUBBING' | 'PAUSED' | 'SWITCHING' | 'ERROR'
    this.prePauseState = 'INTRO';
    this.manifest = null;
    this.aspect = '';
    this.speed = 1.0;
    this.fps = 30;
    this.introDuration = DURATION;
    this.tailConfig = null;
    this.useStopgap = true;
    this.roseAvailable = ENABLE_ROSE;

    // Mode switch & prefetch state
    this.switchRequestId = 0;
    this.switchAbort = null;
    this.prefetchAbort = null;
    this.prefetchedMode = null;
    this.prefetchedAspect = null;
    this.prefetchedEl = null;
    this.prefetchedManifest = null;
    this.switchRaf = null;

    // Stopgap A/B dissolve state
    this.activeSlot = 'A'; // 'A' or 'B'
    this.bPreloaded = false;

    // Coalesced seeking state (sole writer of currentTime)
    this.pendingSeek = null;
    this.resumeAfterSeek = false;
    this.wheelResumeTimer = null;

    // Monotonic progress tracking
    this.virtualTime = 0;
    this.lastProgress = 0;
    this.allowProgressDrop = false;
    this.wakeLock = null;
    this.audioMutedByUser = false;
    this.audioSrc = '';

    this._bindMediaEvents(this.videoA);
    this._bindMediaEvents(this.videoB);
    this._bindAudioUnlock();
  }

  _bindAudioUnlock() {
    if (!bgAudio) return;
    bgAudio.loop = true;
    bgAudio.volume = 0.85;
    const unlock = (e) => {
      if (soundBtn && e && e.target && (e.target === soundBtn || soundBtn.contains(e.target))) {
        return;
      }
      if (!this.audioMutedByUser && this.audioSrc && bgAudio.paused && !document.hidden) {
        this._tryPlayAudio();
      }
    };
    window.addEventListener('pointerdown', unlock, { capture: true, passive: true });
    window.addEventListener('touchstart', unlock, { capture: true, passive: true });
    window.addEventListener('keydown', unlock, { capture: true, passive: true });
  }

  _updateSoundBtn() {
    if (!soundBtn || !bgAudio) return;
    const playing = !this.audioMutedByUser && !bgAudio.paused;
    soundBtn.textContent = this.audioMutedByUser ? 'Muted' : (playing ? 'Sound On' : 'Sound');
    soundBtn.classList.toggle('active', playing);
    soundBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
  }

  _tryPlayAudio() {
    if (!bgAudio || !this.audioSrc || this.audioMutedByUser || document.hidden) {
      this._updateSoundBtn();
      return;
    }
    bgAudio.loop = true;
    const p = bgAudio.play();
    if (p && typeof p.then === 'function') {
      p.then(() => this._updateSoundBtn()).catch(() => this._updateSoundBtn());
    } else {
      this._updateSoundBtn();
    }
  }

  _setAudioSource(url) {
    if (!bgAudio || !url) return;
    if (this.audioSrc !== url) {
      this.audioSrc = url;
      bgAudio.src = url;
      bgAudio.loop = true;
      bgAudio.currentTime = 0;
      bgAudio.load();
    }
    this._tryPlayAudio();
  }

  toggleSound() {
    if (!bgAudio) return;
    if (this.audioMutedByUser || bgAudio.paused) {
      this.audioMutedByUser = false;
      this._tryPlayAudio();
    } else {
      this.audioMutedByUser = true;
      bgAudio.pause();
      this._updateSoundBtn();
    }
  }

  _setTime(el, sec) {
    const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0);
    el.currentTime = clamped;
  }

  _activeVideo() {
    return this.activeSlot === 'B' ? this.videoB : this.videoA;
  }

  _standbyVideo() {
    return this.activeSlot === 'B' ? this.videoA : this.videoB;
  }

  _bindMediaEvents(el) {
    if (!el || this._boundEls.has(el)) return;
    this._boundEls.add(el);

    el.addEventListener('seeked', () => {
      if (el === this.videoA) {
        if (videoTex) videoTex.needsUpdate = true;
        needsRender = true;
        if (this.pendingSeek !== null && !this.videoA.seeking) {
          const next = this.pendingSeek;
          this.pendingSeek = null;
          if (Math.abs(this.videoA.currentTime - next) > 0.012) {
            this._setTime(this.videoA, next);
          }
        }
        if (this.resumeAfterSeek && this.pendingSeek === null && !this.videoA.seeking) {
          this.resumeAfterSeek = false;
          this.endScrub();
        }
      } else if (el === this.videoB) {
        if (videoTexB) videoTexB.needsUpdate = true;
      }
    });

    el.addEventListener('ended', () => {
      if (!ENDLESS_BLOOM || this.state === 'SWITCHING') return;
      const isA = (el === this.videoA);
      const isB = (el === this.videoB);
      if (!isA && !isB) return;

      if (this.state === 'INTRO' && isA) {
        this._enterLoopFromIntroEnd();
      } else if (this.state === 'LOOP') {
        if (this.useStopgap) {
          if ((isA && this.activeSlot === 'A') || (isB && this.activeSlot === 'B')) {
            this._swapStopgapSlot();
          }
        } else if (isB && this.tailConfig) {
          this._setTime(this.videoB, this.tailConfig.loopStart);
          this.videoB.play().catch(() => { });
        }
      }
    });

    el.addEventListener('loadedmetadata', () => {
      if (!bgUniforms || !el.videoWidth || !el.videoHeight) return;
      if (el === this.videoA) {
        bgUniforms.uVideoSize.value.set(el.videoWidth, el.videoHeight);
      } else if (el === this.videoB) {
        bgUniforms.uVideoSizeB.value.set(el.videoWidth, el.videoHeight);
      }
    });
  }

  _applyModeUI(mode) {
    const cfg = getModeConfig(mode);
    const target = otherMode(mode);
    const targetCfg = getModeConfig(target);
    document.documentElement.style.setProperty('--accent', cfg.accent);
    document.documentElement.style.setProperty('--accent-dark', cfg.accentDark);
    document.documentElement.style.setProperty('--accent-glow', cfg.accentGlow);
    document.title = cfg.title;
    if (modeBtn) {
      modeBtn.textContent = cfg.buttonLabel;
      modeBtn.setAttribute('aria-label', cfg.ariaSwitchLabel);
      modeBtn.style.display = this.roseAvailable ? 'flex' : 'none';
    }
    try { localStorage.setItem('flower_mode', mode); } catch (_) { }
  }

  _zoomFor(mode, aspect) {
    const cfg = getModeConfig(mode);
    return (aspect === 'landscape') ? (cfg.zoomLandscape || 1.0) : (cfg.zoomPortrait || 1.0);
  }

  _applyManifest(mode, m) {
    ACTIVE_MODE = mode;
    modeCfg = getModeConfig(mode);
    this.manifest = m;
    this.fps = m.fps || 30;
    this.introDuration = m.intro.duration || (mode === 'rose' ? 18.0 : 30.0);
    DURATION = this.introDuration;
    BLOOM_START_SEC = modeCfg.bloomStartSec;
    BLOOM_END_SEC = modeCfg.bloomEndSec;
    this.tailConfig = m.tail || null;
    this.useStopgap = !this.tailConfig;
    if (bgUniforms) {
      bgUniforms.uZoomA.value = this._zoomFor(mode, this.aspect || this._neededAspect());
    }
    if (m.audio) {
      this._setAudioSource(m.audio);
    }
  }

  async init() {
    const [modesRes, manifestRes] = await Promise.allSettled([
      fetchModes(),
      fetchManifest(ACTIVE_MODE),
    ]);

    if (modesRes.status === 'fulfilled') {
      const roseInfo = modesRes.value.modes.find((m) => m.id === 'rose');
      this.roseAvailable = Boolean(roseInfo && roseInfo.available);
    } else {
      console.warn('Modes check failed:', modesRes.reason);
    }

    if (!this.roseAvailable && ACTIVE_MODE === 'rose') {
      ACTIVE_MODE = 'tulip';
    }
    this._applyModeUI(ACTIVE_MODE);

    if (manifestRes.status === 'fulfilled' && ACTIVE_MODE === manifestRes.value.id) {
      this._applyManifest(ACTIVE_MODE, manifestRes.value);
    } else {
      try {
        const m = await fetchManifest(ACTIVE_MODE);
        this._applyManifest(ACTIVE_MODE, m);
      } catch (err) {
        console.warn('Manifest fetch failed, using defaults:', err);
        this.useStopgap = true;
      }
    }

    if (!ENDLESS_BLOOM) {
      this.videoA.loop = true;
    } else {
      this.videoA.removeAttribute('loop');
      this.videoA.loop = false;
      this.videoB.removeAttribute('loop');
      this.videoB.loop = false;
    }

    this.setAspect(this._neededAspect());
    this._startProgressWatcher();
    this._requestWakeLock();
  }

  _canPrefetch() {
    const conn = navigator.connection;
    if (!conn) return true;
    if (conn.saveData) return false;
    if (conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g') return false;
    return true;
  }

  async _prefetchOtherMode(upgradeToAuto = false) {
    if (!this.roseAvailable || !ENDLESS_BLOOM || !this._canPrefetch()) return;
    const target = otherMode(ACTIVE_MODE);
    const aspect = this.aspect || this._neededAspect();
    const key = `${target}:${aspect}`;
    if (this.prefetchedMode === target && this.prefetchedAspect === aspect && this.prefetchedEl) {
      if (upgradeToAuto) this.prefetchedEl.preload = 'auto';
      return;
    }
    if (this._prefetchKeyInFlight === key) return;
    this._prefetchKeyInFlight = key;
    if (this.prefetchAbort) this.prefetchAbort.abort();
    this.prefetchAbort = new AbortController();
    try {
      const m = await fetchManifest(target, this.prefetchAbort.signal);
      if (otherMode(ACTIVE_MODE) !== target || (this.aspect || this._neededAspect()) !== aspect) return;
      if (this.prefetchedEl) {
        this.pool.release(this.prefetchedEl);
        this.prefetchedEl = null;
      }
      const el = this.pool.acquire();
      this._bindMediaEvents(el);
      el.preload = upgradeToAuto ? 'auto' : 'metadata';
      el.src = m.intro[aspect];
      el.load();
      this.prefetchedMode = target;
      this.prefetchedAspect = aspect;
      this.prefetchedManifest = m;
      this.prefetchedEl = el;
    } catch (_) {
    } finally {
      if (this._prefetchKeyInFlight === key) this._prefetchKeyInFlight = null;
    }
  }

  async switchMode(targetMode) {
    if (!isValidMode(targetMode) || !this.roseAvailable) return;
    if (targetMode === ACTIVE_MODE && this.state !== 'SWITCHING') return;

    const reqId = ++this.switchRequestId;
    const prevState = this.state === 'SWITCHING' ? 'INTRO' : this.state;
    this.state = 'SWITCHING';
    clearTimeout(this.wheelResumeTimer);
    if (this.switchRaf) {
      cancelAnimationFrame(this.switchRaf);
      this.switchRaf = null;
    }
    if (this.switchAbort) this.switchAbort.abort();
    this.switchAbort = new AbortController();

    if (modeBtn) {
      modeBtn.disabled = true;
      modeBtn.setAttribute('aria-busy', 'true');
    }
    toast.hide();

    const aspect = this.aspect || this._neededAspect();
    let incomingEl = null;
    let reusedPrefetch = false;

    try {
      let m = null;
      if (this.prefetchedMode === targetMode && this.prefetchedAspect === aspect && this.prefetchedManifest && this.prefetchedEl) {
        m = this.prefetchedManifest;
        incomingEl = this.prefetchedEl;
        reusedPrefetch = true;
        this.prefetchedMode = null;
        this.prefetchedAspect = null;
        this.prefetchedManifest = null;
        this.prefetchedEl = null;
      } else {
        m = await fetchManifest(targetMode, this.switchAbort.signal);
        if (reqId !== this.switchRequestId) return;
        incomingEl = this.pool.acquire();
      }

      this._bindMediaEvents(incomingEl);
      incomingEl.loop = !ENDLESS_BLOOM;
      incomingEl.preload = 'auto';
      incomingEl.playbackRate = this.speed;
      if (!reusedPrefetch || incomingEl.getAttribute('src') !== m.intro[aspect]) {
        incomingEl.src = m.intro[aspect];
      }
      this._setTime(incomingEl, 0);

      if (incomingEl.readyState < 2) {
        await new Promise((resolve, reject) => {
          const onReady = () => { cleanup(); resolve(); };
          const onErr = () => { cleanup(); reject(new Error('Video decode failed')); };
          const onAbort = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); };
          const cleanup = () => {
            incomingEl.removeEventListener('loadeddata', onReady);
            incomingEl.removeEventListener('error', onErr);
            this.switchAbort.signal.removeEventListener('abort', onAbort);
          };
          incomingEl.addEventListener('loadeddata', onReady, { once: true });
          incomingEl.addEventListener('error', onErr, { once: true });
          this.switchAbort.signal.addEventListener('abort', onAbort, { once: true });
          incomingEl.load();
        });
      }

      if (reqId !== this.switchRequestId) {
        this.pool.release(incomingEl);
        return;
      }

      // Bind incoming element to texture B (its own dedicated VideoTexture) and cross-fade uMix 0 -> 1 over 280 ms
      const prevVideoA = this.videoA;
      const prevVideoB = this.videoB;
      videoTexB = getVideoTexture(incomingEl);
      if (bgUniforms) {
        if (videoTexB) bgUniforms.uVideoB.value = videoTexB;
        if (incomingEl.videoWidth && incomingEl.videoHeight) {
          bgUniforms.uVideoSizeB.value.set(incomingEl.videoWidth, incomingEl.videoHeight);
        }
        bgUniforms.uZoomB.value = this._zoomFor(targetMode, aspect);
        bgUniforms.uMix.value = 0.0;
      }

      if (!handTrackingActive) {
        await incomingEl.play().catch(() => { });
      }

      await new Promise((resolve) => {
        const t0 = performance.now();
        const durMs = 280.0;
        const step = (now) => {
          if (reqId !== this.switchRequestId) { resolve(); return; }
          const frac = Math.min(1.0, (now - t0) / durMs);
          if (bgUniforms) bgUniforms.uMix.value = frac;
          needsRender = true;
          if (frac < 1.0) {
            this.switchRaf = requestAnimationFrame(step);
          } else {
            this.switchRaf = null;
            resolve();
          }
        };
        this.switchRaf = requestAnimationFrame(step);
      });

      if (reqId !== this.switchRequestId) {
        this.pool.release(incomingEl);
        return;
      }

      // Swap A <- incomingEl, release old A/B, acquire clean standby slot
      this.videoA = incomingEl;
      video = incomingEl;
      videoTex = getVideoTexture(this.videoA);
      if (bgUniforms) {
        if (videoTex) bgUniforms.uVideo.value = videoTex;
        if (this.videoA.videoWidth && this.videoA.videoHeight) {
          bgUniforms.uVideoSize.value.set(this.videoA.videoWidth, this.videoA.videoHeight);
        }
        bgUniforms.uZoomA.value = this._zoomFor(targetMode, aspect);
        bgUniforms.uMix.value = 0.0;
      }

      this.pool.release(prevVideoA);
      if (prevVideoB !== incomingEl) this.pool.release(prevVideoB);

      this.videoB = this.pool.acquire();
      tailVideo = this.videoB;
      this._bindMediaEvents(this.videoB);
      videoTexB = getVideoTexture(this.videoB);
      if (bgUniforms && videoTexB) {
        bgUniforms.uVideoB.value = videoTexB;
      }
      this.bPreloaded = false;
      this._prefetchKeyInFlight = null;
      this.activeSlot = 'A';

      this._applyManifest(targetMode, m);
      this._applyModeUI(targetMode);
      this.allowProgressDrop = true;
      this.virtualTime = 0;
      this.lastProgress = 0;
      this._renderProgress(0);
      this.state = 'INTRO';

      if (handTrackingActive) {
        const handSec = BLOOM_START_SEC + bloomSpring.val * (BLOOM_END_SEC - BLOOM_START_SEC);
        this.scrubTo(handSec, { resume: false });
      }

      this._attachRvfc(this.videoA);
      this._attachRvfc(this.videoB);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (incomingEl && incomingEl !== this.videoA && incomingEl !== this.videoB) {
          this.pool.release(incomingEl);
        }
        return;
      }
      console.error('Mode switch failed:', err);
      if (incomingEl && incomingEl !== this.videoA && incomingEl !== this.videoB) {
        this.pool.release(incomingEl);
      }
      if (reqId === this.switchRequestId) {
        this.state = prevState;
        if (bgUniforms) bgUniforms.uMix.value = 0.0;
        toast.show(`Couldn't load ${targetMode} animation`, () => this.switchMode(targetMode));
      }
    } finally {
      if (reqId === this.switchRequestId && modeBtn) {
        modeBtn.disabled = false;
        modeBtn.setAttribute('aria-busy', 'false');
      }
    }
  }

  _neededAspect() {
    return (window.innerWidth >= window.innerHeight) ? 'landscape' : 'portrait';
  }

  _introUrl(aspect) {
    if (this.manifest && this.manifest.intro && this.manifest.intro[aspect]) {
      return this.manifest.intro[aspect];
    }
    return `/video/${ACTIVE_MODE}/${aspect}`;
  }

  _tailUrl(aspect) {
    if (this.tailConfig && this.tailConfig[aspect]) {
      return this.tailConfig[aspect];
    }
    return this._introUrl(aspect);
  }

  setAspect(neededAspect) {
    if (this.aspect === neededAspect) return;
    this.aspect = neededAspect;
    this._prefetchKeyInFlight = null;

    if (this.state === 'LOOP' && !this.useStopgap && this.tailConfig) {
      const prevTailTime = this.videoB.currentTime || this.tailConfig.loopStart || 0;
      this.videoA.pause();
      this.videoA.src = this._introUrl(neededAspect);
      this.videoA.playbackRate = this.speed;

      this.bPreloaded = true;
      this.activeSlot = 'B';
      this.videoB.src = this._tailUrl(neededAspect);
      this.videoB.playbackRate = this.speed;
      this.videoB.addEventListener('loadedmetadata', () => {
        this._setTime(this.videoB, prevTailTime);
        if (this.state === 'LOOP' && !handTrackingActive) {
          this.videoB.play().catch(() => { });
        }
      }, { once: true });
      this.videoB.addEventListener('loadeddata', () => {
        if (this._rvfcBound) this._rvfcBound.delete(this.videoB);
        this._attachRvfc(this.videoB);
        if (videoTexB) videoTexB.needsUpdate = true;
      }, { once: true });
      this.videoB.load();
      if (bgUniforms) {
        const z = this._zoomFor(ACTIVE_MODE, neededAspect);
        bgUniforms.uZoomA.value = z;
        bgUniforms.uZoomB.value = z;
        bgUniforms.uMix.value = 1.0;
      }
      return;
    }

    const prevTime = this.getIntroProgressTime();
    this.videoA.src = this._introUrl(neededAspect);
    this.videoA.playbackRate = this.speed;
    this.videoA.addEventListener('loadedmetadata', () => {
      this._setTime(this.videoA, prevTime);
      if (!handTrackingActive && this.state !== 'PAUSED' && this.state !== 'SCRUBBING' && this.state !== 'SWITCHING') {
        this.videoA.play().catch(() => { });
      }
    }, { once: true });
    this.videoA.addEventListener('loadeddata', () => {
      if (this._rvfcBound) this._rvfcBound.delete(this.videoA);
      this._attachRvfc(this.videoA);
      if (videoTex) videoTex.needsUpdate = true;
    }, { once: true });
    this.videoA.load();
    this.bPreloaded = false;
    this.videoB.pause();
    this.videoB.removeAttribute('src');
    this.videoB.load();
    this.activeSlot = 'A';
    if (bgUniforms) {
      const z = this._zoomFor(ACTIVE_MODE, neededAspect);
      bgUniforms.uZoomA.value = z;
      bgUniforms.uZoomB.value = z;
      bgUniforms.uMix.value = 0.0;
    }
    if (!handTrackingActive && this.state !== 'PAUSED' && this.state !== 'SCRUBBING' && this.state !== 'SWITCHING') {
      this.videoA.play().catch(() => { });
    }
  }

  _preloadStandby() {
    if (this.bPreloaded || !ENDLESS_BLOOM) return;
    this.bPreloaded = true;
    const url = this.useStopgap ? this._introUrl(this.aspect) : this._tailUrl(this.aspect);
    this.videoB.src = url;
    this.videoB.playbackRate = this.speed;
    const parkSec = this.useStopgap ? Math.max(0, this.introDuration - 6.0) : 0;
    this.videoB.addEventListener('loadedmetadata', () => {
      this._setTime(this.videoB, parkSec);
    }, { once: true });
    this.videoB.load();
  }

  setSpeed(spd) {
    this.speed = spd;
    this.videoA.playbackRate = spd;
    this.videoB.playbackRate = spd;
  }

  restart() {
    clearTimeout(this.wheelResumeTimer);
    this.pendingSeek = null;
    this.resumeAfterSeek = false;
    this.allowProgressDrop = true;
    this.virtualTime = 0;
    this.lastProgress = 0;
    this._renderProgress(0);
    this.state = 'INTRO';
    this.activeSlot = 'A';
    if (bgUniforms) bgUniforms.uMix.value = 0.0;

    this.videoB.pause();
    if (this.bPreloaded) {
      const parkSec = this.useStopgap ? Math.max(0, this.introDuration - 6.0) : 0;
      this._setTime(this.videoB, parkSec);
    }

    this._setTime(this.videoA, 0);
    this.videoA.playbackRate = this.speed;
    this.videoA.play().catch(() => { });
    if (bgAudio && this.audioSrc) {
      bgAudio.currentTime = 0;
      this._tryPlayAudio();
    }
    this._requestWakeLock();
  }

  scrubTo(tIntro, opts = {}) {
    const { resume = false, autoResumeMs = 0 } = opts;
    clearTimeout(this.wheelResumeTimer);
    const target = Math.max(0, Math.min(this.introDuration, tIntro));
    this.allowProgressDrop = true;

    if (this.state !== 'SCRUBBING') {
      this.state = 'SCRUBBING';
      this.activeSlot = 'A';
      if (bgUniforms) bgUniforms.uMix.value = 0.0;
      this.videoB.pause();
    }
    if (!resume) {
      this.videoA.pause();
    }

    this.virtualTime = target;
    const p = Math.min(1, target / this.introDuration);
    this.lastProgress = p;
    this._renderProgress(p);

    this.resumeAfterSeek = resume;
    if (!this.videoA.seeking) {
      if (Math.abs(this.videoA.currentTime - target) > 0.012) {
        this._setTime(this.videoA, target);
      } else if (resume) {
        this.resumeAfterSeek = false;
        this.endScrub();
      }
    } else {
      this.pendingSeek = target;
    }

    if (autoResumeMs > 0 && !handTrackingActive) {
      this.wheelResumeTimer = setTimeout(() => {
        if (this.state === 'SCRUBBING' && !handTrackingActive) {
          this.endScrub();
        }
      }, autoResumeMs);
    }
  }

  scrubBy(deltaSec) {
    const cur = this.getIntroProgressTime();
    this.scrubTo(cur + deltaSec, { resume: true });
  }

  endScrub() {
    if (handTrackingActive) return;
    clearTimeout(this.wheelResumeTimer);
    this.state = 'INTRO';
    this.activeSlot = 'A';
    if (bgUniforms) bgUniforms.uMix.value = 0.0;
    this.videoB.pause();
    this.videoA.playbackRate = this.speed;
    this.videoA.play().catch(() => { });
  }

  setVisibilityPaused(hidden) {
    if (hidden) {
      if (this.state !== 'PAUSED') {
        this.prePauseState = this.state;
        this.state = 'PAUSED';
        this.videoA.pause();
        this.videoB.pause();
        if (bgAudio) bgAudio.pause();
      }
    } else if (this.state === 'PAUSED') {
      this.state = this.prePauseState || 'INTRO';
      if (this.state !== 'SCRUBBING' && !handTrackingActive) {
        this._activeVideo().play().catch(() => { });
      }
      this._tryPlayAudio();
      this._requestWakeLock();
    }
  }

  getIntroProgressTime() {
    if (this.state === 'LOOP' || this.state === 'TAIL_BRIDGE') return this.introDuration;
    if (this.state === 'SCRUBBING' && this.pendingSeek !== null) return this.pendingSeek;
    return Math.max(0, Math.min(this.introDuration, this.videoA.currentTime || 0));
  }

  _enterLoopFromIntroEnd() {
    if (this.state !== 'INTRO') return;
    this.virtualTime = this.introDuration;
    this.lastProgress = 1.0;
    this._renderProgress(1.0);

    if (!this.useStopgap && this.tailConfig) {
      if (!this.bPreloaded) this._preloadStandby();
      this.state = 'LOOP';
      this.activeSlot = 'B';
      this._setTime(this.videoB, 0);
      this.videoB.playbackRate = this.speed;
      const activateTail = () => {
        if (this.state !== 'LOOP' || this.activeSlot !== 'B') return;
        this.videoA.pause();
        if (bgUniforms) {
          bgUniforms.uZoomB.value = bgUniforms.uZoomA.value;
          bgUniforms.uMix.value = 1.0;
        }
      };
      this.videoB.play().then(activateTail).catch(() => { });
      if (this.videoB.readyState >= 2) {
        activateTail();
      } else {
        this.videoB.addEventListener('canplay', activateTail, { once: true });
      }
    } else {
      this.state = 'LOOP';
      this._swapStopgapSlot();
    }
  }

  _swapStopgapSlot() {
    if (!this.bPreloaded) this._preloadStandby();
    const nextSlot = this.activeSlot === 'A' ? 'B' : 'A';
    const nextEl = nextSlot === 'B' ? this.videoB : this.videoA;
    const prevEl = this._activeVideo();
    const loopStart = Math.max(0, this.introDuration - 6.0);

    this.activeSlot = nextSlot;
    if (bgUniforms) bgUniforms.uMix.value = nextSlot === 'B' ? 1.0 : 0.0;
    if (nextEl.paused) {
      this._setTime(nextEl, loopStart);
      nextEl.playbackRate = this.speed;
      nextEl.play().catch(() => { });
    }
    prevEl.pause();
    this._setTime(prevEl, loopStart);
  }

  _tickFrame(mediaTime) {
    if (!ENDLESS_BLOOM) {
      if (videoTex) videoTex.needsUpdate = true;
      const dur = this.videoA.duration || this.introDuration;
      this._renderProgress(Math.max(0, Math.min(1, (this.videoA.currentTime || 0) / dur)));
      return;
    }

    if (this.activeSlot === 'B' && videoTexB) videoTexB.needsUpdate = true;
    else if (videoTex) videoTex.needsUpdate = true;
    if (bgUniforms && bgUniforms.uMix.value > 0.001 && bgUniforms.uMix.value < 0.999) {
      if (videoTex) videoTex.needsUpdate = true;
      if (videoTexB) videoTexB.needsUpdate = true;
    }
    needsRender = true;

    if (this.state === 'INTRO') {
      if (this.videoA.seeking) return;
      const t = Number.isFinite(mediaTime) ? mediaTime : (this.videoA.currentTime || 0);
      if (t >= this.introDuration * 0.5) {
        if (!this.bPreloaded) this._preloadStandby();
        this._prefetchOtherMode(false);
      }

      if (this.useStopgap) {
        const fadeDur = 1.5;
        const fadeStart = Math.max(0, this.introDuration - fadeDur);
        if (t >= fadeStart) {
          if (!this.bPreloaded) this._preloadStandby();
          const loopStart = Math.max(0, this.introDuration - 6.0);
          if (this.videoB.paused && this.videoB.readyState >= 2) {
            this._setTime(this.videoB, loopStart);
            this.videoB.playbackRate = this.speed;
            this.videoB.play().catch(() => { });
          }
          const mix = Math.max(0, Math.min(1, (t - fadeStart) / fadeDur));
          if (bgUniforms) bgUniforms.uMix.value = mix;
          if (t >= this.introDuration - 1.0 / this.fps) {
            this._enterLoopFromIntroEnd();
          }
        }
      } else if (t >= this.introDuration - 1.0 / this.fps) {
        this._enterLoopFromIntroEnd();
      }

      this.virtualTime = Math.max(this.virtualTime, Math.min(this.introDuration, t));
      const p = Math.min(1, this.virtualTime / this.introDuration);
      this._assertMonotonicAndRender(p);
    } else if (this.state === 'LOOP') {
      this._assertMonotonicAndRender(1.0);
      if (!this.useStopgap && this.tailConfig) {
        const guard = this.tailConfig.loopEnd - 1.5 / this.fps;
        const tB = Number.isFinite(mediaTime) ? mediaTime : (this.videoB.currentTime || 0);
        if (tB >= guard && !this.videoB.seeking) {
          this._setTime(this.videoB, this.tailConfig.loopStart);
        }
      } else if (this.useStopgap) {
        const active = this._activeVideo();
        const standby = this._standbyVideo();
        const t = Number.isFinite(mediaTime) ? mediaTime : (active.currentTime || 0);
        const fadeDur = 1.5;
        const fadeStart = Math.max(0, this.introDuration - fadeDur);
        const loopStart = Math.max(0, this.introDuration - 6.0);

        if (t >= fadeStart) {
          if (standby.paused && standby.readyState >= 2) {
            this._setTime(standby, loopStart);
            standby.playbackRate = this.speed;
            standby.play().catch(() => { });
          }
          const frac = Math.max(0, Math.min(1, (t - fadeStart) / fadeDur));
          if (bgUniforms) {
            bgUniforms.uMix.value = this.activeSlot === 'A' ? frac : (1.0 - frac);
          }
          if (t >= this.introDuration - 1.5 / this.fps) {
            this._swapStopgapSlot();
          }
        } else if (bgUniforms) {
          bgUniforms.uMix.value = this.activeSlot === 'B' ? 1.0 : 0.0;
        }
      }
    }
  }

  _assertMonotonicAndRender(p) {
    if (p < this.lastProgress - 1e-4 && !this.allowProgressDrop) {
      console.error('[PlaybackController] Progress decreased:', this.lastProgress, '->', p);
    }
    this.allowProgressDrop = false;
    this.lastProgress = p;
    this._renderProgress(p);
  }

  _renderProgress(p) {
    const clamped = Math.max(0, Math.min(1, p));
    progressBar.style.transform = `scaleX(${clamped})`;
  }

  _attachRvfc(el) {
    if (!el || typeof el.requestVideoFrameCallback !== 'function') return false;
    if (this._rvfcBound && this._rvfcBound.has(el)) return true;
    if (!this._rvfcBound) this._rvfcBound = new WeakSet();
    this._rvfcBound.add(el);
    const onFrame = (_now, meta) => {
      if (this.state !== 'PAUSED' && this.state !== 'SWITCHING') {
        const isActive = (el === this.videoA && this.activeSlot === 'A') || (el === this.videoB && this.activeSlot === 'B');
        if (isActive || !ENDLESS_BLOOM) {
          this._tickFrame(meta.mediaTime);
        }
      }
      if (el === this.videoA || el === this.videoB) {
        el.requestVideoFrameCallback(onFrame);
      } else {
        this._rvfcBound.delete(el);
      }
    };
    el.requestVideoFrameCallback(onFrame);
    return true;
  }

  _startProgressWatcher() {
    const hasA = this._attachRvfc(this.videoA);
    const hasB = this._attachRvfc(this.videoB);
    if (!hasA || !hasB) {
      const rafLoop = () => {
        if (this.state !== 'PAUSED' && this.state !== 'SWITCHING') {
          this._tickFrame(this._activeVideo().currentTime);
        }
        requestAnimationFrame(rafLoop);
      };
      requestAnimationFrame(rafLoop);
    }
  }

  async _requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !this.wakeLock && !document.hidden) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
      }
    } catch (_) { }
  }
}

const controller = new PlaybackController(video, tailVideo);
window.__controller = controller;
controller.init();

if (modeBtn) {
  modeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    controller.switchMode(otherMode(ACTIVE_MODE));
    triggerControlsActive();
  });
  modeBtn.addEventListener('mouseenter', () => controller._prefetchOtherMode(true));
  modeBtn.addEventListener('focus', () => controller._prefetchOtherMode(true));
}

if (soundBtn) {
  soundBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    controller.toggleSound();
    triggerControlsActive();
  });
}

function applyResponsiveVideoSource() {
  controller.setAspect((window.innerWidth >= window.innerHeight) ? 'landscape' : 'portrait');
}

// ------------------------------------------------------------------------
// 2. SIGNAL FILTERING (One Euro Filter + Spring Physics) FOR ULTRA-SMOOTH GESTURE
// ------------------------------------------------------------------------
class OneEuroFilter {
  constructor(minCutoff = 1.15, beta = 0.085, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }
  alpha(cutoff, dt) {
    const tau = 1.0 / (2.0 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / Math.max(dt, 1e-4));
  }
  filter(x, t) {
    if (this.xPrev === null || this.tPrev === null) {
      this.xPrev = x;
      this.dxPrev = 0;
      this.tPrev = t;
      return x;
    }
    const dt = Math.max(0.004, Math.min(0.15, t - this.tPrev));
    this.tPrev = t;

    const dx = (x - this.xPrev) / dt;
    const aD = this.alpha(this.dCutoff, dt);
    const dxHat = this.dxPrev + aD * (dx - this.dxPrev);
    this.dxPrev = dxHat;

    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const aX = this.alpha(cutoff, dt);
    const xHat = this.xPrev + aX * (x - this.xPrev);
    this.xPrev = xHat;
    return xHat;
  }
  reset(val = null) {
    this.xPrev = val;
    this.dxPrev = 0;
    this.tPrev = null;
  }
}

function stepSpring(state, target, dt, stiffness = 115, damping = 19) {
  const clampedDt = Math.min(dt, 0.04);
  const force = (target - state.val) * stiffness;
  state.vel = (state.vel + force * clampedDt) * Math.exp(-damping * clampedDt);
  state.val += state.vel * clampedDt;
  return state.val;
}

// Gesture State
const fxState = {
  spiralBurst: 0.0,
  bloomNorm: 0.35
};

const bloomSpring = { val: 0.35, vel: 0 };
const handXSpring = { val: 0, vel: 0 };
const handYSpring = { val: 0, vel: 0 };
const handRollSpring = { val: 0, vel: 0 };

let targetBloomNorm = 0.35;
let targetHandX = 0;
let targetHandY = 0;
let targetHandRoll = 0;
let handDetectedLast = false;
let gestureLastMoveTime = 0;

function scheduleSeek(targetSec, opts) {
  controller.scrubTo(targetSec, opts);
}

// ------------------------------------------------------------------------
// 3. THREE.JS HDR BLOOM PIPELINE + 3D SPARKLE SPIRAL + SPARKLE GRADIENTS
// ------------------------------------------------------------------------
let composer = null;
let bloomPass = null;
let bgUniforms = null;
let spiralUniforms = null;
let ribbonUniforms = null;
let spiralGroup = null;
let ribbonMeshes = [];
let perspCam = null;
let renderer = null;
let videoTex = null;
let videoTexB = null;
let webglActive = false;
let needsRender = true;
const videoTexMap = new WeakMap();

function getVideoTexture(el) {
  if (!el) return null;
  let tex = videoTexMap.get(el);
  if (!tex) {
    tex = new THREE.VideoTexture(el);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.colorSpace = THREE.NoColorSpace;
    tex.generateMipmaps = false;
    videoTexMap.set(el, tex);
  }
  tex.needsUpdate = true;
  return tex;
}

function initPremiumWebGL() {
  try {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);

    renderer = new THREE.WebGLRenderer({
      canvas: webglCanvas,
      antialias: false,
      powerPreference: 'high-performance',
      alpha: false
    });
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    renderer.toneMapping = THREE.NoToneMapping;

    // Pass 1 Scene: Fullscreen Video + Breeze Petal Motion + Floral Radiance + Sparkle Gradients
    const bgScene = new THREE.Scene();
    const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    videoTex = getVideoTexture(video);
    videoTexB = getVideoTexture(tailVideo);

    bgUniforms = {
      uVideo: { value: videoTex },
      uVideoB: { value: videoTexB },
      uViewSize: { value: new THREE.Vector2(w, h) },
      uVideoSize: { value: new THREE.Vector2(1920, 1080) },
      uVideoSizeB: { value: new THREE.Vector2(1920, 1080) },
      uZoomA: { value: controller._zoomFor(ACTIVE_MODE, controller.aspect || controller._neededAspect()) },
      uZoomB: { value: 1.0 },
      uMix: { value: 0.0 },
      uTime: { value: 0 },
      uAliveAmount: { value: 0 },
      uBloomNorm: { value: 0.35 },
      uGestureEnergy: { value: 0 },
      uHandOffset: { value: new THREE.Vector2(0, 0) }
    };

    const bgMat = new THREE.ShaderMaterial({
      uniforms: bgUniforms,
      depthWrite: false,
      depthTest: false,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;

        uniform sampler2D uVideo;
        uniform sampler2D uVideoB;
        uniform vec2 uViewSize;
        uniform vec2 uVideoSize;
        uniform vec2 uVideoSizeB;
        uniform float uZoomA;
        uniform float uZoomB;
        uniform float uMix;
        uniform float uTime;
        uniform float uAliveAmount;
        uniform float uBloomNorm;
        uniform float uGestureEnergy;
        uniform vec2 uHandOffset;

        vec2 getCoverUv(vec2 uv, vec2 viewSize, vec2 texSize, float zoom) {
          float viewAspect = viewSize.x / max(viewSize.y, 1.0);
          float texAspect = texSize.x / max(texSize.y, 1.0);
          vec2 scale = vec2(1.0);
          if (viewAspect > texAspect) {
            scale.y = texAspect / viewAspect;
          } else {
            scale.x = viewAspect / texAspect;
          }
          return ((uv - 0.5) * scale) / max(zoom, 0.5) + 0.5;
        }

        float hash21(vec2 p) {
          p = fract(p * vec2(234.34, 435.345));
          p += dot(p, p + 34.23);
          return fract(p.x * p.y);
        }

        float organicSparkle(vec2 uv, vec2 gridScale, float speed, float time, out float isBokeh) {
          vec2 gv = uv * gridScale;
          vec2 id = floor(gv);
          vec2 f = fract(gv) - 0.5;
          float rnd = hash21(id);
          isBokeh = 0.0;
          if (rnd < 0.74) return 0.0;

          vec2 jitter = vec2(hash21(id + 13.7) - 0.5, hash21(id + 29.1) - 0.5) * 0.34;
          vec2 d = f - jitter;
          float ang = hash21(id + 71.3) * 3.14159;
          float cs = cos(ang), sn = sin(ang);
          vec2 rd = vec2(d.x * cs - d.y * sn, d.x * sn + d.y * cs);

          float twinkle = pow(0.5 + 0.5 * sin(time * speed + rnd * 47.0), 5.0);
          float dist = length(d);

          // Mix soft cinematic bokeh discs & crisp rotated diamond glints
          if (rnd > 0.90) {
            isBokeh = 1.0;
            float disc = smoothstep(0.26, 0.08, dist);
            float rim = smoothstep(0.26, 0.20, dist) * smoothstep(0.11, 0.20, dist);
            return (disc * 0.42 + rim * 0.35) * (0.45 + 0.55 * twinkle);
          }
          float core = exp(-dist * 18.0);
          float crossRays = smoothstep(0.018, 0.0, abs(rd.x)) * smoothstep(0.20, 0.0, abs(rd.y))
                          + smoothstep(0.018, 0.0, abs(rd.y)) * smoothstep(0.20, 0.0, abs(rd.x));
          return (core * 1.1 + crossRays * 0.55) * twinkle;
        }

        vec3 toLinear(vec3 c) {
          return pow(max(c, vec3(0.0)), vec3(2.2));
        }

        vec3 sampleVideoWithMargin(sampler2D tex, vec2 uv) {
          vec2 cuv = clamp(uv, 0.003, 0.997);
          // Avoid stretching the ribbon at the bottom center edge when zoomed out
          if (uv.y < 0.003 && cuv.x > 0.30 && cuv.x < 0.70) {
            vec3 bL = toLinear(texture2D(tex, vec2(0.22, 0.008)).rgb);
            vec3 bR = toLinear(texture2D(tex, vec2(0.78, 0.008)).rgb);
            return mix(bL, bR, (cuv.x - 0.30) / 0.40);
          }
          return toLinear(texture2D(tex, cuv).rgb);
        }

        void main() {
          vec2 baseUv = getCoverUv(vUv, uViewSize, uVideoSize, uZoomA);
          vec3 colA = sampleVideoWithMargin(uVideo, baseUv);
          vec3 col = colA;
          if (uMix > 0.001) {
            vec2 baseUvB = getCoverUv(vUv, uViewSize, uVideoSizeB, uZoomB);
            vec3 colB = sampleVideoWithMargin(uVideoB, baseUvB);
            col = mix(colA, colB, uMix);
          }
          gl_FragColor = vec4(col, 1.0);
        }
      `
    });
    bgScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bgMat));

    // Pass 2 Scene
    const fxScene = new THREE.Scene();
    perspCam = new THREE.PerspectiveCamera(46, w / h, 0.1, 60);
    perspCam.position.set(0, 0, 7.2);

    spiralGroup = new THREE.Group();
    fxScene.add(spiralGroup);

    // HDR EffectComposer with HalfFloat render target + UnrealBloomPass
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: 0
    });
    composer = new EffectComposer(renderer, rt);

    const bgPass = new RenderPass(bgScene, orthoCam);
    composer.addPass(bgPass);

    const fxPass = new RenderPass(fxScene, perspCam);
    fxPass.clear = false;
    fxPass.clearDepth = true;
    composer.addPass(fxPass);

    // Bloom threshold 1.05 is inert on SDR [0,1] frames; skip UnrealBloomPass (saves 5+ fullscreen passes/frame)
    composer.addPass(new OutputPass());

    webglActive = true;
  } catch (err) {
    console.warn('WebGL pipeline fallback to native video:', err);
    webglActive = false;
  }
}

initPremiumWebGL();

function handleResize() {
  applyResponsiveVideoSource();
  if (!webglActive || !renderer || !composer) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);

  perspCam.aspect = w / h;
  perspCam.updateProjectionMatrix();

  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  if (bloomPass) bloomPass.resolution.set(w, h);
  bgUniforms.uViewSize.value.set(w, h);
  needsRender = true;
}

window.addEventListener('resize', handleResize);
window.addEventListener('orientationchange', () => setTimeout(handleResize, 150));

// Sync actual video dimensions once metadata loads
video.addEventListener('loadedmetadata', () => {
  if (bgUniforms && video.videoWidth && video.videoHeight) {
    bgUniforms.uVideoSize.value.set(video.videoWidth, video.videoHeight);
  }
});
tailVideo.addEventListener('loadedmetadata', () => {
  if (bgUniforms && tailVideo.videoWidth && tailVideo.videoHeight) {
    bgUniforms.uVideoSizeB.value.set(tailVideo.videoWidth, tailVideo.videoHeight);
  }
});

document.addEventListener('visibilitychange', () => {
  controller.setVisibilityPaused(document.hidden);
});

// ------------------------------------------------------------------------
// 4. TRANSPORT & HUD LOGIC
// ------------------------------------------------------------------------
const speedSteps = [0.5, 1.0, 1.5, 2.0];
let speedIdx = 1;
let hudTimeout = null;
let idleTimer = null;

function showBloomHud(pct, label = 'BLOOM', persist = false) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  bloomText.textContent = label.includes('LIVING') ? label : `${label}: ${clamped}%`;
  bloomMiniFill.style.width = `${clamped}%`;
  bloomHud.classList.add('visible');
  clearTimeout(hudTimeout);
  if (!handTrackingActive && !persist) {
    hudTimeout = setTimeout(() => bloomHud.classList.remove('visible'), 1300);
  }
}

function restartAnimation() {
  if (handTrackingActive) stopHandTracking();
  targetBloomNorm = 0;
  bloomSpring.val = 0;
  bloomSpring.vel = 0;
  controller.restart();
  triggerControlsActive();
}

restartBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  restartAnimation();
});

speedBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  speedIdx = (speedIdx + 1) % speedSteps.length;
  const spd = speedSteps[speedIdx];
  controller.setSpeed(spd);
  speedBtn.textContent = spd.toFixed(1) + 'x';
  triggerControlsActive();
});

function formatTime(s) {
  const sec = Math.floor(s || 0);
  const m = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

progressTrack.addEventListener('click', (e) => {
  const rect = progressTrack.getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const target = pct * DURATION;
  controller.scrubTo(target, { resume: true });
});

function triggerControlsActive() {
  controlsPill.classList.remove('faded');
  clearTimeout(idleTimer);
  if (!handTrackingActive) {
    idleTimer = setTimeout(() => controlsPill.classList.add('faded'), 3500);
  }
}

window.addEventListener('mousemove', triggerControlsActive);
window.addEventListener('touchstart', triggerControlsActive);
triggerControlsActive();

// ------------------------------------------------------------------------
// 5. TOUCHSCREEN & POINTER FINGER GESTURES + SPIRAL STEERING
// ------------------------------------------------------------------------
let isDragging = false;
let dragMoved = false;
let dragStartX = 0;
let dragStartY = 0;
let dragStartTime = 0;
let pinchStartDist = 0;
let pinchStartTime = 0;

function getTouchDist(t1, t2) {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
}

function updatePointerSpiralPos(clientX, clientY) {
  if (handTrackingActive) return;
  targetHandX = ((clientX / window.innerWidth) - 0.5) * 2.0;
  targetHandY = -((clientY / window.innerHeight) - 0.5) * 2.0;
  targetHandRoll = targetHandX * 0.35;
}

viewport.addEventListener('touchstart', (e) => {
  gestureHint.classList.add('hidden');
  if (handTrackingActive) return;
  if (e.touches.length === 2) {
    pinchStartDist = getTouchDist(e.touches[0], e.touches[1]);
    pinchStartTime = controller.getIntroProgressTime();
    controller.scrubTo(pinchStartTime, { resume: false });
    dragMoved = true;
  } else if (e.touches.length === 1) {
    isDragging = true;
    dragMoved = false;
    dragStartX = e.touches[0].clientX;
    dragStartY = e.touches[0].clientY;
    dragStartTime = controller.getIntroProgressTime();
    updatePointerSpiralPos(dragStartX, dragStartY);
  }
  triggerControlsActive();
}, { passive: false });

viewport.addEventListener('touchmove', (e) => {
  if (handTrackingActive) return;
  e.preventDefault();
  const dur = DURATION;

  if (e.touches.length === 2 && pinchStartDist > 0) {
    const curDist = getTouchDist(e.touches[0], e.touches[1]);
    const cx = (e.touches[0].clientX + e.touches[1].clientX) * 0.5;
    const cy = (e.touches[0].clientY + e.touches[1].clientY) * 0.5;
    updatePointerSpiralPos(cx, cy);
    const deltaRatio = (curDist - pinchStartDist) / Math.min(window.innerWidth, window.innerHeight);
    const newTime = Math.max(0, Math.min(dur, pinchStartTime + deltaRatio * 20.0));
    scheduleSeek(newTime, { resume: false });
    const bloomNorm = Math.max(0, Math.min(1, (newTime - BLOOM_START_SEC) / (BLOOM_END_SEC - BLOOM_START_SEC)));
    targetBloomNorm = bloomNorm;
    gestureLastMoveTime = performance.now() * 0.001;
    fxState.spiralBurst = Math.min(1.0, fxState.spiralBurst + 0.14);
    showBloomHud(bloomNorm * 100, 'PINCH BLOOM');
  } else if (e.touches.length === 1 && isDragging) {
    const dx = e.touches[0].clientX - dragStartX;
    const dy = dragStartY - e.touches[0].clientY;
    updatePointerSpiralPos(e.touches[0].clientX, e.touches[0].clientY);
    if (Math.hypot(dx, dy) > 8) {
      if (!dragMoved) {
        dragMoved = true;
      }
      const primaryDelta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
      const span = Math.max(window.innerWidth, window.innerHeight) * 0.65;
      const newTime = Math.max(0, Math.min(dur, dragStartTime + (primaryDelta / span) * dur));
      scheduleSeek(newTime, { resume: false });
      const bloomNorm = Math.max(0, Math.min(1, (newTime - BLOOM_START_SEC) / (BLOOM_END_SEC - BLOOM_START_SEC)));
      targetBloomNorm = bloomNorm;
      gestureLastMoveTime = performance.now() * 0.001;
      fxState.spiralBurst = Math.min(1.0, fxState.spiralBurst + 0.12);
      showBloomHud(bloomNorm * 100, 'BLOOM');
    }
  }
}, { passive: false });

viewport.addEventListener('touchend', (e) => {
  if (handTrackingActive) return;
  triggerControlsActive();
  if (dragMoved) controller.endScrub();
  isDragging = false;
  dragMoved = false;
  pinchStartDist = 0;
});

viewport.addEventListener('mousedown', (e) => {
  if (handTrackingActive || e.button !== 0) return;
  isDragging = true;
  dragMoved = false;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  dragStartTime = controller.getIntroProgressTime();
  gestureHint.classList.add('hidden');
  updatePointerSpiralPos(e.clientX, e.clientY);
});

window.addEventListener('mousemove', (e) => {
  if (!handTrackingActive) {
    updatePointerSpiralPos(e.clientX, e.clientY);
  }
  if (!isDragging || handTrackingActive) return;
  const dx = e.clientX - dragStartX;
  const dy = dragStartY - e.clientY;
  if (Math.hypot(dx, dy) > 6) {
    if (!dragMoved) {
      dragMoved = true;
    }
    const dur = DURATION;
    const primaryDelta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
    const span = Math.max(window.innerWidth, window.innerHeight) * 0.55;
    const newTime = Math.max(0, Math.min(dur, dragStartTime + (primaryDelta / span) * dur));
    scheduleSeek(newTime, { resume: false });
    const bloomNorm = Math.max(0, Math.min(1, (newTime - BLOOM_START_SEC) / (BLOOM_END_SEC - BLOOM_START_SEC)));
    targetBloomNorm = bloomNorm;
    gestureLastMoveTime = performance.now() * 0.001;
    fxState.spiralBurst = Math.min(1.0, fxState.spiralBurst + 0.12);
    showBloomHud(bloomNorm * 100, 'BLOOM');
  }
});

window.addEventListener('mouseup', () => {
  if (!isDragging || handTrackingActive) return;
  triggerControlsActive();
  if (dragMoved) controller.endScrub();
  isDragging = false;
  dragMoved = false;
});

viewport.addEventListener('wheel', (e) => {
  if (handTrackingActive) return;
  e.preventDefault();
  const dur = DURATION;
  const delta = (-e.deltaY) * 0.012;
  const newTime = Math.max(0, Math.min(dur, controller.getIntroProgressTime() + delta));
  scheduleSeek(newTime, { resume: false, autoResumeMs: 450 });
  const bloomNorm = Math.max(0, Math.min(1, (newTime - BLOOM_START_SEC) / (BLOOM_END_SEC - BLOOM_START_SEC)));
  targetBloomNorm = bloomNorm;
  gestureLastMoveTime = performance.now() * 0.001;
  fxState.spiralBurst = Math.min(1.0, fxState.spiralBurst + 0.1);
  showBloomHud(bloomNorm * 100, 'BLOOM');
  triggerControlsActive();
}, { passive: false });

// ------------------------------------------------------------------------
// 6. AI CAMERA HAND & FINGER GESTURE TRACKING (1-Euro Filter + Living Bloom)
// ------------------------------------------------------------------------
let mpHands = null;
let mpCamera = null;

const fBloom = new OneEuroFilter(2.6, 0.25, 1.0);
const fHandX = new OneEuroFilter(2.2, 0.12, 1.0);
const fHandY = new OneEuroFilter(2.2, 0.12, 1.0);
const fHandRoll = new OneEuroFilter(1.8, 0.08, 1.0);

function loadScript(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${url}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = url;
    s.crossOrigin = 'anonymous';
    const timer = setTimeout(() => {
      s.remove();
      reject(new Error(`Script timeout: ${url}`));
    }, timeoutMs);
    s.onload = () => { clearTimeout(timer); resolve(); };
    s.onerror = () => { clearTimeout(timer); s.remove(); reject(new Error(`Script failed: ${url}`)); };
    document.head.appendChild(s);
  });
}

async function loadScriptWithFallback(localUrl, cdnUrl) {
  try {
    await loadScript(localUrl, 12000);
  } catch (_) {
    await loadScript(cdnUrl, 15000);
  }
}

function isSlowNetworkOrMobile() {
  const conn = navigator.connection;
  if (conn && (conn.saveData || conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g' || conn.effectiveType === '3g')) {
    return true;
  }
  return window.innerWidth < 768;
}

async function startHandTracking() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast.show('Camera access requires HTTPS or localhost. Touch pinch & drag are active!');
    return;
  }

  handCamBtn.textContent = 'Loading...';
  handCamBtn.disabled = true;

  try {
    await loadScriptWithFallback(
      '/static/vendor/mediapipe/hands/hands.js',
      'https://cdn.jsdelivr.net/npm/@mediapipe/hands/hands.js'
    );
    await loadScriptWithFallback(
      '/static/vendor/mediapipe/camera_utils/camera_utils.js',
      'https://cdn.jsdelivr.net/npm/@mediapipe/camera_utils/camera_utils.js'
    );

    if (!mpHands) {
      mpHands = new window.Hands({
        locateFile: (file) => `/static/vendor/mediapipe/hands/${file}`
      });
      mpHands.setOptions({
        maxNumHands: 1,
        modelComplexity: 0,
        minDetectionConfidence: 0.58,
        minTrackingConfidence: 0.58
      });
      mpHands.onResults(onHandResults);
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 240 } },
      audio: false
    });
    webcamVideo.srcObject = stream;
    await webcamVideo.play();

    mpCamera = new window.Camera(webcamVideo, {
      onFrame: async () => {
        if (handTrackingActive && mpHands) {
          await mpHands.send({ image: webcamVideo });
        }
      },
      width: 320,
      height: 240
    });
    await mpCamera.start();

    handTrackingActive = true;
    fBloom.reset();
    fHandX.reset();
    fHandY.reset();
    fHandRoll.reset();

    const handStartSec = controller.getIntroProgressTime();
    controller.scrubTo(handStartSec, { resume: false });
    bloomMode = 'GESTURE_SCRUB';

    handCamBtn.classList.add('active');
    handCamBtn.textContent = 'Hand On';
    handCamBtn.disabled = false;
    handCamPip.classList.add('active');
    gestureHint.classList.remove('hidden');
    setTimeout(() => gestureHint.classList.add('hidden'), 5000);

    const initialNorm = Math.max(0, Math.min(1, (handStartSec - BLOOM_START_SEC) / (BLOOM_END_SEC - BLOOM_START_SEC)));
    bloomSpring.val = initialNorm;
    bloomSpring.vel = 0;
    targetBloomNorm = initialNorm;
  } catch (err) {
    console.error(err);
    handCamBtn.textContent = 'Hand Cam';
    handCamBtn.disabled = false;
    toast.show('Camera unavailable (' + err.message + '). Use touch or drag.', () => startHandTracking());
  }
}

function stopHandTracking() {
  handTrackingActive = false;
  handDetectedLast = false;
  if (mpCamera) {
    try { mpCamera.stop(); } catch (e) { }
    mpCamera = null;
  }
  if (webcamVideo.srcObject) {
    webcamVideo.srcObject.getTracks().forEach(t => t.stop());
    webcamVideo.srcObject = null;
  }
  bloomMode = 'LIVE_LOOP';
  handCamBtn.classList.remove('active');
  handCamBtn.textContent = 'Hand Cam';
  handCamPip.classList.remove('active');
  gestureHint.classList.add('hidden');
  bloomHud.classList.remove('visible');
  controller.endScrub();
}

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function smoothStep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function onHandResults(results) {
  handCtx.clearRect(0, 0, handCanvas.width, handCanvas.height);
  handCtx.drawImage(results.image, 0, 0, handCanvas.width, handCanvas.height);

  const nowSec = performance.now() * 0.001;

  if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
    const lm = results.multiHandLandmarks[0];
    handDetectedLast = true;

    // Robust palm normalization combining height (0->9) and palm span (5->17)
    const palmScale = Math.max(0.06, Math.hypot(
      dist2D(lm[0], lm[9]) * 0.78,
      dist2D(lm[5], lm[17]) * 0.88
    ));

    // Thumb Tip (4) to Index Tip (8) + Four-Finger Extension
    const pinchDist = dist2D(lm[4], lm[8]) / palmScale;
    const fingerSpread = (
      dist2D(lm[0], lm[8]) +
      dist2D(lm[0], lm[12]) +
      dist2D(lm[0], lm[16]) +
      dist2D(lm[0], lm[20])
    ) / (4.0 * palmScale);

    const pinchNorm = smoothStep(0.18, 1.05, pinchDist);
    const palmNorm = smoothStep(0.75, 1.72, fingerSpread);
    const rawBloom = 0.62 * pinchNorm + 0.38 * palmNorm;

    // Mirrored hand position (-1..+1) & wrist roll angle
    const palmCenterX = (lm[0].x + lm[9].x) * 0.5;
    const palmCenterY = (lm[0].y + lm[9].y) * 0.5;
    const rawX = (0.5 - palmCenterX) * 2.2;
    const rawY = (0.5 - palmCenterY) * 2.0;
    const rawRoll = Math.atan2(lm[9].x - lm[0].x, lm[0].y - lm[9].y);

    // Apply 1€ Adaptive Filters
    const filteredBloom = fBloom.filter(rawBloom, nowSec);
    const filteredX = fHandX.filter(rawX, nowSec);
    const filteredY = fHandY.filter(rawY, nowSec);
    const filteredRoll = fHandRoll.filter(rawRoll, nowSec);

    targetBloomNorm = filteredBloom;
    targetHandX = filteredX;
    targetHandY = filteredY;
    targetHandRoll = filteredRoll;

    // Draw crisp rose-gold tracking overlay on PiP
    const cw = handCanvas.width, ch = handCanvas.height;
    const pThumb = { x: lm[4].x * cw, y: lm[4].y * ch };
    const pIndex = { x: lm[8].x * cw, y: lm[8].y * ch };

    handCtx.strokeStyle = 'rgba(248, 165, 194, 0.92)';
    handCtx.lineWidth = 2.5;
    handCtx.beginPath();
    handCtx.moveTo(pThumb.x, pThumb.y);
    handCtx.lineTo(pIndex.x, pIndex.y);
    handCtx.stroke();

    [lm[4], lm[8], lm[12], lm[16], lm[20]].forEach((pt, idx) => {
      handCtx.fillStyle = idx < 2 ? '#ffd6a5' : '#f8a5c2';
      handCtx.beginPath();
      handCtx.arc(pt.x * cw, pt.y * ch, idx < 2 ? 4.5 : 3, 0, 2 * Math.PI);
      handCtx.fill();
    });

    handStatus.textContent = `Bloom ${Math.round(filteredBloom * 100)}%`;
  } else {
    handDetectedLast = false;
    handStatus.textContent = 'Show Hand';
  }
}

handCamBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (handTrackingActive) {
    stopHandTracking();
  } else {
    startHandTracking();
  }
});

// ------------------------------------------------------------------------
// 7. UNIFIED 60-120FPS PHYSICS & PREMIUM 3D RENDER LOOP
// ------------------------------------------------------------------------
let lastFrameMs = performance.now();
let spinPhase = 0;
let frameCount = 0;

function masterTick(nowMs) {
  requestAnimationFrame(masterTick);
  const dt = Math.max(0.001, Math.min(0.05, (nowMs - lastFrameMs) * 0.001));
  lastFrameMs = nowMs;
  const tSec = nowMs * 0.001;

  // Smooth spring updates
  if (handTrackingActive && bloomMode === 'GESTURE_SCRUB') {
    const prevVal = bloomSpring.val;
    stepSpring(bloomSpring, targetBloomNorm, dt, 240, 28);
    const velocity = Math.abs(bloomSpring.val - prevVal) / dt;
    fxState.spiralBurst = Math.min(1.0, Math.max(fxState.spiralBurst * Math.exp(-dt * 3.5), velocity * 0.85));

    const targetSec = BLOOM_START_SEC + bloomSpring.val * (BLOOM_END_SEC - BLOOM_START_SEC);
    if (Math.abs(controller.getIntroProgressTime() - targetSec) >= 0.015) {
      scheduleSeek(targetSec, { resume: false });
    }
    showBloomHud(bloomSpring.val * 100, 'HAND BLOOM');
  } else {
    // Free playback or touch/mouse scrub syncs bloom curve dynamically
    const introT = controller.getIntroProgressTime();
    const videoBloom = Math.max(0, Math.min(1, (introT - BLOOM_START_SEC) / (BLOOM_END_SEC - BLOOM_START_SEC)));
    targetBloomNorm = videoBloom;
    stepSpring(bloomSpring, targetBloomNorm, dt, 110, 19);
    fxState.spiralBurst *= Math.exp(-dt * 3.0);
  }

  stepSpring(handXSpring, targetHandX, dt, 85, 16);
  stepSpring(handYSpring, targetHandY, dt, 85, 16);
  stepSpring(handRollSpring, targetHandRoll, dt, 85, 16);

  // Update WebGL scene only when a new video frame, scrub, resize, or cross-fade requires it
  const activeEl = controller._activeVideo();
  if (webglActive && composer && (video.readyState >= 2 || tailVideo.readyState >= 2 || (activeEl && activeEl.readyState >= 2))) {
    if (!document.body.classList.contains('webgl-ready')) {
      frameCount++;
      if (frameCount >= 2) document.body.classList.add('webgl-ready');
      needsRender = true;
    }

    if (needsRender) {
      const activeBloom = Math.max(0, Math.min(1, bloomSpring.val));
      spinPhase += dt * (0.45 + activeBloom * 0.65 + fxState.spiralBurst * 2.1);

      // Backdrop shader uniforms
      bgUniforms.uTime.value = tSec;
      bgUniforms.uBloomNorm.value = activeBloom;
      bgUniforms.uGestureEnergy.value = fxState.spiralBurst;
      bgUniforms.uHandOffset.value.set(handXSpring.val, handYSpring.val);

      composer.render();
      needsRender = false;
    }
  }
}

requestAnimationFrame(masterTick);

// Keyboard Shortcuts
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' || e.code === 'KeyR') {
    e.preventDefault();
    restartAnimation();
  } else if (e.key === '1') {
    controller.setSpeed(1.0);
    speedIdx = 1;
    speedBtn.textContent = '1.0x';
  } else if (e.key === '2') {
    controller.setSpeed(2.0);
    speedIdx = 3;
    speedBtn.textContent = '2.0x';
  } else if (e.key === 'ArrowRight') {
    controller.scrubBy(0.5);
  } else if (e.key === 'ArrowLeft') {
    controller.scrubBy(-0.5);
  }
  triggerControlsActive();
});
