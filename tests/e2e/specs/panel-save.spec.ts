import type { BrowserContext } from '@playwright/test';
import { test, expect, openEntryEditorMore, openExtensionPage, installDb, reReadKdbx } from '../helpers';
import kdbxweb from 'kdbxweb';

function findEntry(db: kdbxweb.Kdbx, title: string): kdbxweb.KdbxEntry | undefined {
  const stack = [...db.groups];
  while (stack.length) {
    const g = stack.pop()!;
    for (const e of g.entries) if (e.fields.get('Title')?.toString() === title) return e;
    stack.push(...g.groups);
  }
}

async function openLocalhostEntry(context: BrowserContext, extensionId: string) {
  // Unlock through the popup first (shared vault state via SW).
  const popup = await openExtensionPage(context, extensionId, 'src/pages/popup/index.html');
  await installDb(popup);
  await popup.reload();
  await popup.getByPlaceholder('Master password').fill('correct horse');
  await popup.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(popup.getByPlaceholder('Search…')).toBeVisible();

  // Open the panel page. Wait for the tree to appear (status poll → unlocked).
  const panel = await openExtensionPage(context, extensionId, 'src/pages/panel/index.html');

  // The panel's master-detail group tree only lists entries for the currently
  // selected group; it defaults to the root group, but the fixture entry lives
  // in the "Sites" subgroup, so select it before looking for the entry button.
  const sitesGroup = panel.getByRole('button', { name: 'Sites' });
  await expect(sitesGroup).toBeVisible();
  await sitesGroup.click();

  const entryBtn = panel.getByRole('button', { name: 'Localhost Login' });
  await expect(entryBtn).toBeVisible();
  await entryBtn.click();
  await panel.getByRole('button', { name: 'Apply changes' }).waitFor();
  return panel;
}

test('panel: edit an entry, Save, and verify via kdbxweb re-read', async ({ context, extensionId }) => {
  const panel = await openLocalhostEntry(context, extensionId);
  const apply = panel.getByRole('button', { name: 'Apply changes' });
  const saveBtn = panel.getByRole('button', { name: /^Sav/ });
  await expect(apply).toBeDisabled();
  await expect(saveBtn).toBeDisabled();

  // A plain positional locator (input.nth(2)) is fragile: the panel's own
  // search box is the first <input> on the page, ahead of EntryEditor's
  // Title/Username/Password/URL fields, so nth(2) actually lands on Username.
  // Scope to the field wrapper that contains the "Password" label instead.
  const pwInput = panel.locator('div.mb-3', { hasText: 'Password' }).locator('input');

  // Wait for the entry data to load from the SW (password field will be non-empty).
  await expect(pwInput).not.toHaveValue('');
  const original = await pwInput.inputValue();
  await pwInput.fill('temporary edit');
  await expect(apply).toBeEnabled();
  await expect(saveBtn).toBeDisabled();
  await pwInput.fill(original);
  await expect(apply).toBeDisabled();
  await expect(saveBtn).toBeDisabled();

  await pwInput.fill('edited-pass-123');
  await expect(pwInput).toHaveValue('edited-pass-123');
  await apply.click();

  // Dirty indicator: the Save button now reads "Save *"; click it and it clears.
  await expect(saveBtn).toContainText('Save *');
  await expect(apply).toBeDisabled();
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();
  await expect(saveBtn).toContainText('Saved');
  await expect(saveBtn).toBeDisabled();
  await expect(apply).toBeDisabled();

  // KeePassXC equivalent: re-read the .kdbx and confirm the new password persisted.
  await expect.poll(async () => {
    const db = await reReadKdbx(panel);
    const pf = findEntry(db, 'Localhost Login')?.fields.get('Password');
    return pf instanceof kdbxweb.ProtectedValue ? pf.getText() : pf?.toString();
  }).toBe('edited-pass-123');
});

test('panel: cancel keeps a field and confirmed removal persists after Save & lock', async ({ context, extensionId }) => {
  const panel = await openLocalhostEntry(context, extensionId);
  await panel.setViewportSize({ width: 340, height: 680 });
  const apply = panel.getByRole('button', { name: 'Apply changes' });
  const add = panel.getByRole('button', { name: 'Add field' });
  await add.click();
  await panel.getByPlaceholder('Name', { exact: true }).fill('Reference');
  const value = panel.getByPlaceholder('Value', { exact: true });
  await value.fill('private field value');
  await apply.click();
  await panel.getByRole('button', { name: /^Save \*/ }).click();
  await expect(panel.getByRole('button', { name: /^Saved/ })).toBeDisabled();
  const field = async () => findEntry(await reReadKdbx(panel), 'Localhost Login')!.fields.get('Reference');
  expect(await field()).toBeDefined();

  const remove = panel.getByRole('button', { name: 'Remove field' });
  const dialog = panel.getByRole('alertdialog', { name: 'Remove field?' });
  await remove.click();
  await expect(dialog).toHaveAccessibleDescription(/Reference/);
  await expect(dialog).not.toContainText('private field value');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(remove).toBeFocused();
  await expect(value).toHaveValue('private field value');
  await expect(apply).toBeDisabled();
  await remove.click();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(add).toBeFocused();
  await expect(value).toHaveCount(0);
  await apply.click();
  await expect(panel.getByRole('button', { name: /^Save \*/ })).toBeEnabled();

  const lock = panel.getByRole('button', { name: 'Lock database' });
  const prompt = panel.getByRole('alertdialog', { name: 'Save before locking?' });
  await lock.click();
  await prompt.getByRole('button', { name: 'Cancel' }).click();
  await expect(lock).toBeFocused();
  expect(await field()).toBeDefined();
  await lock.click();
  await prompt.getByRole('button', { name: 'Save & lock' }).click();
  await expect(panel.getByPlaceholder('Master password')).toBeVisible();
  expect(await field()).toBeUndefined();
});

test('panel: review, compare and restore a password from the saved entry history', async ({ context, extensionId }, testInfo) => {
  const panel = await openLocalhostEntry(context, extensionId);
  await panel.setViewportSize({ width: 420, height: 860 });
  const password = panel.locator('input[type="password"]').first();
  const original = await password.inputValue();
  const save = panel.getByRole('button', { name: /^Sav/ });
  const apply = panel.getByRole('button', { name: 'Apply changes' });
  await password.fill('edited history fixture');
  await apply.click();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  const stored = findEntry(await reReadKdbx(panel), 'Localhost Login')!;
  const last = stored.history.at(-1)!;
  expect((last.fields.get('Password') as kdbxweb.ProtectedValue).getText()).toBe(original);
  await panel.getByRole('button', { name: `History (${stored.history.length})` }).click();
  await panel.getByRole('button', { name: 'Compare', exact: true }).first().click();
  const reveal = panel.getByRole('button', { name: 'Show historical Password' });
  await expect(reveal).toBeVisible();
  await expect(panel.getByText(original, { exact: true })).toHaveCount(0);
  await reveal.scrollIntoViewIfNeeded();
  await panel.screenshot({ path: testInfo.outputPath('history.png') });
  await reveal.click();
  await expect(panel.getByText(original, { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  await panel.getByRole('button', { name: 'Restore this version' }).click();
  await panel.getByRole('alertdialog').getByRole('button', { name: 'Restore' }).click();
  await expect(password).toHaveValue(original);
  await expect(apply).toBeDisabled();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  const restored = findEntry(await reReadKdbx(panel), 'Localhost Login')!;
  expect((restored.fields.get('Password') as kdbxweb.ProtectedValue).getText()).toBe(original);
  expect((restored.history.at(-1)!.fields.get('Password') as kdbxweb.ProtectedValue).getText()).toBe('edited history fixture');
});

test('panel: apply and save just an attachment on an existing entry', async ({ context, extensionId }) => {
  const panel = await openLocalhostEntry(context, extensionId);
  const apply = panel.getByRole('button', { name: 'Apply changes' });
  const save = panel.getByRole('button', { name: /^Sav/ });
  await openEntryEditorMore(panel);
  await expect(apply).toBeDisabled();
  const buffer = Buffer.from([0, 1, 2, 127, 128, 255]);
  const attachments = panel.getByRole('region', { name: 'Attachments' });
  await attachments.locator('input[type=file]').setInputFiles({
    name: 'example.bin', mimeType: 'application/octet-stream', buffer,
  });
  await expect(apply).toBeEnabled();
  await expect(save).toBeDisabled();
  await apply.click();
  await expect(apply).toBeDisabled();
  await expect(save).toContainText('Save *');
  await save.click();
  await expect(save).toContainText('Saved');

  const entry = findEntry(await reReadKdbx(panel), 'Localhost Login');
  const binary = entry?.binaries.get('example.bin');
  if (!binary) throw new Error('Saved entry is missing example.bin');
  const value = 'hash' in binary ? binary.value : binary;
  const bytes = value instanceof kdbxweb.ProtectedValue ? value.getBinary() : new Uint8Array(value);
  expect(Buffer.from(bytes)).toEqual(buffer);

  await attachments.locator('input[type=file]').setInputFiles({
    name: 'example.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('replacement'),
  });
  const replace = panel.getByRole('alertdialog', { name: 'Replace attachment?' });
  await expect(replace).toHaveAccessibleDescription(/example.bin/);
  await replace.getByRole('button', { name: 'Cancel' }).click();
  await expect(apply).toBeDisabled();

  const remove = attachments.getByRole('button', { name: 'Remove example.bin' });
  const dialog = panel.getByRole('alertdialog', { name: 'Remove attachment?' });
  await remove.click();
  await expect(dialog).toHaveAccessibleDescription(/example.bin/);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await panel.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await expect(apply).toBeDisabled();
  await remove.click();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(remove).toHaveCount(0);
  await expect(save).toBeDisabled();
  await apply.click();
  await save.click();
  await expect(save).toBeDisabled();
  expect(findEntry(await reReadKdbx(panel), 'Localhost Login')!.binaries.has('example.bin')).toBe(false);
});

test('panel: a group with entries requires explicit confirmation before deletion', async ({ context, extensionId }) => {
  const panel = await openLocalhostEntry(context, extensionId);
  const group = panel.getByRole('button', { name: 'Sites' });
  const remove = panel.getByRole('button', { name: 'Delete group' });
  const dialog = panel.getByRole('alertdialog', { name: 'Delete group?' });
  await group.hover();
  await remove.click();
  await expect(dialog).toHaveAccessibleDescription(/Sites.*everything inside/);
  await panel.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Localhost Login' })).toBeVisible();
  await expect(panel.getByRole('button', { name: /^Saved/ })).toBeDisabled();
  await group.hover();
  await remove.click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(group).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /^Save \*/ })).toBeEnabled();
});

test('panel: move an entry to another group and persist it', async ({ context, extensionId }) => {
  const panel = await openLocalhostEntry(context, extensionId);
  await openEntryEditorMore(panel);
  await panel.getByLabel('Group', { exact: true }).selectOption({ index: 0 });
  await panel.getByRole('button', { name: 'Apply changes' }).click();
  const saveBtn = panel.getByRole('button', { name: /Save/ });
  await expect(saveBtn).toContainText('Save *');
  await saveBtn.click();
  await expect(saveBtn).not.toContainText('Save *');

  await expect.poll(async () => {
    const db = await reReadKdbx(panel);
    return db.getDefaultGroup().entries.some(entry => entry.fields.get('Title')?.toString() === 'Localhost Login');
  }).toBe(true);
});
