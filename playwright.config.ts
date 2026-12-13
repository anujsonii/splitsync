import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests.
 *
 * These run against a **production build**, not the dev server. For this app
 * that is not pedantry: the service worker is disabled in dev, the bundle is
 * split differently, and the behaviour these tests exist to prove — that the
 * app works and persists with no network — only exists in the built output.
 * Testing the dev server would be testing something no user ever runs.
 *
 * There are deliberately few of them. The unit suite already covers the money
 * maths, the merge, the splitters and the parser far more thoroughly than a
 * browser test could; what only a browser can show is that the pieces are
 * wired together and that data survives a reload. So these cover the journey
 * and the persistence, and nothing that a faster test already covers.
 */
export default defineConfig({
  testDir: './tests/e2e',
  // One worker, and no parallelism within a file: every test shares one
  // origin, and therefore one IndexedDB. Running them concurrently would have
  // them fighting over the same database.
  fullyParallel: false,
  workers: 1,
  forbidOnly: process.env['CI'] !== undefined,
  retries: process.env['CI'] !== undefined ? 1 : 0,
  reporter: process.env['CI'] !== undefined ? [['github'], ['html', { open: 'never' }]] : 'list',
  timeout: 30_000,
  expect: { timeout: 10_000 },

  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      // A phone viewport, because that is what this app is for. A desktop run
      // would exercise a layout most of its users never see — and would miss
      // the bottom navigation entirely.
      name: 'mobile-chrome',
      use: { ...devices['Pixel 7'] },
    },
  ],

  webServer: {
    command: 'npm run build && npm run preview -- --port 4173 --host 127.0.0.1',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: process.env['CI'] === undefined,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
