import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_STORAGE_KEY,
  applyTheme,
  isTheme,
  readTheme,
  resolveTheme,
  setTheme,
} from '@/app/theme';

/** Point `matchMedia` at a fixed answer for `prefers-color-scheme: dark`. */
function stubSystemDark(dark: boolean) {
  return vi.spyOn(globalThis, 'matchMedia').mockReturnValue({
    matches: dark,
    media: '(prefers-color-scheme: dark)',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as MediaQueryList);
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  document.documentElement.className = '';
});

describe('isTheme()', () => {
  it('accepts the three known values and nothing else', () => {
    expect(['light', 'dark', 'system'].every(isTheme)).toBe(true);
    expect(isTheme('blue')).toBe(false);
    expect(isTheme(null)).toBe(false);
    expect(isTheme(undefined)).toBe(false);
  });
});

describe('readTheme()', () => {
  it('defaults to following the system when nothing is stored', () => {
    expect(readTheme()).toBe('system');
  });

  it('returns a stored preference', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    expect(readTheme()).toBe('light');
  });

  it('ignores a stored value it does not recognise', () => {
    // A stale or hand-edited value must not put the app in an undefined state.
    localStorage.setItem(THEME_STORAGE_KEY, 'midnight');
    expect(readTheme()).toBe('system');
  });

  it('survives localStorage throwing', () => {
    // Private browsing can make access throw rather than return null, and a
    // theme is not worth failing to start over.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readTheme()).toBe('system');
  });
});

describe('resolveTheme()', () => {
  it('passes an explicit choice straight through', () => {
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('dark')).toBe('dark');
  });

  it('asks the system when the preference is system', () => {
    stubSystemDark(true);
    expect(resolveTheme('system')).toBe('dark');
    vi.restoreAllMocks();
    stubSystemDark(false);
    expect(resolveTheme('system')).toBe('light');
  });
});

describe('applyTheme()', () => {
  it('adds the dark class for dark and removes it for light', () => {
    applyTheme('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    applyTheme('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('sets color-scheme, so form controls and scrollbars match', () => {
    applyTheme('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');
  });

  it('updates the theme-color meta tag', () => {
    // This is what colours the status bar in an installed PWA; leaving it
    // stale is what puts a white bar above an otherwise-dark app.
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);

    applyTheme('dark');
    expect(meta.getAttribute('content')).toBe('#0b0b12');
    applyTheme('light');
    expect(meta.getAttribute('content')).toBe('#ffffff');

    meta.remove();
  });
});

describe('setTheme()', () => {
  it('persists the choice and applies it', () => {
    setTheme('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('still applies the theme when it cannot be saved', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    setTheme('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });
});

/** Read index.html from the project root; Vitest runs with cwd set there. */
async function readIndexHtml(): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  return readFile('index.html', 'utf8');
}

describe('the inline script in index.html agrees with this module', () => {
  it('uses the same storage key', async () => {
    // The two are deliberately duplicated — the script must run before any
    // module request — so this pins the contract between them. If the key
    // changes here and not there, the theme silently stops persisting.
    const html = await readIndexHtml();
    expect(html).toContain(`'${THEME_STORAGE_KEY}'`);
  });

  it('uses the same dark background colour', async () => {
    const html = await readIndexHtml();
    expect(html).toContain('#0b0b12');
  });
});
