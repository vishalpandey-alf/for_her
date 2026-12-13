import assert from 'node:assert/strict';
import {
  MoonController, MOON_SPIN_PERIOD_S, IDLE_RESUME_S, RESUME_EASE_S, ZOOM_MAX, PITCH_LIMIT, palmRollFromLandmarks,
} from '../src/modes/moon/MoonController.js';

const TAU = Math.PI * 2;
let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok  ' + name); };
const run = (c, seconds, hz = 60, each) => { const dt = 1 / hz; for (let t = 0; t < seconds; t += dt) { c.update(dt); each?.(c); } };

test('auto-rotation: one revolution per MOON_SPIN_PERIOD_S at 1x, eastward (+yaw)', () => {
  const c = new MoonController();
  run(c, MOON_SPIN_PERIOD_S);
  assert.ok(Math.abs(c.yaw - TAU) < 0.02, `yaw after one period = ${c.yaw}`);
});

test('speed button scales rotation 0.5x-2x and clamps', () => {
  const a = new MoonController(), b = new MoonController();
  a.setSpeed(2); b.setSpeed(0.5); run(a, 10); run(b, 10);
  assert.ok(Math.abs(a.yaw / b.yaw - 4) < 0.01);
  a.setSpeed(9); assert.equal(a.speed, 2); a.setSpeed(0.01); assert.equal(a.speed, 0.5);
});

test('interaction pauses auto-rotation, then eases back after 2 s idle', () => {
  const c = new MoonController();
  c.dragStart(); c.dragMove(10, 0, 1 / 60, 300); c.dragEnd();
  c.yawVel = 0;
  const y0 = c.yaw;
  run(c, IDLE_RESUME_S * 0.95);
  assert.ok(Math.abs(c.yaw - y0) < 1e-9, 'must not rotate during the idle window');
  run(c, RESUME_EASE_S + 1);
  assert.ok(c.yaw > y0 + 0.01, 'must resume afterwards');
  // ease-in: speed in the first 0.2 s after the window is below full speed
  const d = new MoonController(); d.dragStart(); d.dragEnd(); d.yawVel = 0;
  run(d, IDLE_RESUME_S + 0.2); const y1 = d.yaw; run(d, 0.1);
  assert.ok((d.yaw - y1) / 0.1 < TAU / MOON_SPIN_PERIOD_S * 0.5, 'resume must be eased, not a step');
});

test('drag gives free 360-degree yaw with inertia that decays to rest', () => {
  const c = new MoonController();
  c.dragStart();
  for (let i = 0; i < 20; i++) c.dragMove(40, 0, 1 / 60, 200); // a fast swipe: 0.2 rad per event
  c.dragEnd();
  assert.ok(c.yaw > TAU * 0.5, 'a long drag must pass 180 degrees: ' + c.yaw);
  const yEnd = c.yaw;
  run(c, 0.3); assert.ok(c.yaw > yEnd, 'inertia carries on after release');
  const v = c.yawVel; run(c, 3.0); assert.ok(Math.abs(c.yawVel) < Math.abs(v) * 0.01 + 1e-3, 'inertia decays');
});

test('pitch is clamped to +-85 degrees', () => {
  const c = new MoonController();
  c.dragStart(); for (let i = 0; i < 100; i++) c.dragMove(0, 50, 1 / 60, 100); c.dragEnd();
  assert.ok(Math.abs(c.pitch - PITCH_LIMIT) < 1e-9);
  c.dragStart(); for (let i = 0; i < 300; i++) c.dragMove(0, -50, 1 / 60, 100); c.dragEnd();
  assert.ok(Math.abs(c.pitch + PITCH_LIMIT) < 1e-9);
});

test('zoom: wheel and pinch stay inside 1.0-2.4 and ease (no step)', () => {
  const c = new MoonController();
  c.wheel(-5000); assert.equal(c.zoomTarget, ZOOM_MAX);
  c.update(1 / 60); assert.ok(c.zoom > 1 && c.zoom < ZOOM_MAX, 'eases toward the target');
  c.pinch(0.01); assert.equal(c.zoomTarget, 1);
  c.pinch(100); assert.equal(c.zoomTarget, ZOOM_MAX);
});

test('progress is angle/360 and always in [0,1); seek takes the short way round', () => {
  const c = new MoonController();
  c.rotateBy(-10); assert.ok(c.getProgress() > 0.97 && c.getProgress() < 1);
  assert.equal(c.getAngleDeg(), 350);
  const yBefore = c.yaw; c.setProgress(0.0);              // from 350 deg to 0 deg
  assert.ok(Math.abs(c.yaw - yBefore) < Math.PI / 18 + 1e-9, 'seek 350 -> 0 must move +10 deg, not -350');
  c.setProgress(0.5); assert.equal(c.getAngleDeg(), 180);
  c.restart(); assert.equal(c.yaw, 0); assert.equal(c.zoom, 1);
});

test('keyboard: arrows rotate exactly 5 degrees', () => {
  const c = new MoonController(); c.rotateBy(5); assert.ok(Math.abs(c.yaw - 5 * Math.PI / 180) < 1e-12);
});

test('Hand Cam: relative mapping, no jump on first sample, smooth at 15 and 30 Hz tracker rates', () => {
  for (const trackerHz of [15, 30]) {
    const c = new MoonController();
    c.handBegin();
    c.handUpdate(0.5);
    c.update(1 / 60);
    assert.ok(Math.abs(c.yaw) < 1e-6, 'first sample must not move the Moon');
    let maxStep = 0, last = c.yaw, steps = 0;
    const frames = 60 * 3;
    for (let f = 0; f < frames; f++) {
      const t = f / 60;
      if (f % Math.round(60 / trackerHz) === 0) c.handUpdate(0.5 + 0.15 * Math.sin(t * 2));   // tracker sample
      c.update(1 / 60);
      maxStep = Math.max(maxStep, Math.abs(c.yaw - last)); last = c.yaw; steps++;
    }
    // A hand sweeping 0.15 of the frame width => 0.94 rad amplitude; per display frame step must stay small,
    // and display-rate steps must not collapse to zero between tracker samples (stepping).
    assert.ok(maxStep < 0.06, `max per-frame step ${maxStep.toFixed(4)} rad at ${trackerHz} Hz`);
    const c2 = new MoonController(); c2.handBegin(); c2.handUpdate(0.5); c2.update(1 / 60);
    c2.handUpdate(0.6); // one tracker sample, then hold: motion must spread across display frames
    let moving = 0; let prev = c2.yaw;
    for (let f = 0; f < 6; f++) { c2.update(1 / 60); if (Math.abs(c2.yaw - prev) > 1e-5) moving++; prev = c2.yaw; }
    assert.ok(moving >= 5, `spring must move on every display frame between samples (moved ${moving}/6)`);
  }
});

test('Hand Cam: auto-rotation is paused while a hand is tracked and resumes ~2 s after it leaves', () => {
  const c = new MoonController(); c.handBegin(); c.handUpdate(0.5); run(c, 3);
  const y = c.yaw; assert.ok(Math.abs(y) < 1e-3);
  c.handEnd(); run(c, 1.5); assert.ok(Math.abs(c.yaw - y) < 0.05);
  run(c, 4); assert.ok(c.yaw > y + 0.02);
});

test('Hand Cam: roll sweep 10->370->10 deg turns Moon 1:1 without +-180 jump', () => {
  const c = new MoonController();
  const wrap = (deg) => { const r = deg * Math.PI / 180; return Math.atan2(Math.sin(r), Math.cos(r)); };
  c.handBegin();
  c.handUpdate(0.5, null, wrap(10));
  c.update(1 / 60);
  assert.ok(Math.abs(c.yaw) < 1e-6, 'first sample must not move the Moon');
  for (let d = 14; d <= 370; d += 4) {
    c.handUpdate(0.5, null, wrap(d));
    c.update(1 / 60);
  }
  run(c, 1.5);
  assert.ok(Math.abs(c.yaw - TAU) < 0.02, `yaw after 360 sweep = ${c.yaw}`);
  for (let d = 366; d >= 10; d -= 4) {
    c.handUpdate(0.5, null, wrap(d));
    c.update(1 / 60);
  }
  run(c, 1.5);
  assert.ok(Math.abs(c.yaw) < 0.02, `yaw after reverse sweep = ${c.yaw}`);
});

test('palmRollFromLandmarks: up=0, right(aspect 1)=PI/2, mirrored flips sign', () => {
  const mk = (dx, dy) => { const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 })); lm[9] = { x: 0.5 + dx, y: 0.5 + dy }; return lm; };
  assert.ok(Math.abs(palmRollFromLandmarks(mk(0, -0.2), 1, false)) < 1e-12);
  assert.ok(Math.abs(palmRollFromLandmarks(mk(0.2, 0), 1, false) - Math.PI / 2) < 1e-12);
  assert.ok(Math.abs(palmRollFromLandmarks(mk(0.2, 0), 1, true) + Math.PI / 2) < 1e-12);
});

test('Hand Cam: clutch-and-drag (fist swipe + release + re-grab) turns >360 deg', () => {
  const c = new MoonController();
  c.handBegin(); c.handUpdate(0.2, null, null, 0.5); run(c, 0.05);
  c.handUpdate(0.85, null, null, 0.5); run(c, 0.6); // 65% swipe -> >360 deg
  const y1 = c.yaw;
  assert.ok(y1 > TAU * 0.9, `first swipe yaw = ${y1}`);
  c.handEnd(); run(c, 0.2); // release & coast
  c.handBegin(); c.handUpdate(0.3, null, null, 0.5); run(c, 0.05); // re-center without jump
  c.handUpdate(0.6, null, null, 0.5); run(c, 0.6);
  assert.ok(c.yaw > y1 + 1.0, `second swipe continues spinning: ${c.yaw}`);
});

test('Hand Cam: 360 vertical trackball + edge auto-spin + inertia on release', () => {
  const c = new MoonController();
  c.handBegin();
  c.handUpdate(0.9, null, null, 0.1, 1.0, -1.0); // hold fist at top-right edge
  run(c, 2.0);
  assert.ok(c.yaw > TAU, `edge auto-spin yaw > 360 deg: ${c.yaw}`);
  assert.ok(c.pitch < -Math.PI, `360 vertical trackball pitch < -180 deg (no +-85 clamp): ${c.pitch}`);
  const qNorm = Math.hypot(...c.quat);
  assert.ok(Math.abs(qNorm - 1) < 1e-6, `quaternion stays unit-length: ${qNorm}`);
  const yBefore = c.yaw;
  c.handEnd();
  run(c, 0.3);
  assert.ok(c.yaw > yBefore, 'edge spin velocity carries into inertia on release');
});

test('a stalled frame (100+ ms) cannot fling the Moon', () => {
  const c = new MoonController(); c.update(5); assert.ok(c.yaw < 0.02, 'dt clamp 0.1 s at 2pi/60 rad/s is about 0.0105 rad: ' + c.yaw);
});

console.log(`\n${n} controller tests passed`);
