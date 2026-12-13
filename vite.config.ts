import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      // autoUpdate: the service worker takes over as soon as a new build is
      // available. For an offline-first app a stale shell is worse than a
      // reload, and all user data lives in IndexedDB so a reload loses nothing.
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
        // Tesseract's cores are deliberately NOT precached. They are ~19 MB on
        // disk because three WebAssembly variants ship and the browser picks
        // one at runtime; precaching would make installing the app download
        // all of them, including the two it will never use. They are cached
        // on first use instead, by the runtime rule below.
        globIgnores: ['**/tesseract/**'],
        navigateFallback: 'index.html',
        // The OCR assets are the exception to that fallback: a missed asset
        // must 404 rather than quietly resolve to index.html, which would hand
        // the worker an HTML page and fail with something unrecognisable.
        navigateFallbackDenylist: [/^\/tesseract\//],
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            // Self-hosted worker and WebAssembly cores. Cache-first and
            // effectively permanent: they are immutable for a given build, and
            // re-downloading 3 MB of WebAssembly per scan would make the
            // feature unusable on a phone.
            urlPattern: ({ url }) => url.pathname.startsWith('/tesseract/'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'tesseract-core',
              expiration: { maxEntries: 8, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // The trained language model, which tesseract.js fetches from
            // jsdelivr. This is the one piece that cannot be bundled: it is
            // not in the npm package, and at ~10 MB it has no business in a
            // repository. Cached here so a second scan works with no network.
            urlPattern: /^https:\/\/cdn\.jsdelivr\.net\/npm\/@tesseract\.js-data\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'tesseract-lang',
              expiration: { maxEntries: 4, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
      // Keep `vite dev` fast; service-worker behaviour is verified against
      // `vite build && vite preview` (see README).
      devOptions: { enabled: false, type: 'module' },
      manifest: {
        id: '/',
        name: 'SplitSync — Split expenses, offline',
        short_name: 'SplitSync',
        description:
          'Split group expenses with friends, settle up over UPI, and keep working with no internet.',
        lang: 'en-IN',
        theme_color: '#4f46e5',
        background_color: '#0b0b12',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        categories: ['finance', 'productivity', 'utilities'],
        icons: [
          { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'pwa-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
    }),
  ],
  build: {
    // Raised from the 500 kB default after the routes were split. What is left
    // in the entry chunk is React, the router, Dexie and the UI primitives —
    // all needed before the first screen can render, so deferring any of it
    // would only add a round trip before anything appears. 182 kB gzipped is
    // the honest cost of that, and the warning has served its purpose.
    chunkSizeWarningLimit: 600,
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    // Playwright specs (Phase 8) live in tests/e2e and must not be picked up
    // by Vitest.
    exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**'],
    css: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.{test,spec}.{ts,tsx}', 'src/components/ui/**', 'src/**/*.d.ts'],
    },
  },
});
