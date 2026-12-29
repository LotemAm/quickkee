// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { Options } from './Options';
import { DEFAULT_SETTINGS } from '../../shared/settings';

const mocks = vi.hoisted(() => ({
  getStorage: vi.fn(),
  loadSettings: vi.fn(),
  saveSettings: vi.fn(),
  sendToSW: vi.fn(),
}));

vi.mock('../../shared/settings', async () => ({
  ...await vi.importActual<typeof import('../../shared/settings')>('../../shared/settings'),
  loadSettings: mocks.loadSettings,
  saveSettings: mocks.saveSettings,
}));
vi.mock('../../shared/messages', () => ({ sendToSW: mocks.sendToSW }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('chrome', { storage: { local: {
    get: mocks.getStorage.mockResolvedValue({}),
    set: vi.fn().mockResolvedValue(undefined),
  } } });
  mocks.loadSettings.mockResolvedValue(DEFAULT_SETTINGS);
  mocks.sendToSW.mockImplementation(async (request: { type: string; provider?: string }) => {
    if (request.type === 'getCloudConnectionStatus')
      return { ok: true, connected: { dropbox: true, gdrive: false } };
    if (request.type === 'getQuickUnlockStatus')
      return { ok: true, enrolled: false, corrupt: false, source: null };
    return { ok: true };
  });
});

test('username defaults persist only when changed in Settings', async () => {
  render(<Options />);
  await waitFor(() => expect(screen.getByLabelText('Word separator')).toBeEnabled());
  expect(chrome.storage.local.set).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Word separator'), { target: { value: '_' } });
  fireEvent.change(screen.getByLabelText('Name style'), { target: { value: 'alias' } });
  await waitFor(() => expect(chrome.storage.local.set).toHaveBeenLastCalledWith({
    nameGeneratorOptions: { style: 'alias', separator: '_', casing: 'lowercase', digits: 0 },
  }));
  expect(mocks.saveSettings).not.toHaveBeenCalled();
});

test('the example reflects saved username defaults and each option change', async () => {
  mocks.getStorage.mockResolvedValueOnce({
    nameGeneratorOptions: { style: 'color-animal', separator: '_', casing: 'lowercase', digits: 0 },
  });
  render(<Options />);

  const example = await screen.findByRole('status', { name: 'Example username' });
  expect(example).toHaveTextContent(/^amber_falcon$/);
  expect(chrome.storage.local.set).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Name style'), { target: { value: 'alias' } });
  expect(example).toHaveTextContent(/^sam_parker$/);
  fireEvent.change(screen.getByLabelText('Word separator'), { target: { value: '' } });
  expect(example).toHaveTextContent(/^samparker$/);
  fireEvent.change(screen.getByLabelText('Name casing'), { target: { value: 'capitalized' } });
  expect(example).toHaveTextContent(/^SamParker$/);
  fireEvent.change(screen.getByLabelText('Digit suffix'), { target: { value: '4' } });
  expect(example).toHaveTextContent(/^SamParker1234$/);
  await waitFor(() => expect(chrome.storage.local.set).toHaveBeenCalledTimes(4));
});

test('failed username-default writes show a notice and allow later changes', async () => {
  vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('quota'));
  render(<Options />);
  await waitFor(() => expect(screen.getByLabelText('Word separator')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Word separator'), { target: { value: '' } });
  expect(await screen.findByText('Could not save username defaults. Changes apply here only.')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Word separator'), { target: { value: '_' } });
  await waitFor(() => expect(screen.queryByText('Could not save username defaults. Changes apply here only.')).not.toBeInTheDocument());
  expect(screen.getByLabelText('Word separator')).toHaveValue('_');
});

test('rapid default changes save in order and finish after Settings closes', async () => {
  let resolve!: () => void;
  vi.mocked(chrome.storage.local.set).mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
  const view = render(<Options />);
  await waitFor(() => expect(screen.getByLabelText('Word separator')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Word separator'), { target: { value: '_' } });
  await waitFor(() => expect(chrome.storage.local.set).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByLabelText('Word separator'), { target: { value: '' } });
  expect(chrome.storage.local.set).toHaveBeenCalledTimes(1);
  view.unmount();
  await act(async () => { resolve(); });
  await waitFor(() => expect(chrome.storage.local.set).toHaveBeenLastCalledWith({
    nameGeneratorOptions: { style: 'adjective-noun', separator: '', casing: 'lowercase', digits: 0 },
  }));
});

describe('Device quick unlock', () => {
  test('shows the enrolled source and disables it only after confirmation', async () => {
    mocks.sendToSW.mockImplementation(async (request: { type: string }) => {
      if (request.type === 'getCloudConnectionStatus')
        return { ok: true, connected: { dropbox: false, gdrive: false } };
      if (request.type === 'getQuickUnlockStatus') return {
        ok: true, enrolled: true, corrupt: false,
        source: { kind: 'cloud', provider: 'dropbox', fileId: 'dbx', label: 'Work.kdbx' },
        credentialId: 'credential', prfInput: 'input',
      };
      return { ok: true };
    });
    render(<Options />);

    expect(await screen.findByText('Work.kdbx')).toBeVisible();
    expect(screen.getByText(/Dropbox vault/i)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Disable device quick unlock' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.sendToSW).not.toHaveBeenCalledWith({ type: 'disableQuickUnlock' });
    fireEvent.click(screen.getByRole('button', { name: 'Disable device quick unlock' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));

    await screen.findByRole('status', { name: /device quick unlock disabled/i });
    expect(mocks.sendToSW.mock.calls.some(([request]) => request.type === 'disableQuickUnlock')).toBe(true);
  });

  test('disconnecting a matching cloud provider confirms and removes its enrollment', async () => {
    mocks.sendToSW.mockImplementation(async (request: { type: string }) => {
      if (request.type === 'getCloudConnectionStatus')
        return { ok: true, connected: { dropbox: true, gdrive: false } };
      if (request.type === 'getQuickUnlockStatus') return {
        ok: true, enrolled: true, corrupt: false,
        source: { kind: 'cloud', provider: 'dropbox', fileId: 'dbx', label: 'Work.kdbx' },
        credentialId: 'credential', prfInput: 'input',
      };
      return { ok: true };
    });
    render(<Options />);
    await screen.findByText('Work.kdbx');

    fireEvent.click(within(accountRow('Dropbox')).getByRole('button', { name: 'Sign out' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Sign out of Dropbox?' });
    expect(dialog).toHaveAccessibleDescription(/quick unlock.*Work.kdbx/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));

    await waitFor(() => expect(mocks.sendToSW.mock.calls.some(([request]) =>
      request.type === 'disconnectCloud' && request.removeQuickUnlock === true)).toBe(true));
  });
});

function accountRow(label: string): HTMLElement {
  return screen.getByText(label).closest<HTMLElement>('.account-row')!;
}

describe('Connected accounts', () => {
  test('shows persisted connections and disables sign out for disconnected providers', async () => {
    render(<Options />);

    await screen.findByLabelText('Dropbox connected');
    const rows = ['Dropbox', 'Google Drive'].map(accountRow);
    expect(within(rows[0]).getByRole('button', { name: 'Sign out' })).toBeEnabled();
    expect(within(rows[1]).getByRole('button', { name: 'Sign out' })).toBeDisabled();
    expect(within(rows[1]).getByRole('button', { name: 'Connect' })).toBeEnabled();
  });

  test('shows a success indicator and disables sign out after disconnecting', async () => {
    render(<Options />);
    await screen.findByLabelText('Dropbox connected');
    const dropboxRow = accountRow('Dropbox');

    fireEvent.click(within(dropboxRow).getByRole('button', { name: 'Sign out' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.sendToSW).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'disconnectCloud' }));
    fireEvent.click(within(dropboxRow).getByRole('button', { name: 'Sign out' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign out' }));

    expect(await within(dropboxRow).findByRole('status')).toHaveTextContent('Signed out');
    expect(within(dropboxRow).getByRole('button', { name: 'Sign out' })).toBeDisabled();
    expect(within(dropboxRow).getByRole('button', { name: 'Connect' })).toBeEnabled();
  });

  test('replaces Connect with the Connected pill after connecting', async () => {
    render(<Options />);
    await screen.findByLabelText('Dropbox connected');
    const gdriveRow = accountRow('Google Drive');

    fireEvent.click(within(gdriveRow).getByRole('button', { name: 'Connect' }));

    expect(await within(gdriveRow).findByLabelText('Google Drive connected')).toHaveTextContent('Connected');
    expect(within(gdriveRow).getByRole('button', { name: 'Sign out' })).toBeEnabled();
  });
});
