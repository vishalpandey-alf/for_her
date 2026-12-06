import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';

let landmarker = null;

async function initLandmarker() {
  const vision = await FilesetResolver.forVisionTasks('/static/vendor/mediapipe/tasks-vision/wasm');
  const base = {
    modelAssetPath: '/static/vendor/mediapipe/tasks-vision/hand_landmarker.task',
  };
  const opts = {
    runningMode: 'VIDEO',
    numHands: 1,
    minHandDetectionConfidence: 0.58,
    minHandPresenceConfidence: 0.58,
    minTrackingConfidence: 0.58,
  };
  try {
    landmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: { ...base, delegate: 'GPU' },
      ...opts,
    });
  } catch (_) {
    landmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: { ...base, delegate: 'CPU' },
      ...opts,
    });
  }
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (!msg) return;
  if (msg.type === 'init') {
    try {
      await initLandmarker();
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
    }
    return;
  }
  if (msg.type === 'frame') {
    const bmp = msg.bitmap;
    if (!landmarker || !bmp) {
      if (bmp && bmp.close) bmp.close();
      return;
    }
    const t0 = performance.now();
    try {
      const res = landmarker.detectForVideo(bmp, msg.ts);
      const landmarks = (res.landmarks && res.landmarks[0]) || null;
      const hd = res.handedness && res.handedness[0] && res.handedness[0][0];
      const confidence = hd && typeof hd.score === 'number' ? hd.score : (landmarks ? 1 : 0);
      self.postMessage({
        type: 'result',
        landmarks,
        confidence,
        infMs: performance.now() - t0,
        ts: msg.ts,
      });
    } catch (err) {
      self.postMessage({ type: 'result', landmarks: null, confidence: 0, infMs: performance.now() - t0, ts: msg.ts });
    } finally {
      if (bmp.close) bmp.close();
    }
  }
};
