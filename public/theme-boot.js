// Runs synchronously from <head> on every extension page, before first paint.
// Mirrors src/shared/theme.ts (key 'qk-theme'; values 'light' | 'dark' | 'system').
(function () {
  try {
    var theme = localStorage.getItem('qk-theme');
    if (theme !== 'light' && theme !== 'dark') theme = 'system';
    var dark = theme === 'dark' ||
      (theme === 'system' && typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
  } catch (e) { /* theme is applied later by the app; never block the page */ }
})();
