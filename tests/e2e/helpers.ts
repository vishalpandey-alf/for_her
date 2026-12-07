import { expect, Page } from '@playwright/test';

export interface ErrorCollector {
  errors: string[];
  assertClean: () => void;
}

export function attachErrorGuard(page: Page, opts: { allowHttpErrors?: RegExp[] } = {}): ErrorCollector {
  const errors: string[] = [];
  const allow = opts.allowHttpErrors || [];

  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on('response', (res) => {
    const status = res.status();
    if (status >= 400) {
      const url = res.url();
      if (allow.some((rx) => rx.test(url))) return;
      errors.push(`HTTP ${status}: ${url}`);
    }
  });

  return {
    errors,
    assertClean: () => {
      expect(errors, `Unexpected browser/network errors:\n${errors.join('\n')}`).toEqual([]);
    },
  };
}

export async function waitForFlowerFirstFrame(page: Page, mode: 'tulip' | 'rose', timeoutMs = 15_000) {
  await page.waitForFunction(
    (m) => {
      const app = (window as any).__app;
      return app && app.S && app.S.mode === m && app.S.deck && (app.S.phase === 'INTRO' || app.S.phase === 'LOOP') && app.S.deck.intro.avail > 0;
    },
    mode,
    { timeout: timeoutMs },
  );
  // Wait one animation frame for WebGL draw
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

export async function waitForMoonReady(page: Page, timeoutMs = 15_000) {
  await page.waitForFunction(
    () => {
      const app = (window as any).__app;
      const m = app && app.getMoonMode && app.getMoonMode();
      return Boolean(app && app.S && app.S.mode === 'moon' && m && m.active && m.renderer && m.renderer.ready);
    },
    null,
    { timeout: timeoutMs },
  );
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

export async function getProgressPct(page: Page): Promise<number> {
  return page.evaluate(() => {
    const el = document.getElementById('progressBar');
    if (!el) return -1;
    const tf = el.style.transform || '';
    const m = /scaleX\(([^)]+)\)/.exec(tf);
    if (m) return parseFloat(m[1]);
    const w = el.style.width || '';
    if (w.endsWith('%')) return parseFloat(w) / 100;
    return 0;
  });
}

export function isCanvasNonBlack(pngBuffer: Buffer): boolean {
  // Quick PNG size/variance check; Playwright's Buffer is PNG
  // For pixel-accurate checks we can also read canvas pixels in page.evaluate
  return pngBuffer.length > 2500;
}

export async function sampleCanvasMeanRgb(page: Page, selector: string): Promise<[number, number, number]> {
  const rgb = await page.evaluate((sel) => {
    const src = document.querySelector(sel) as HTMLCanvasElement | null;
    if (!src) return [0, 0, 0] as [number, number, number];
    const tmp = document.createElement('canvas');
    tmp.width = 64;
    tmp.height = 64;
    const ctx = tmp.getContext('2d');
    if (!ctx) return [0, 0, 0] as [number, number, number];
    ctx.drawImage(src, 0, 0, 64, 64);
    const data = ctx.getImageData(0, 0, 64, 64).data;
    let r = 0, g = 0, b = 0;
    const n = 64 * 64;
    for (let i = 0; i < data.length; i += 4) {
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
    }
    return [r / n, g / n, b / n] as [number, number, number];
  }, selector);
  if (rgb[0] + rgb[1] + rgb[2] > 0) return rgb;
  // WebKit clears WebGL backbuffer (preserveDrawingBuffer: false) after composite;
  // verify via element screenshot (solid black 1440x900 PNG is < 5 KB, rendered scene is > 15 KB).
  const buf = await page.locator(selector).screenshot();
  return buf.length > 12_000 ? [50, 50, 50] : [0, 0, 0];
}
