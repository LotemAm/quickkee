import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTheme, cacheTheme, THEME_CACHE_KEY, type ThemeMode } from './theme';

// public/theme-boot.js is a classic script (no imports), so execute its real source here.
const __dirname = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(__dirname, '../../public/theme-boot.js'), 'utf8');
const boot = () => { new Function(source)(); };
const isDark = () => document.documentElement.classList.contains('dark');
const modes: ThemeMode[] = ['light', 'dark', 'system'];

function mockMatchMedia(matchesDark: boolean) {
  window.matchMedia = (query: string) => ({
    matches: query.includes('dark') ? matchesDark : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }) as MediaQueryList;
}

beforeEach(() => {
  document.documentElement.className = '';
  localStorage.clear();
  mockMatchMedia(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

test.each([false, true])('cached dark wins regardless of the OS (OS dark: %s)', osDark => {
  mockMatchMedia(osDark);
  localStorage.setItem(THEME_CACHE_KEY, 'dark');
  boot();
  expect(isDark()).toBe(true);
});

test('cached light beats a dark OS', () => {
  mockMatchMedia(true);
  localStorage.setItem(THEME_CACHE_KEY, 'light');
  boot();
  expect(isDark()).toBe(false);
});

test.each(['system', null, 'banana'])('cache %s follows the OS', cached => {
  if (cached !== null) localStorage.setItem(THEME_CACHE_KEY, cached);
  mockMatchMedia(true);
  boot();
  expect(isDark()).toBe(true);
  mockMatchMedia(false);
  boot();
  expect(isDark()).toBe(false);
});

test('a throwing localStorage neither throws nor changes the class', () => {
  mockMatchMedia(true);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  expect(boot).not.toThrow();
  expect(document.documentElement.className).toBe('');
});

test('system without matchMedia neither throws nor adds the class', () => {
  localStorage.setItem(THEME_CACHE_KEY, 'system');
  (window as { matchMedia?: unknown }).matchMedia = undefined;
  expect(boot).not.toThrow();
  expect(isDark()).toBe(false);
});

test('the boot script literals match theme.ts', () => {
  expect(source).toContain(`'${THEME_CACHE_KEY}'`);
  for (const mode of modes) expect(source).toContain(`'${mode}'`);
});

test.each(modes.flatMap(mode => [false, true].map(osDark => [mode, osDark] as const)))(
  'boot after cacheTheme(%s) matches applyTheme (OS dark: %s)',
  (mode, osDark) => {
    mockMatchMedia(osDark);
    cacheTheme(mode);
    boot();
    const booted = isDark();
    document.documentElement.className = '';
    applyTheme(mode);
    expect(booted).toBe(isDark());
  },
);
