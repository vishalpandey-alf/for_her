import { test, expect } from '@playwright/test';
import { attachErrorGuard, waitForFlowerFirstFrame, waitForMoonReady } from './helpers';

test('MODE CYCLE: tulip -> rose -> moon -> tulip (20 laps) + persistence + deep link', async ({ page }) => {
  test.setTimeout(600_000);
  const guard = attachErrorGuard(page);

  await page.goto('/?mode=tulip');
  await waitForFlowerFirstFrame(page, 'tulip', 10_000);

  for (let lap = 0; lap < 20; lap++) {
    // tulip -> rose
    await page.click('button[data-mode="rose"]');
    await waitForFlowerFirstFrame(page, 'rose', 10_000);
    let state = await page.evaluate(() => ({
      mode: (window as any).__app.S.mode,
      moon: Boolean((window as any).__app.getMoonMode()),
      moonCanvases: document.querySelectorAll('#moonContainer canvas').length,
      tulipCanvasVisible: getComputedStyle(document.getElementById('tulipWebgl')!).display !== 'none',
    }));
    expect(state.mode).toBe('rose');
    expect(state.moon).toBe(false);
    expect(state.moonCanvases).toBe(0);
    expect(state.tulipCanvasVisible).toBe(true);

    // rose -> moon
    await page.click('button[data-mode="moon"]');
    await waitForMoonReady(page, 10_000);
    state = await page.evaluate(() => {
      const m = (window as any).__app.getMoonMode();
      return {
        mode: (window as any).__app.S.mode,
        moon: Boolean(m && m.active),
        moonCanvases: document.querySelectorAll('#moonContainer canvas').length,
        gpuMB: m && m.getStats ? m.getStats().gpuTextureMB : -1,
      };
    });
    expect(state.mode).toBe('moon');
    expect(state.moon).toBe(true);
    expect(state.moonCanvases).toBe(1);
    expect(state.gpuMB).toBeGreaterThan(0);

    // moon -> tulip
    await page.click('button[data-mode="tulip"]');
    await waitForFlowerFirstFrame(page, 'tulip', 10_000);
    state = await page.evaluate(() => ({
      mode: (window as any).__app.S.mode,
      moon: Boolean((window as any).__app.getMoonMode()),
      moonCanvases: document.querySelectorAll('#moonContainer canvas').length,
      stored: localStorage.getItem('flower_mode'),
    }));
    expect(state.mode).toBe('tulip');
    expect(state.moon).toBe(false);
    expect(state.moonCanvases).toBe(0);
    expect(state.stored).toBe('tulip');
  }

  // localStorage flower_mode persists across reload
  await page.click('button[data-mode="rose"]');
  await waitForFlowerFirstFrame(page, 'rose', 10_000);
  expect(await page.evaluate(() => localStorage.getItem('flower_mode'))).toBe('rose');
  await page.goto('/');
  await waitForFlowerFirstFrame(page, 'rose', 20_000);
  expect(await page.evaluate(() => (window as any).__app.S.mode)).toBe('rose');

  // ?mode=moon deep link works
  await page.goto('/?mode=moon');
  await waitForMoonReady(page, 10_000);
  expect(await page.evaluate(() => (window as any).__app.S.mode)).toBe('moon');

  guard.assertClean();
});
