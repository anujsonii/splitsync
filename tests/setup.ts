// jsdom ships no IndexedDB, and the UI reads the local database on render.
// Loading the shim globally means component tests exercise the real Dexie
// code path rather than a mock of it.
import 'fake-indexeddb/auto';
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// React Testing Library does not auto-clean when `globals: true` is combined
// with a custom setup file, so unmount between tests to stop DOM leaking
// across cases.
afterEach(() => {
  cleanup();
});

// jsdom implements neither matchMedia nor the service-worker APIs. Both are
// read at startup (dark mode, PWA registration), so stub them once here rather
// than guarding every call site.
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
}

// Radix UI primitives (dialog, select, dropdown) call these on open. jsdom
// implements none of them, so without stubs any test that opens a dialog
// throws before it reaches an assertion.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn();
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = vi.fn();
}
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
}
