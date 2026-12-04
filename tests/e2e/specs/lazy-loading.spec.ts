import type { BrowserContext, Page, Request } from '@playwright/test';
import { test, expect, openExtensionPage, installDb, openPopupForTab, getTabId } from '../helpers';

// Once window.__qkWatch is set, records every DOM change after which the page shows none of the expected
// views (window.__qkBlank), so a view switch that blanks the page for even one commit fails the test.
const watchViews = (views: string[]) => `
  window.__qkBlank = [];
  window.__qkWatch = false;
  new MutationObserver(() => {
    if (!window.__qkWatch) return;
    const text = document.body ? document.body.textContent : '';
    if (!${JSON.stringify(views)}.some(view => text.includes(view))) window.__qkBlank.push(text.slice(0, 120));
  }).observe(document, { subtree: true, childList: true, characterData: true });
`;

const startWatching = (page: Page) => page.evaluate(() => { (window as unknown as { __qkWatch: boolean }).__qkWatch = true; });
const blankFrames = (page: Page) => page.evaluate(() => (window as unknown as { __qkBlank: string[] }).__qkBlank);

function pageOf(request: Request): Page | null {
  try { return request.frame().page(); } catch { return null; } // worker requests have no frame
}

/** Records the script chunks each page requests; returns a lookup of one view's chunk requests per page. */
function recordChunks(context: BrowserContext) {
  const requests: { page: Page | null; file: string }[] = [];
  context.on('request', request => {
    const file = request.url().split('/').pop() ?? '';
    if (file.endsWith('.js')) requests.push({ page: pageOf(request), file });
  });
  return (page: Page, view: string) =>
    requests.filter(r => r.page === page && r.file.startsWith(`${view}-`)).map(r => r.file);
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => errors.push(`${request.url()} ${request.failure()?.errorText ?? ''}`));
  return errors;
}

async function unlock(context: BrowserContext, extensionId: string): Promise<Page> {
  const seed = await openExtensionPage(context, extensionId, 'src/pages/popup/index.html');
  await installDb(seed);
  await seed.reload();
  await seed.getByPlaceholder('Master password').fill('correct horse');
  await seed.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(seed.getByPlaceholder('Search…')).toBeVisible();
  return seed;
}

test('popup: a saved site loads no rare view, and "Add entry" swaps list and form without a blank frame', async ({ context, extensionId, http }) => {
  const chunks = recordChunks(context);
  const seed = await unlock(context, extensionId);
  const site = await context.newPage();
  await site.goto(http.url);
  await context.addInitScript(watchViews(['Localhost Login', `New entry for ${http.url}`]));
  const popup = await openPopupForTab(context, extensionId, http.url, await getTabId(seed, http.url));
  const errors = collectErrors(popup);
  await expect(popup.getByText('Localhost Login')).toBeVisible();

  // (The unlock chunk is requested at page load, in parallel with the status request, so it is not checked.)
  expect(chunks(popup, 'index.html'), 'requests are recorded for this page').toHaveLength(1);
  expect(chunks(popup, 'CreateForm')).toEqual([]);
  expect(chunks(popup, 'ScannedTotpDialog')).toEqual([]);

  await startWatching(popup);
  await popup.getByRole('button', { name: 'Add entry' }).click();
  await expect(popup.getByText(`New entry for ${http.url}`)).toBeVisible();
  await expect(popup.getByText('Localhost Login')).not.toBeVisible();
  expect(await blankFrames(popup)).toEqual([]);
  expect(chunks(popup, 'CreateForm')).toHaveLength(1);
  expect(chunks(popup, 'ScannedTotpDialog')).toEqual([]);
  expect(errors).toEqual([]);
});

test('panel: the health view loads on demand, and switching views never blanks the panel', async ({ context, extensionId }) => {
  const chunks = recordChunks(context);
  await unlock(context, extensionId);
  await context.addInitScript(watchViews([
    'This group has no entries.', // vault view
    'Checking password health', 'Checks run locally while your vault is unlocked.', // health view (loading, report)
  ]));
  const panel = await openExtensionPage(context, extensionId, 'src/pages/panel/index.html');
  const errors = collectErrors(panel);
  await expect(panel.getByText('This group has no entries.')).toBeVisible();

  // The editor may already be warming (idle preload); the health and import views must not be.
  expect(chunks(panel, 'index.html'), 'requests are recorded for this page').toHaveLength(1);
  expect(chunks(panel, 'PasswordHealthCenter')).toEqual([]);
  expect(chunks(panel, 'TotpImportDialog')).toEqual([]);

  await startWatching(panel);
  await panel.getByRole('button', { name: 'Health view' }).click();
  await expect(panel.getByText('Checks run locally while your vault is unlocked.')).toBeVisible();
  await panel.getByRole('button', { name: 'Vault view' }).click();
  await expect(panel.getByText('This group has no entries.')).toBeVisible();
  expect(await blankFrames(panel)).toEqual([]);
  expect(chunks(panel, 'PasswordHealthCenter')).toHaveLength(1);
  expect(chunks(panel, 'TotpImportDialog')).toEqual([]);
  expect(errors).toEqual([]);
});
