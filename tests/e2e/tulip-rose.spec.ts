import { test, expect } from '@playwright/test';
import { attachErrorGuard, waitForFlowerFirstFrame, getProgressPct, sampleCanvasMeanRgb } from './helpers';

for (const mode of ['tulip', 'rose'] as const) {
  test.describe(`${mode.toUpperCase()} playback & controls`, () => {
    test('loads, advances, loops, seeks, cycles speed, restarts', async ({ page }) => {
      const guard = attachErrorGuard(page);
      const t0 = Date.now();
      await page.goto(`/?mode=${mode}&debug=1`);

      await waitForFlowerFirstFrame(page, mode, 5000);
      expect(Date.now() - t0).toBeLessThan(5000);

      // Non-black first frame
      const rgb = await sampleCanvasMeanRgb(page, '#tulipWebgl');
      expect(rgb[0] + rgb[1] + rgb[2]).toBeGreaterThan(5);

      // Progress advances
      const p1 = await getProgressPct(page);
      await page.waitForTimeout(700);
      const p2 = await getProgressPct(page);
      expect(p2).toBeGreaterThan(p1);

      // Speed button cycles: default 1.0x -> 1.5x -> 2.0x -> 0.5x -> 1.0x
      const speedLabel = page.locator('#speedLabel');
      await expect(speedLabel).toHaveText('1.0x');
      await page.click('#speedBtn');
      await expect(speedLabel).toHaveText('1.5x');
      await page.click('#speedBtn');
      await expect(speedLabel).toHaveText('2.0x');
      await page.click('#speedBtn');
      await expect(speedLabel).toHaveText('0.5x');
      await page.click('#speedBtn');
      await expect(speedLabel).toHaveText('1.0x');

      // Click on progress track seeks (~50%)
      const track = page.locator('#progressTrack');
      const box = await track.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.click(box!.x + box!.width * 0.5, box!.y + box!.height * 0.5);
      await page.waitForTimeout(150);
      const pMid = await getProgressPct(page);
      expect(pMid).toBeGreaterThan(0.35);
      expect(pMid).toBeLessThan(0.75);

      // ArrowRight / ArrowLeft seek +-0.5 s
      const tBeforeArrow = await page.evaluate(() => (window as any).__app.S.t);
      await page.keyboard.press('ArrowRight');
      const tAfterRight = await page.evaluate(() => (window as any).__app.S.t);
      expect(tAfterRight).toBeGreaterThan(tBeforeArrow + 0.35);

      await page.keyboard.press('ArrowLeft');
      const tAfterLeft = await page.evaluate(() => (window as any).__app.S.t);
      expect(tAfterLeft).toBeLessThan(tAfterRight);

      // Wheel scrub
      const tBeforeWheel = await page.evaluate(() => (window as any).__app.S.t);
      await page.mouse.move(box!.x + box!.width * 0.5, 200);
      await page.mouse.wheel(0, -150);
      await page.waitForTimeout(100);
      const tAfterWheel = await page.evaluate(() => (window as any).__app.S.t);
      expect(tAfterWheel).not.toBe(tBeforeWheel);

      // Drag scrub
      const tBeforeDrag = await page.evaluate(() => (window as any).__app.S.t);
      await page.mouse.move(200, 200);
      await page.mouse.down();
      await page.mouse.move(320, 200, { steps: 5 });
      await page.mouse.up();
      await page.waitForTimeout(100);
      const tAfterDrag = await page.evaluate(() => (window as any).__app.S.t);
      expect(tAfterDrag).toBeGreaterThan(tBeforeDrag);

      // Intro completes then loops (progress hits 1)
      await page.mouse.click(box!.x + box!.width * 0.96, box!.y + box!.height * 0.5);
      await page.waitForFunction(
        () => (window as any).__app.S.phase === 'LOOP',
        null,
        { timeout: 20_000 },
      );
      const pLoop = await getProgressPct(page);
      expect(pLoop).toBeGreaterThanOrEqual(0.99);

      // Restart button resets to 0
      await page.click('#restartBtn');
      await page.waitForTimeout(100);
      const tAfterRestart = await page.evaluate(() => (window as any).__app.S.t);
      expect(tAfterRestart).toBeLessThan(0.5);

      // Space and R restart
      await page.mouse.click(box!.x + box!.width * 0.4, box!.y + box!.height * 0.5);
      await page.waitForTimeout(100);
      await page.keyboard.press('Space');
      await page.waitForTimeout(100);
      expect(await page.evaluate(() => (window as any).__app.S.t)).toBeLessThan(0.5);

      await page.mouse.click(box!.x + box!.width * 0.4, box!.y + box!.height * 0.5);
      await page.waitForTimeout(100);
      await page.keyboard.press('KeyR');
      await page.waitForTimeout(100);
      expect(await page.evaluate(() => (window as any).__app.S.t)).toBeLessThan(0.5);

      guard.assertClean();
    });
  });
}

test('Tulip <-> Rose switching: no black frame, deck disposed, 10 switches stable', async ({ page }) => {
  test.setTimeout(120_000);
  const guard = attachErrorGuard(page);
  await page.goto('/?mode=tulip');
  await waitForFlowerFirstFrame(page, 'tulip', 10_000);

  const heapSamples: number[] = [];
  for (let i = 0; i < 10; i++) {
    const target = i % 2 === 0 ? 'rose' : 'tulip';
    await page.click(`button[data-mode="${target}"]`);
    await waitForFlowerFirstFrame(page, target, 10_000);
    // Check immediately after crossfade (350ms) for non-black frame
    await page.waitForTimeout(350);
    const rgb = await sampleCanvasMeanRgb(page, '#tulipWebgl');
    expect(rgb[0] + rgb[1] + rgb[2]).toBeGreaterThan(5);

    const state = await page.evaluate(() => {
      const app = (window as any).__app;
      return {
        mode: app.S.mode,
        hasDeck: Boolean(app.S.deck),
        heap: (performance as any).memory ? (performance as any).memory.usedJSHeapSize : 0,
      };
    });
    expect(state.mode).toBe(target);
    expect(state.hasDeck).toBe(true);
    if (state.heap > 0) heapSamples.push(state.heap);
  }

  if (heapSamples.length >= 4) {
    const first = heapSamples[1];
    const last = heapSamples[heapSamples.length - 1];
    // Heap should not grow unboundedly across 10 switches (< 2x)
    expect(last).toBeLessThan(first * 2.0);
  }
  guard.assertClean();
});
