import { applyTheme, THEME_CACHE_KEY } from './theme';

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
  document.documentElement.classList.remove('dark');
  localStorage.clear();
  mockMatchMedia(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('explicit dark adds the dark class', () => {
  applyTheme('dark');
  expect(document.documentElement.classList.contains('dark')).toBe(true);
});

test('explicit light removes the dark class', () => {
  document.documentElement.classList.add('dark');
  applyTheme('light');
  expect(document.documentElement.classList.contains('dark')).toBe(false);
});

test('system follows OS preference (dark)', () => {
  mockMatchMedia(true);
  applyTheme('system');
  expect(document.documentElement.classList.contains('dark')).toBe(true);
});

test('system follows OS preference (light)', () => {
  mockMatchMedia(false);
  document.documentElement.classList.add('dark');
  applyTheme('system');
  expect(document.documentElement.classList.contains('dark')).toBe(false);
});

test.each(['dark', 'light', 'system'] as const)('applyTheme(%s) caches the mode for the boot script', mode => {
  applyTheme(mode);
  expect(localStorage.getItem(THEME_CACHE_KEY)).toBe(mode);
});

test('applyTheme still applies the class when localStorage throws', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  applyTheme('dark');
  expect(document.documentElement.classList.contains('dark')).toBe(true);
});