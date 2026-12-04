import type { BrowserContext, Page } from '@playwright/test';
import { test, expect, openExtensionPage } from '../helpers';

type ProbeWindow = Window & { __darkAtInteractive?: boolean };

const POPUP = 'src/pages/popup/index.html';
const PAGES = [
  POPUP,
  'src/pages/panel/index.html',
  'src/pages/options/index.html',
  'src/pages/welcome/index.html',
];

// 'interactive' fires after parsing but before deferred module scripts run, so at that
// point only a parser-blocking head script can have set the class.
async function darkAtInteractive(context: BrowserContext, extensionId: string, rel: string, scheme: 'light' | 'dark') {
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: scheme });
  await page.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      if (document.readyState === 'interactive') {
        (window as ProbeWindow).__darkAtInteractive = document.documentElement.classList.contains('dark');
      }
    });
  });
  await page.goto(`chrome-extension://${extensionId}/${rel}`);
  const value = await page.evaluate(() => (window as ProbeWindow).__darkAtInteractive);
  await page.close();
  return value;
}

async function chooseTheme(opts: Page, label: 'Light' | 'Dark' | 'System') {
  await opts.getByRole('button', { name: label }).click();
  await expect.poll(() => opts.evaluate(() => localStorage.getItem('qk-theme'))).toBe(label.toLowerCase());
}

test('explicit Dark is applied before first paint on every page', async ({ context, extensionId }) => {
  const opts = await openExtensionPage(context, extensionId, 'src/pages/options/index.html');
  await chooseTheme(opts, 'Dark');
  for (const rel of PAGES) {
    expect(await darkAtInteractive(context, extensionId, rel, 'light'), rel).toBe(true);
  }
});

test('explicit Light beats a dark OS before first paint on every page', async ({ context, extensionId }) => {
  const opts = await openExtensionPage(context, extensionId, 'src/pages/options/index.html');
  await chooseTheme(opts, 'Light');
  for (const rel of PAGES) {
    expect(await darkAtInteractive(context, extensionId, rel, 'dark'), rel).toBe(false);
  }
});

test('System follows the OS before first paint', async ({ context, extensionId }) => {
  const opts = await openExtensionPage(context, extensionId, 'src/pages/options/index.html');
  // System is the default and already cached on load; switch away first so the poll proves the click landed.
  await chooseTheme(opts, 'Light');
  await chooseTheme(opts, 'System');
  expect(await darkAtInteractive(context, extensionId, POPUP, 'dark')).toBe(true);
  expect(await darkAtInteractive(context, extensionId, POPUP, 'light')).toBe(false);
});
