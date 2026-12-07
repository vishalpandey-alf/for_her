import { test, expect } from '@playwright/test';
import { attachErrorGuard, waitForFlowerFirstFrame, waitForMoonReady, sampleCanvasMeanRgb } from './helpers';

test.describe('HAND CAM', () => {
  test('starts with fake camera, draws PiP, updates status, stops and releases tracks', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ['camera'],
    });
    const page = await context.newPage();
    // Note: Chromium fake stream is launched per-browser; we use a fresh browser with fake-device flags when needed
    // Here we mock getUserMedia with a synthetic animated canvas stream if fake-device isn't on the default browser
    await page.addInitScript(() => {
      const orig = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
      (window as any).__tracks = [];
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = async (constraints: any) => {
          if (orig && (window as any).__useRealFakeDevice) return orig(constraints);
          const cv = document.createElement('canvas');
          cv.width = 320; cv.height = 240;
          const ctx = cv.getContext('2d')!;
          let frame = 0;
          const id = setInterval(() => {
            frame++;
            ctx.fillStyle = '#223';
            ctx.fillRect(0, 0, 320, 240);
            ctx.fillStyle = '#f8a5c2';
            ctx.beginPath();
            ctx.arc(160 + Math.sin(frame * 0.2) * 40, 120, 30, 0, Math.PI * 2);
            ctx.fill();
          }, 33);
          const stream = cv.captureStream(30);
          stream.getTracks().forEach((t) => {
            const origStop = t.stop.bind(t);
            t.stop = () => { clearInterval(id); origStop(); };
            (window as any).__tracks.push(t);
          });
          return stream;
        };
      }
    });

    const guard = attachErrorGuard(page);
    await page.goto('/?mode=tulip');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);

    await page.click('#handCamBtn');
    await page.waitForFunction(() => (window as any).__app.hand.active === true, null, { timeout: 25_000 });
    await page.waitForTimeout(1000);

    // PiP canvas draws
    const pipRgb = await sampleCanvasMeanRgb(page, '#handCanvas');
    expect(pipRgb[0] + pipRgb[1] + pipRgb[2]).toBeGreaterThan(5);

    // Status text updates
    const statusText = await page.locator('#handCamLabel').textContent();
    expect(statusText && statusText.trim().length).toBeGreaterThan(0);

    // Stop button releases camera tracks
    await page.click('#handCamBtn');
    await page.waitForFunction(() => (window as any).__app.hand.active === false, null, { timeout: 5000 });
    const trackStates = await page.evaluate(() => (window as any).__tracks.map((t: MediaStreamTrack) => t.readyState));
    expect(trackStates.length).toBeGreaterThan(0);
    for (const s of trackStates) expect(s).toBe('ended');

    await context.close();
    guard.assertClean();
  });

  test('denied camera permission shows clear toast and touch/mouse still work', async ({ page }) => {
    await page.addInitScript(() => {
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = async () => {
          const err: any = new Error('Permission denied');
          err.name = 'NotAllowedError';
          throw err;
        };
      }
    });

    const guard = attachErrorGuard(page);
    await page.goto('/?mode=tulip');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);

    await page.click('#handCamBtn');
    await page.waitForTimeout(400);
    const toastVisible = await page.locator('#errorToast').evaluate((el) => el.classList.contains('visible') || el.textContent!.trim().length > 0);
    expect(toastVisible).toBe(true);
    expect(await page.evaluate(() => (window as any).__app.hand.active)).toBe(false);

    // Mouse/wheel still work
    const t0 = await page.evaluate(() => (window as any).__app.S.t);
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(100);
    const t1 = await page.evaluate(() => (window as any).__app.S.t);
    expect(t1).not.toBe(t0);

    guard.assertClean();
  });

  test('worker failure falls back to legacy hands.js', async ({ page }) => {
    // Block hand.worker*.js to force legacy MediaPipe Hands fallback
    await page.route(/hand\.worker.*\.js/, (route) => route.abort());
    await page.addInitScript(() => {
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = async () => {
          const cv = document.createElement('canvas');
          cv.width = 160; cv.height = 120;
          cv.getContext('2d')!.fillRect(0, 0, 160, 120);
          return cv.captureStream(15);
        };
      }
    });

    const requestedLegacyHands: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/static/vendor/mediapipe/hands/hands.js')) {
        requestedLegacyHands.push(req.url());
      }
    });

    await page.goto('/?mode=tulip');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);

    await page.click('#handCamBtn');
    await page.waitForFunction(() => (window as any).__app.hand.active === true, null, { timeout: 25_000 });
    expect(requestedLegacyHands.length).toBeGreaterThan(0);

    await page.click('#handCamBtn');
  });

  test('Moon handEnd resumes auto-spin after ~2 s', async ({ page }) => {
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=moon');
    await waitForMoonReady(page, 10_000);

    await page.evaluate(() => {
      const m = (window as any).__app.getMoonMode();
      m.handBegin();
      m.handUpdate(0.5, null, 0.5, 0.5);
      m.handEnd();
    });
    const yaw0 = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    await page.waitForFunction(() => (window as any).__app.getMoonMode().ctl.idle > 2.4, null, { timeout: 15_000 });
    const yaw1 = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    expect(yaw1).toBeGreaterThan(yaw0);

    guard.assertClean();
  });

  test('Moon 360 deg palm roll gives 360 +-5 deg rotation and reverses', async ({ page }) => {
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=moon');
    await waitForMoonReady(page, 10_000);

    const { yawFwd, yawRev } = await page.evaluate(() => {
      const m = (window as any).__app.getMoonMode();
      const y0 = m.ctl.yaw;
      m.handBegin();
      const steps = 60;
      for (let i = 0; i <= steps; i++) {
        m.handUpdate(0.5, null, (i / steps) * Math.PI * 2, 0.5);
        for (let k = 0; k < 4; k++) m.ctl.update(0.016);
      }
      for (let k = 0; k < 60; k++) m.ctl.update(0.016);
      const yFwd = ((m.ctl.yaw - y0) * 180) / Math.PI;
      for (let i = steps; i >= 0; i--) {
        m.handUpdate(0.5, null, (i / steps) * Math.PI * 2, 0.5);
        for (let k = 0; k < 4; k++) m.ctl.update(0.016);
      }
      for (let k = 0; k < 60; k++) m.ctl.update(0.016);
      const yRev = ((m.ctl.yaw - y0) * 180) / Math.PI;
      m.handEnd();
      return { yawFwd: yFwd, yawRev: yRev };
    });

    expect(Math.abs(yawFwd - 360)).toBeLessThanOrEqual(5);
    expect(Math.abs(yawRev)).toBeLessThanOrEqual(5);
    guard.assertClean();
  });
});
