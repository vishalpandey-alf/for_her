// Rotation/zoom state machine for Moon mode. Pure logic: no DOM, no GL, so it is unit-testable in Node.
//
// Yaw is unbounded (float64 never loses useful precision); only getProgress() wraps it.
// Conventions match MoonRenderer: + yaw moves the surface to the right (eastward spin);
// + pitch moves the disc centre downward (tips the north pole toward the viewer).

export const MOON_SPIN_PERIOD_S = 60;          // one revolution per minute at 1x
export const IDLE_RESUME_S = 2.0;              // auto-rotation resumes this long after the last interaction
export const RESUME_EASE_S = 1.0;              // ...and eases in over this long
export const SPEED_MIN = 0.5, SPEED_MAX = 2.0; // speed button range
export const ZOOM_MIN = 1.0, ZOOM_MAX = 1.6;
export const PITCH_LIMIT = Math.PI / 3;        // +-60 deg
const INERTIA_DECAY = 3.2;                     // 1/s; velocity halves in ~0.22 s
const VEL_SMOOTH = 0.35;                       // blend of new drag velocity into the running estimate
const ZOOM_RATE = 12;                          // 1/s, critically-damped-ish ease toward the zoom target
const WHEEL_ZOOM_K = 0.0015;                   // zoom exponent per wheel delta unit

// Hand Cam, same tuning-constant style as main.js (SPRING_K / SPRING_C / HAND_MAX_SPEED).
export const HAND_SPRING_K = 240;
export const HAND_SPRING_C = 28;
export const HAND_MAX_YAW_SPEED = Math.PI * 3;  // rad/s
export const HAND_YAW_PER_UNIT = Math.PI * 2;   // a full sweep across the camera frame = one revolution
export const HAND_X_SIGN = 1;                   // flip to -1 if your camera preview is mirrored the other way

const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth01 = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

export class MoonController {
  constructor() {
    this.yaw = 0; this.pitch = 0;
    this.zoom = 1; this.zoomTarget = 1;
    this.speed = 1;
    this.yawVel = 0; this.pitchVel = 0;   // rad/s, inertia after a drag
    this.dragging = false;
    this.idle = IDLE_RESUME_S + RESUME_EASE_S; // start fully resumed
    this.hand = { active: false, anchorX: 0, anchorYaw: 0, target: 0, vel: 0, has: false };
    this.libration = 0;                  // reserved: 0 = off (optional feature, behind a constant)
  }

  // ----------------------------------------------------------- queries --
  getProgress() { return (((this.yaw % TAU) + TAU) % TAU) / TAU; }
  getAngleDeg() { return Math.round(this.getProgress() * 360) % 360; }
  isInteracting() { return this.dragging || this.hand.active; }

  // ------------------------------------------------------------ setters --
  setSpeed(m) { this.speed = clamp(m, SPEED_MIN, SPEED_MAX); }
  /** Progress bar click / seek. p in [0,1]. Stops inertia and pauses auto-rotation briefly. */
  setProgress(p) {
    const cur = this.yaw;
    const base = Math.floor(cur / TAU) * TAU;
    // choose the representation of the target angle closest to the current yaw (no 360-degree spin on seek)
    let t = base + clamp(p, 0, 1) * TAU;
    if (t - cur > Math.PI) t -= TAU; else if (cur - t > Math.PI) t += TAU;
    this.yaw = t; this.yawVel = 0; this._touch();
  }
  rotateBy(deg) { this.yaw += deg * Math.PI / 180; this.yawVel = 0; this._touch(); }
  setZoom(z) { this.zoomTarget = clamp(z, ZOOM_MIN, ZOOM_MAX); this._touch(); }
  restart() {
    this.yaw = 0; this.pitch = 0; this.zoom = 1; this.zoomTarget = 1;
    this.yawVel = 0; this.pitchVel = 0; this.dragging = false;
    this.hand = { active: false, anchorX: 0, anchorYaw: 0, target: 0, vel: 0, has: false };
    this.idle = IDLE_RESUME_S + RESUME_EASE_S;
  }

  // ------------------------------------------------------- pointer drag --
  /** radiusPx: current disc radius in CSS px, so one disc radius of drag is one radian of rotation. */
  dragStart() { this.dragging = true; this.yawVel = 0; this.pitchVel = 0; this._touch(); }
  dragMove(dxPx, dyPx, dt, radiusPx) {
    const r = Math.max(radiusPx, 1);
    const dy = dxPx / r, dp = dyPx / r;
    this.yaw += dy;
    this.pitch = clamp(this.pitch + dp, -PITCH_LIMIT, PITCH_LIMIT);
    if (dt > 0) {
      this.yawVel += (dy / dt - this.yawVel) * VEL_SMOOTH;
      this.pitchVel += (dp / dt - this.pitchVel) * VEL_SMOOTH;
    }
    this._touch();
  }
  dragEnd() { this.dragging = false; this._touch(); }

  // ---------------------------------------------------------- zoom input --
  wheel(deltaY) { this.zoomTarget = clamp(this.zoomTarget * Math.exp(-deltaY * WHEEL_ZOOM_K), ZOOM_MIN, ZOOM_MAX); this._touch(); }
  pinch(scaleRatio) { this.zoomTarget = clamp(this.zoomTarget * scaleRatio, ZOOM_MIN, ZOOM_MAX); this._touch(); }

  // ------------------------------------------------------------ Hand Cam --
  /** Call when a hand is first tracked. */
  handBegin() { this.hand.active = true; this.hand.has = false; this.yawVel = 0; this.pitchVel = 0; this._touch(); }
  /**
   * x: palm centre X in [0,1], ALREADY smoothed by main.js's OneEuro filter (do not re-filter here).
   * zoom01: optional pinch distance in [0,1] mapped to the zoom range.
   * Rotation is relative to where the hand first appeared, so the Moon never jumps.
   */
  handUpdate(x, zoom01) {
    const h = this.hand;
    if (!h.active) this.handBegin();
    if (!h.has) { h.has = true; h.anchorX = x; h.anchorYaw = this.yaw; h.target = this.yaw; h.vel = 0; }
    h.target = h.anchorYaw + HAND_X_SIGN * (x - h.anchorX) * HAND_YAW_PER_UNIT;
    if (zoom01 != null) this.zoomTarget = ZOOM_MIN + clamp(zoom01, 0, 1) * (ZOOM_MAX - ZOOM_MIN);
    this._touch();
  }
  handEnd() { this.hand.active = false; this.hand.has = false; this.yawVel = this.hand.vel; this._touch(); }

  // -------------------------------------------------------------- update --
  update(dtRaw) {
    const dt = clamp(dtRaw, 0, 0.1); // a stalled tab must not fling the Moon
    const h = this.hand;
    if (h.active && h.has) {
      // Damped spring toward the hand target. Tracker rates (15-30 Hz) are interpolated by this
      // spring at display rate, which is what removes stepping.
      const a = HAND_SPRING_K * (h.target - this.yaw) - HAND_SPRING_C * h.vel;
      h.vel = clamp(h.vel + a * dt, -HAND_MAX_YAW_SPEED, HAND_MAX_YAW_SPEED);
      this.yaw += h.vel * dt;
      this.idle = 0;
    } else if (!this.dragging) {
      // inertia from the last drag
      this.yaw += this.yawVel * dt;
      this.pitch = clamp(this.pitch + this.pitchVel * dt, -PITCH_LIMIT, PITCH_LIMIT);
      const k = Math.exp(-INERTIA_DECAY * dt);
      this.yawVel *= k; this.pitchVel *= k;
      if (Math.abs(this.yawVel) < 1e-4) this.yawVel = 0;
      if (Math.abs(this.pitchVel) < 1e-4) this.pitchVel = 0;
      // auto-rotation: paused while interacting, eased back in after IDLE_RESUME_S of quiet
      this.idle += dt;
      const gain = smooth01((this.idle - IDLE_RESUME_S) / RESUME_EASE_S);
      this.yaw += gain * this.speed * (TAU / MOON_SPIN_PERIOD_S) * dt;
    }
    this.zoom += (this.zoomTarget - this.zoom) * (1 - Math.exp(-ZOOM_RATE * dt));
  }

  _touch() { this.idle = 0; }
}
