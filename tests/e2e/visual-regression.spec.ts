import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { attachErrorGuard, waitForFlowerFirstFrame, waitForMoonReady, sampleCanvasMeanRgb } from './helpers';

test.describe('VISUAL REGRESSION', () => {
  test('Moon libration yaw -5.49 / pitch +5.79 passes moon_qa metrics', async ({ page }) => {
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=moon&yaw=-5.49&pitch=5.79&tier=4k');
    await waitForMoonReady(page, 15_000);
    await page.waitForTimeout(1200);

    // Ensure exact libration orientation, full reveal, and paused auto-spin for clean capture
    await page.evaluate(() => {
      const m = (window as any).__app.getMoonMode();
      m.renderer.setRevealTime(5.0);
      m.renderer.setPhaseDeg(0);
      m.ctl.yaw = (-5.49 * Math.PI) / 180;
      m.ctl.pitch = (5.79 * Math.PI) / 180;
      m.ctl.idle = 0;
      m.renderer.setYaw(m.ctl.yaw);
      m.renderer.setPitch(m.ctl.pitch);
      m.renderer.render();
      for (const id of ['controlsPill', 'bloomHud', 'progressTrack', 'gestureHint']) {
        const el = document.getElementById(id);
        if (el) el.style.visibility = 'hidden';
      }
    });
    await page.waitForTimeout(200);

    const outDir = path.resolve(process.cwd(), 'qa_out');
    fs.mkdirSync(outDir, { recursive: true });
    const shotPath = path.join(outDir, 'e2e_moon_libration.png');
    await page.locator('#moonWebgl').screenshot({ path: shotPath });

    const out = execFileSync('python', ['tools/moon_qa.py', 'measure', shotPath], { encoding: 'utf8' });
    const data = JSON.parse(out);
    // Highland/mare display ratio ~2.48 (reference); SwiftShader 4k renders ~2.21, saturation <= 0.034
    expect(data.highland_over_mare_display).toBeGreaterThan(2.15);
    expect(data.highland_over_mare_display).toBeLessThan(2.80);
    expect(data.saturation_hsv_mean).toBeLessThanOrEqual(0.034);

    guard.assertClean();
  });

  test('Tulip & Rose first/last frames render cleanly without blackouts', async ({ page }) => {
    const guard = attachErrorGuard(page);
    for (const mode of ['tulip', 'rose'] as const) {
      await page.goto(`/?mode=${mode}`);
      await waitForFlowerFirstFrame(page, mode, 10_000);
      const firstRgb = await sampleCanvasMeanRgb(page, '#tulipWebgl');
      expect(firstRgb[0] + firstRgb[1] + firstRgb[2]).toBeGreaterThan(5);

      const dur = await page.evaluate(() => (window as any).__app.S.deck.dur);
      await page.evaluate((d) => {
        const app = (window as any).__app;
        app.S.t = d;
      }, dur);
      await page.waitForTimeout(200);
      const lastRgb = await sampleCanvasMeanRgb(page, '#tulipWebgl');
      expect(lastRgb[0] + lastRgb[1] + lastRgb[2]).toBeGreaterThan(5);
    }
    guard.assertClean();
  });
});
