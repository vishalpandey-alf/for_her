import { defineConfig } from '@playwright/test';

const SWIFTSHADER_ARGS = [
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-webgl',
  '--ignore-gpu-blocklist',
];

const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:4173';
const USE_EXTERNAL_URL = Boolean(process.env.E2E_BASE_URL);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium-desktop',
      use: {
        browserName: 'chromium',
        viewport: { width: 1440, height: 900 },
        launchOptions: { args: SWIFTSHADER_ARGS },
      },
    },
    {
      name: 'chromium-portrait',
      use: {
        browserName: 'chromium',
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        launchOptions: { args: SWIFTSHADER_ARGS },
      },
    },
    {
      name: 'chromium-landscape',
      use: {
        browserName: 'chromium',
        viewport: { width: 844, height: 390 },
        hasTouch: true,
        launchOptions: { args: SWIFTSHADER_ARGS },
      },
    },
    {
      name: 'webkit-desktop',
      use: {
        browserName: 'webkit',
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
  ...(USE_EXTERNAL_URL
    ? {}
    : {
        webServer: {
          command: 'node tests/e2e/static-server.mjs',
          url: 'http://127.0.0.1:4173',
          reuseExistingServer: true,
          timeout: 15_000,
        },
      }),
});
