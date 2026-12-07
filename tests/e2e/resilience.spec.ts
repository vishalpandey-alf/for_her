import { test, expect } from '@playwright/test';
import { attachErrorGuard, waitForFlowerFirstFrame, waitForMoonReady, sampleCanvasMeanRgb } from './helpers';

test.describe('RESILIENCE & NO-WEBGL2', () => {
  test('404 on frame pack shows Retry toast and retry recovers', async ({ page }) => {
    let failPack = true;
    await page.route(/\/media\/frames\/rose\/.*\.pack/, (route) => {
      if (failPack) return route.fulfill({ status: 404, body: 'Not Found' });
      return route.continue();
    });

    await page.goto('/?mode=tulip');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);

    await page.click('button[data-mode="rose"]');
    // Expect toast to show Retry
    const toast = page.locator('#errorToast');
    await expect(toast).toHaveClass(/visible/, { timeout: 10_000 });

    // Allow pack and click toast Retry
    failPack = false;
    const retryBtn = toast.locator('button');
    if (await retryBtn.count()) {
      await retryBtn.click();
    } else {
      await toast.click();
    }
    await waitForFlowerFirstFrame(page, 'rose', 15_000);
    expect(await page.evaluate(() => (window as any).__app.S.mode)).toBe('rose');
  });

  test('offline mid-run keeps playback alive without uncaught errors', async ({ page, context }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/?mode=tulip');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);

    await context.setOffline(true);
    await page.waitForTimeout(1000);
    const rgb = await sampleCanvasMeanRgb(page, '#tulipWebgl');
    expect(rgb[0] + rgb[1] + rgb[2]).toBeGreaterThan(5);
    await context.setOffline(false);
    expect(errors).toEqual([]);
  });

  test('Slow 3G connection falls back to sd/2k tier and plays', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'connection', {
        configurable: true,
        get: () => ({ effectiveType: '3g', saveData: false, downlink: 0.4 }),
      });
    });
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=moon&debug=1');
    await waitForMoonReady(page, 15_000);
    const stats = await page.evaluate(() => (window as any).__app.getMoonMode().getStats());
    expect(stats.tier).toBe('2k');
    guard.assertClean();
  });

  test('MAX_TEXTURE_SIZE < 8192 falls back from 8k tier', async ({ page }) => {
    await page.addInitScript(() => {
      const orig = WebGL2RenderingContext.prototype.getParameter;
      WebGL2RenderingContext.prototype.getParameter = function (pname: number) {
        if (pname === 0x0D33) return 4096; // MAX_TEXTURE_SIZE
        return orig.call(this, pname);
      };
    });
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=moon&tier=8k&debug=1');
    await waitForMoonReady(page, 15_000);
    const stats = await page.evaluate(() => (window as any).__app.getMoonMode().getStats());
    expect(['2k', '4k']).toContain(stats.tier);
    guard.assertClean();
  });

  test('WebGL context lost and restored in Moon recovers without blank screen', async ({ page }) => {
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=moon');
    await waitForMoonReady(page, 10_000);

    await page.evaluate(() => {
      const m = (window as any).__app.getMoonMode();
      const gl = m.renderer.gl as WebGL2RenderingContext;
      const ext = gl.getExtension('WEBGL_lose_context');
      if (ext) {
        ext.loseContext();
        setTimeout(() => ext.restoreContext(), 300);
      }
    });
    await page.waitForTimeout(2200);
    await waitForMoonReady(page, 10_000);
    const shot = await page.locator('#moonWebgl').screenshot();
    expect(shot.length).toBeGreaterThan(3000);
    guard.assertClean();
  });

  test('tab hidden/visible pauses and resumes without dt jump', async ({ page }) => {
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=moon');
    await waitForMoonReady(page, 10_000);

    const yaw0 = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(1000);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(200);
    const yaw1 = await page.evaluate(() => (window as any).__app.getMoonMode().ctl.yaw);
    // Should not jump by >10 deg
    expect(Math.abs(((yaw1 - yaw0) * 180) / Math.PI)).toBeLessThan(10);
    guard.assertClean();
  });

  test('window resize & orientation change in all 3 modes', async ({ page }) => {
    const guard = attachErrorGuard(page);
    await page.goto('/?mode=tulip');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);

    for (const vp of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(300);
    }

    await page.click('button[data-mode="rose"]');
    await waitForFlowerFirstFrame(page, 'rose', 10_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);

    await page.click('button[data-mode="moon"]');
    await waitForMoonReady(page, 10_000);
    for (const vp of [{ width: 844, height: 390 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(250);
      const rect = await page.locator('#moonWebgl').boundingBox();
      expect(rect).not.toBeNull();
      expect(Math.round(rect!.width)).toBe(vp.width);
      expect(Math.round(rect!.height)).toBe(vp.height);
    }
    guard.assertClean();
  });

  test('NO-WEBGL2: Moon disabled/hidden with clear message, Tulip/Rose still work', async ({ page }) => {
    await page.addInitScript(() => {
      const origGetContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type: string, opts?: any) {
        if (type === 'webgl2') return null;
        return origGetContext.call(this, type, opts);
      } as any;
    });

    await page.goto('/?mode=tulip');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);
    const rgb = await sampleCanvasMeanRgb(page, '#tulipWebgl');
    expect(rgb[0] + rgb[1] + rgb[2]).toBeGreaterThan(5);

    // Clicking Moon when WebGL2 unavailable should show toast or keep Tulip/Rose working
    await page.click('button[data-mode="moon"]');
    await page.waitForTimeout(600);
    const modeAfter = await page.evaluate(() => (window as any).__app.S.mode);
    const toastText = await page.locator('#errorToast').textContent();
    expect(modeAfter).not.toBe('moon');
    expect((toastText || '').length).toBeGreaterThan(0);
  });
});
