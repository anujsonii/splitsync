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
        // tesseract.js language data (Phase 6) is multi-megabyte; the default
        // 2 MiB cap would silently skip it.
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
      },
      // Keep `vite dev` fast; service-worker behaviour is verified against
      // `vite build && vite preview` (see README) and polished in Phase 7.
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
