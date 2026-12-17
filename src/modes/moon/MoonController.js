// Rotation/zoom state machine for Moon mode. Pure logic: no DOM, no GL, so it is unit-testable in Node.
//
// Yaw is unbounded (float64 never loses useful precision); only getProgress() wraps it.
// Conventions match MoonRenderer: + yaw moves the surface to the right (eastward spin);
// + pitch moves the disc centre downward (tips the north pole toward the viewer).

export const MOON_SPIN_PERIOD_S = 60;          // one revolution per minute at 1x
export const IDLE_RESUME_S = 2.0;              // auto-rotation resumes this long after the last interaction
export const RESUME_EASE_S = 1.0;              // ...and eases in over this long
export const SPEED_MIN = 0.5, SPEED_MAX = 2.0; // speed button range
export const ZOOM_MIN = 1.0, ZOOM_MAX = 2.4;
export const PITCH_LIMIT = 85 * Math.PI / 180; // +-85 deg to prevent gimbal lock
const INERTIA_DECAY = 3.2;                     // 1/s; velocity halves in ~0.22 s
const VEL_SMOOTH = 0.35;                       // blend of new drag velocity into the running estimate
const ZOOM_RATE = 12;                          // 1/s, critically-damped-ish ease toward the zoom target
const WHEEL_ZOOM_K = 0.0015;                   // zoom exponent per wheel delta unit

// Hand Cam, same tuning-constant style as main.js (SPRING_K / SPRING_C / HAND_MAX_SPEED).
export const HAND_SPRING_K = 240;
export const HAND_SPRING_C = 28;
export const HAND_MAX_YAW_SPEED = Math.PI * 6;   // was 3*PI: a fast flick must still be followed
export const HAND_YAW_PER_UNIT = Math.PI * 3.2;  // ~62% frame sweep = full 360-degree revolution
export const HAND_PITCH_PER_UNIT = Math.PI * 2.4; // vertical sweep
export const EDGE_SPIN_SPEED = Math.PI * 1.1;     // rad/s continuous 360 spin when fist held in edge zone
export const HAND_X_SIGN = 1;                    // flip to -1 if your camera preview is mirrored the other way
export const HAND_ROLL_GAIN = 1;                 // 1 = Moon turns exactly as far as the palm
export const HAND_ROLL_SIGN = 1;                 // set -1 if the Moon turns against the palm

const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth01 = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

function quatFromEuler(yaw, pitch) {
  const cy = Math.cos(yaw * 0.5), sy = Math.sin(yaw * 0.5);
  const cp = Math.cos(pitch * 0.5), sp = Math.sin(pitch * 0.5);
  // Rx(pitch) * Ry(yaw)
  return [sp * cy, cp * sy, -sp * sy, cp * cy];
}

function quatMulAxisDelta(q, dYaw, dPitch) {
  let [x, y, z, w] = q;
  if (dYaw) {
    const s = Math.sin(dYaw * 0.5), c = Math.cos(dYaw * 0.5);
    // q_y(dYaw) * q
    const nx = c * x + s * z, ny = c * y + s * w, nz = c * z - s * x, nw = c * w - s * y;
    x = nx; y = ny; z = nz; w = nw;
  }
  if (dPitch) {
    const s = Math.sin(dPitch * 0.5), c = Math.cos(dPitch * 0.5);
    // q_x(dPitch) * q
    const nx = c * x + s * w, ny = c * y - s * z, nz = c * z + s * y, nw = c * w - s * x;
    x = nx; y = ny; z = nz; w = nw;
  }
  const len = Math.hypot(x, y, z, w) || 1;
  return [x / len, y / len, z / len, w / len];
}

export class MoonController {
  constructor() {
    this.yaw = 0; this.pitch = 0;
    this.quat = [0, 0, 0, 1];
    this.zoom = 1; this.zoomTarget = 1;
    this.speed = 1;
    this.yawVel = 0; this.pitchVel = 0;   // rad/s, inertia after a drag
    this.dragging = false;
    this.idle = IDLE_RESUME_S + RESUME_EASE_S; // start fully resumed
    this.hand = { active: false, anchorX: 0, anchorY: 0.5, anchorYaw: 0, anchorPitch: 0, target: 0, targetPitch: 0, vel: 0, pitchVel: 0, has: false, lastRoll: 0, rollAccum: 0, lastY: 0, lastP: 0, edgeX: 0, edgeY: 0, curEdgeX: 0, curEdgeY: 0 };
    this.libration = 0;                  // reserved: 0 = off (optional feature, behind a constant)
  }

  // ----------------------------------------------------------- queries --
  getProgress() { return (((this.yaw % TAU) + TAU) % TAU) / TAU; }
  getAngleDeg() { return Math.round(this.getProgress() * 360) % 360; }
  getZoom() { return this.zoom; }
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
    this.yaw = t; this.yawVel = 0;
    this.quat = quatFromEuler(this.yaw, this.pitch);
    this._touch();
  }
  rotateBy(deg) {
    const d = deg * Math.PI / 180;
    this.yaw += d; this.yawVel = 0;
    this.quat = quatMulAxisDelta(this.quat, d, 0);
    this._touch();
  }
  setZoom(z) { this.zoomTarget = clamp(z, ZOOM_MIN, ZOOM_MAX); this._touch(); }
  setZoom01(z01) { this.zoomTarget = ZOOM_MIN + clamp(z01, 0, 1) * (ZOOM_MAX - ZOOM_MIN); this._touch(); }
  restart() {
    this.yaw = 0; this.pitch = 0; this.quat = [0, 0, 0, 1];
    this.zoom = 1; this.zoomTarget = 1;
    this.yawVel = 0; this.pitchVel = 0; this.dragging = false;
    this.hand = { active: false, anchorX: 0, anchorY: 0.5, anchorYaw: 0, anchorPitch: 0, target: 0, targetPitch: 0, vel: 0, pitchVel: 0, has: false, lastRoll: 0, rollAccum: 0, lastY: 0, lastP: 0, edgeX: 0, edgeY: 0, curEdgeX: 0, curEdgeY: 0 };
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
    this.quat = quatMulAxisDelta(this.quat, dy, dp);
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
  handBegin() { this.hand.active = true; this.hand.has = false; this.hand.curEdgeX = 0; this.hand.curEdgeY = 0; this.yawVel = 0; this.pitchVel = 0; this._touch(); }
  /**
   * x: palm centre X in [0,1], ALREADY smoothed by main.js's OneEuro filter (do not re-filter here).
   * zoom01: optional pinch distance in [0,1] mapped to the zoom range.
   * Rotation is relative to where the hand first appeared, so the Moon never jumps.
   */
  handUpdate(x, zoom01, rollRad = null, y = null, edgeX = 0, edgeY = 0) {
    const h = this.hand; if (!h.active) this.handBegin();
    const useRoll = Number.isFinite(rollRad);
    if (!h.has) {
      h.has = true; h.anchorX = x; h.anchorY = Number.isFinite(y) ? y : 0.5;
      h.anchorYaw = this.yaw; h.anchorPitch = this.pitch;
      h.target = this.yaw; h.targetPitch = this.pitch;
      h.lastY = this.yaw; h.lastP = this.pitch;
      h.vel = 0; h.pitchVel = 0;
      h.lastRoll = useRoll ? rollRad : 0; h.rollAccum = 0;
    }
    h.edgeX = Number.isFinite(edgeX) ? clamp(edgeX, -1, 1) : 0;
    h.edgeY = Number.isFinite(edgeY) ? clamp(edgeY, -1, 1) : 0;
    if (useRoll) {
      let d = rollRad - h.lastRoll;
      d -= 2 * Math.PI * Math.round(d / (2 * Math.PI)); // shortest signed change
      h.rollAccum += d; h.lastRoll = rollRad;
      h.target = h.anchorYaw + HAND_ROLL_SIGN * HAND_ROLL_GAIN * h.rollAccum;
    } else if (Number.isFinite(x)) {
      h.target = h.anchorYaw + HAND_X_SIGN * (x - h.anchorX) * HAND_YAW_PER_UNIT;
    }
    if (Number.isFinite(y)) {
      h.targetPitch = h.anchorPitch + (y - h.anchorY) * HAND_PITCH_PER_UNIT;
    }
    if (zoom01 != null) this.zoomTarget = ZOOM_MIN + clamp(zoom01, 0, 1) * (ZOOM_MAX - ZOOM_MIN);
    this._touch();
  }
  handEnd() {
    this.hand.active = false; this.hand.has = false;
    this.yawVel = this.hand.vel + this.hand.curEdgeX * EDGE_SPIN_SPEED;
    this.pitchVel = this.hand.pitchVel + this.hand.curEdgeY * EDGE_SPIN_SPEED;
    this.hand.edgeX = 0; this.hand.edgeY = 0;
    this.hand.curEdgeX = 0; this.hand.curEdgeY = 0;
    this._touch();
  }

  // -------------------------------------------------------------- update --
  update(dtRaw) {
    const dt = clamp(dtRaw, 0, 0.1); // a stalled tab must not fling the Moon
    const h = this.hand;
    if (h.active && h.has) {
      // Sub-step spring integration (<= 1/60s) so low-FPS mobile frames never destabilize the spring.
      const steps = Math.max(1, Math.ceil(dt * 60));
      const sdt = dt / steps;
      const edgeBlend = 1 - Math.exp(-16 * sdt);
      for (let i = 0; i < steps; i++) {
        h.curEdgeX += (h.edgeX - h.curEdgeX) * edgeBlend;
        h.curEdgeY += (h.edgeY - h.curEdgeY) * edgeBlend;
        const a = HAND_SPRING_K * (h.target - this.yaw) - HAND_SPRING_C * h.vel;
        h.vel = clamp(h.vel + a * sdt, -HAND_MAX_YAW_SPEED, HAND_MAX_YAW_SPEED);
        const dyPos = h.vel * sdt;
        const dyEdge = h.curEdgeX * EDGE_SPIN_SPEED * sdt;
        h.anchorYaw += dyEdge; h.target += dyEdge;
        this.yaw += dyPos + dyEdge;

        const ap = HAND_SPRING_K * (h.targetPitch - this.pitch) - HAND_SPRING_C * h.pitchVel;
        h.pitchVel = clamp(h.pitchVel + ap * sdt, -HAND_MAX_YAW_SPEED, HAND_MAX_YAW_SPEED);
        const dpPos = h.pitchVel * sdt;
        const dpEdge = h.curEdgeY * EDGE_SPIN_SPEED * sdt;
        h.anchorPitch += dpEdge; h.targetPitch += dpEdge;
        this.pitch += dpPos + dpEdge;

        this.quat = quatMulAxisDelta(this.quat, dyPos + dyEdge, dpPos + dpEdge);
      }
      this.idle = 0;
    } else if (!this.dragging) {
      // inertia from the last drag or hand release (unrestricted 360 in all directions)
      const dy = this.yawVel * dt;
      const dp = this.pitchVel * dt;
      this.yaw += dy;
      this.pitch = clamp(this.pitch + dp, -PITCH_LIMIT, PITCH_LIMIT);
      const k = Math.exp(-INERTIA_DECAY * dt);
      this.yawVel *= k; this.pitchVel *= k;
      if (Math.abs(this.yawVel) < 1e-4) this.yawVel = 0;
      if (Math.abs(this.pitchVel) < 1e-4) this.pitchVel = 0;
      // auto-rotation: paused while interacting, eased back in after IDLE_RESUME_S of quiet
      this.idle += dt;
      const gain = smooth01((this.idle - IDLE_RESUME_S) / RESUME_EASE_S);
      const dyAuto = gain * this.speed * (TAU / MOON_SPIN_PERIOD_S) * dt;
      this.yaw += dyAuto;
      this.quat = quatMulAxisDelta(this.quat, dy + dyAuto, dp);
    }
    this.zoom += (this.zoomTarget - this.zoom) * (1 - Math.exp(-ZOOM_RATE * dt));
  }

  _touch() { this.idle = 0; }
}

export function palmRollFromLandmarks(lm, aspect = 16 / 9, mirrored = false) {
  const kx = (lm[5].x + lm[9].x + lm[13].x + lm[17].x) * 0.25;
  const ky = (lm[5].y + lm[9].y + lm[13].y + lm[17].y) * 0.25;
  const dx = (kx - lm[0].x) * aspect * (mirrored ? -1 : 1);
  const dy = ky - lm[0].y;
  if (dx * dx + dy * dy < 1e-5) return NaN;
  return Math.atan2(dx, -dy); // 0 = fingers/knuckles up, + = clockwise on screen
}
