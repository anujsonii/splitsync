/**
 * Theme: dark, light, or whatever the system says.
 *
 * ## Why this is not a React state
 *
 * The theme has to be applied before the first paint. If React decided it,
 * there would be a frame of the wrong colours on every load — the notorious
 * flash of white on a dark-mode phone, which looks like a bug and is
 * genuinely unpleasant at night. So a tiny script in `index.html` sets the
 * class on `<html>` before the bundle is even requested, and this module is
 * only how the *user* changes it afterwards.
 *
 * `index.html` ships `class="dark"` as its default, which is why that script
 * and this module have to agree on the storage key and the values.
 */

export const THEME_STORAGE_KEY = 'splitsync.theme';

export const THEMES = ['light', 'dark', 'system'] as const;
export type Theme = (typeof THEMES)[number];

export function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

/** The stored preference, or `system` when none has been set. */
export function readTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(stored) ? stored : 'system';
  } catch {
    // Private browsing can make localStorage throw on access rather than
    // return null. A theme is not worth failing to start the app over.
    return 'system';
  }
}

/** What `system` currently resolves to. */
export function systemPrefersDark(): boolean {
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
}

/** The theme actually in effect, with `system` resolved. */
export function resolveTheme(theme: Theme): 'light' | 'dark' {
  if (theme === 'system') {
    return systemPrefersDark() ? 'dark' : 'light';
  }
  return theme;
}

/**
 * Apply a theme to the document.
 *
 * Also updates `<meta name="theme-color">`, which is what colours the browser
 * chrome and the status bar in an installed PWA. Leaving it stale is what
 * makes an otherwise-dark installed app show a white bar at the top.
 */
export function applyTheme(theme: Theme): void {
  const resolved = resolveTheme(theme);
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.style.colorScheme = resolved;

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta !== null) {
    meta.setAttribute('content', resolved === 'dark' ? '#0b0b12' : '#ffffff');
  }
}

/** Persist and apply. */
export function setTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Non-fatal: the theme still applies for this session.
  }
  applyTheme(theme);
}

/**
 * Follow the system setting while the preference is `system`.
 *
 * Returns an unsubscribe function. Without this, someone whose phone switches
 * to dark mode at sunset would keep looking at a light app until they reloaded.
 */
export function watchSystemTheme(onChange: () => void): () => void {
  const query = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  if (query === undefined) {
    return () => undefined;
  }
  query.addEventListener('change', onChange);
  return () => {
    query.removeEventListener('change', onChange);
  };
}
