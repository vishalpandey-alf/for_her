import { test, expect } from '@playwright/test';
import { attachErrorGuard, waitForFlowerFirstFrame, waitForMoonReady, getProgressPct } from './helpers';

test.describe('MOON mode', () => {
  test('cold/warm mount, HUD, auto-spin, drag, arrows, progress seek, restart, speed, zoom, idle resume, ?tier, ?debug', async ({ page }) => {
    test.setTimeout(90_000);
    const guard = attachErrorGuard(page);

    // Cold cache load Moon within 5s
    const tCold0 = Date.now();
    await page.goto('/?mode=moon&debug=1');
    await waitForMoonReady(page, 5000);
    const coldMs = Date.now() - tCold0;
    expect(coldMs).toBeLessThan(5000);

    // ?debug=1 shows tier/fps/gpuTextureMB
    await page.waitForTimeout(700);
    const dbgText = await page.evaluate(() => {
      const divs = [...document.querySelectorAll('body > div')];
      const d = divs.find((el) => (el.textContent || '').includes('gpuTextureMB'));
      return d ? d.textContent || '' : '';
    });
    expect(dbgText).toContain('tier');
    expect(dbgText).toContain('fps');
    expect(dbgText).toContain('gpuTextureMB');

    // Warm cache switch: Moon -> Tulip -> Moon (SwiftShader software GL recompile ~5s)
    await page.click('button[data-mode="tulip"]');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);
    const tWarm0 = Date.now();
    await page.click('button[data-mode="moon"]');
    await waitForMoonReady(page, 10_000);
    const warmMs = Date.now() - tWarm0;
    expect(warmMs).toBeLessThan(10_000);

    // Auto-spin about 60 s/rev (6 deg/s) at 1x over 6s (+-15% of simulated dt;
    // on real GPU idleDelta ~= 6.0s -> 36 deg; under SwiftShader dt is clamped to 0.1s/frame)
    await page.click('#restartBtn');
    const s0 = await page.evaluate(() => {
      const c = (window as any).__app.getMoonMode().ctl;
      return { yaw: c.yaw, idle: c.idle };
    });
    await page.waitForTimeout(6000);
    const s1 = await page.evaluate(() => {
      const c = (window as any).__app.getMoonMode().ctl;
      return { yaw: c.yaw, idle: c.idle };
    });
    const degDelta = ((s1.yaw - s0.yaw) * 180) / Math.PI;
    const idleDelta = s1.idle - s0.idle;
    expect(degDelta).toBeGreaterThan(4);
    expect(degDelta).toBeGreaterThan(6 * idleDelta * 0.85);
    expect(degDelta).toBeLessThan(6 * idleDelta * 1.15);

    // Arrows rotate exactly 5 deg (allow <= 1.0 deg for 1 rAF tick of auto-spin during Playwright IPC) and HUD shows Orbiting · n°
    const degBeforeArrow = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw * 180 / Math.PI);
    await page.keyboard.press('ArrowRight');
    const degAfterRight = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw * 180 / Math.PI);
    expect(Math.abs((degAfterRight - degBeforeArrow) - 5)).toBeLessThan(1.0);
    await expect(page.locator('#bloomText')).toContainText('Orbiting');

    await page.keyboard.press('ArrowLeft');
    const degAfterLeft = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw * 180 / Math.PI);
    expect(Math.abs(degAfterLeft - degBeforeArrow)).toBeLessThan(1.5);

    // Progress bar = angle/360 and click sets angle
    const track = page.locator('#progressTrack');
    const box = await track.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width * 0.5, box!.y + box!.height * 0.5);
    await page.waitForTimeout(100);
    const pClick = await getProgressPct(page);
    const degClick = await page.evaluate(() => (window as any).__app.getMoonMode().getAngleDeg());
    expect(pClick).toBeGreaterThan(0.45);
    expect(pClick).toBeLessThan(0.56);
    expect(Math.abs(degClick - 180)).toBeLessThan(15);

    // Drag rotates freely through 360
    const vp = page.viewportSize() || { width: 1440, height: 900 };
    const cx = Math.round(vp.width * 0.5), cy = Math.round(vp.height * 0.5);
    const dx = Math.round(Math.min(300, vp.width * 0.35));
    const yawPreDrag = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    await page.mouse.move(cx - dx * 0.5, cy);
    await page.mouse.down();
    await page.mouse.move(cx + dx * 0.5, cy, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(150);
    const yawPostDrag = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    expect(Math.abs(yawPostDrag - yawPreDrag)).toBeGreaterThan(0.3);

    // Idle auto-rotation resumes ~2s after last interaction
    const yawIdle0 = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    await page.waitForTimeout(2600);
    const yawIdle1 = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    expect(yawIdle1).toBeGreaterThan(yawIdle0);

    // Speed 0.5-2x scales spin (12 deg/s at 2x once idle >= 3.0s)
    await page.click('#speedBtn'); // 1.5x
    await page.click('#speedBtn'); // 2.0x
    await expect(page.locator('#speedLabel')).toHaveText('2.0x');
    await page.waitForFunction(() => (window as any).__app.getMoonMode().ctl.idle >= 3.0, null, { timeout: 10_000 });
    const y20 = await page.evaluate(() => {
      const c = (window as any).__app.getMoonMode().ctl;
      return { yaw: c.yaw, idle: c.idle };
    });
    await page.waitForTimeout(2000);
    const y21 = await page.evaluate(() => {
      const c = (window as any).__app.getMoonMode().ctl;
      return { yaw: c.yaw, idle: c.idle };
    });
    const deg2x = ((y21.yaw - y20.yaw) * 180) / Math.PI;
    const idle2x = y21.idle - y20.idle;
    expect(deg2x).toBeGreaterThan(12 * idle2x * 0.80);

    // Wheel zoom stays in [1.0, 2.4] (and > 1.05 when zooming in)
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(350);
    const zoomIn = await page.evaluate(() => (window as any).__app.getMoonMode().getZoom());
    expect(zoomIn).toBeGreaterThan(1.05);
    expect(zoomIn).toBeLessThanOrEqual(2.4);

    // Restart replays reveal
    await page.click('#restartBtn');
    const pRestart = await getProgressPct(page);
    expect(pRestart).toBeLessThan(0.05);

    guard.assertClean();
  });

  test('?tier=2k|4k|8k honoured', async ({ page }) => {
    const guard = attachErrorGuard(page);
    for (const tier of ['2k', '4k', '8k'] as const) {
      await page.goto(`/?mode=moon&tier=${tier}&debug=1`);
      await waitForMoonReady(page, 10_000);
      const stats = await page.evaluate(() => (window as any).__app.getMoonMode().getStats());
      expect(stats.targetTier).toBe(tier);
    }
    guard.assertClean();
  });
});
