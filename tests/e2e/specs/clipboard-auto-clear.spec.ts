import { createHash } from 'node:crypto';
import { test, expect, openExtensionPage } from '../helpers';

const SENTINEL = 'qk-clipboard-clear-sentinel';

test('scheduled clipboard clear empties the clipboard through the offscreen document', async ({ context, extensionId }) => {
  test.setTimeout(90_000);
  const page = await openExtensionPage(context, extensionId, 'src/pages/options/index.html');
  await page.bringToFront(); // navigator.clipboard needs a focused document
  await page.evaluate(text => navigator.clipboard.writeText(text), SENTINEL);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SENTINEL);

  const textHash = createHash('sha256').update(SENTINEL).digest('hex');
  // Send the worker message directly: copyWithClear's in-page timer would hide a broken worker path.
  const scheduled = await page.evaluate(
    hash => chrome.runtime.sendMessage({ type: 'scheduleClipboardClear', textHash: hash, seconds: 1 }), textHash);
  expect(scheduled).toMatchObject({ ok: true });

  // Real path: chrome.alarms -> worker -> offscreen document -> clipboard.
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 60_000 }).toBe('');
});
