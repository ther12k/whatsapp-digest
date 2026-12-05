// Browser smoke tests: loopback only, synthetic data, no real archive.
//
// The suite starts its own backend (test/smoke/server.ts) on a random port
// with a temp SQLite file seeded from fictional fixtures, then drives the
// built frontend in Chromium. Nothing here touches ther12k, GOWA,
// 9Router, or any stored conversation.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/smoke',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  use: {
    viewport: { width: 1280, height: 900 },
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
});
