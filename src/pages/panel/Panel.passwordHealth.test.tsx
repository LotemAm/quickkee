import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { TreeNode } from '../../shared/entry';
import { SYNC_PROBLEM_TEXT } from '../../shared/syncProblem';

const mocks = vi.hoisted(() => ({
  sendToSW: vi.fn(),
  refresh: vi.fn(),
  dirty: false,
  editorFactory: vi.fn(),
  healthFactory: vi.fn(),
}));

vi.mock('../../shared/useStatus', () => ({
  useStatus: () => ({ locked: false, known: true, sessionKey: 'fixture:1', dirty: mocks.dirty, refresh: mocks.refresh }),
}));
vi.mock('../../shared/messages', () => ({ sendToSW: mocks.sendToSW }));
vi.mock('../../shared/settings', () => ({
  loadSettings: vi.fn().mockResolvedValue({
    clipboardClearSeconds: 30,
    pwgen: { length: 20, lower: true, upper: true, digits: true, symbols: true },
    theme: 'system',
  }),
}));
vi.mock('../../shared/theme', () => ({ applyTheme: vi.fn() }));
vi.mock('../../shared/openEntry', () => ({
  consumeOpenEntry: vi.fn().mockResolvedValue(null),
  watchOpenEntry: vi.fn().mockReturnValue(() => {}),
}));
vi.mock('./PasswordHealthCenter', () => {
  mocks.healthFactory();
  return {
    PasswordHealthCenter: ({ onOpenEntry }: { onOpenEntry: (id: string) => Promise<boolean> }) => (
      <button onClick={() => void onOpenEntry('entry-1')}>Open health fixture</button>
    ),
  };
});
vi.mock('./EntryEditor', () => {
  mocks.editorFactory();
  return {
    EntryEditor: ({ entryId, groupId }: { entryId: string | null; groupId?: string }) => (
      <div>Editor {entryId} in {groupId}</div>
    ),
  };
});
vi.mock('./PanelActionsMenu', () => ({ PanelActionsMenu: () => null }));
vi.mock('./TotpImportDialog', () => ({ TotpImportDialog: () => null }));

import { Panel } from './Panel';

const tree: TreeNode = {
  groupId: 'root', name: 'Root', entries: [],
  children: [{
    groupId: 'sites', name: 'Sites', children: [], entries: [{
      id: 'entry-1', title: 'Fixture login', username: 'alice', url: 'https://example.test',
      expired: false, isCard: false, hasTotp: false, totpPeriod: null, hasAttachments: false,
    }],
  }],
};

beforeEach(() => {
  mocks.dirty = false;
  mocks.sendToSW.mockReset();
  mocks.sendToSW.mockImplementation((request: { type: string }) => {
    if (request.type === 'getTree') return Promise.resolve({ ok: true, tree });
    return Promise.resolve({ ok: true });
  });
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path } });
});

afterEach(() => vi.unstubAllGlobals());

// First test in this file, so no earlier test has loaded the lazy views.
test('loads the editor when idle and the health view on demand, keeping the vault list until it renders', async () => {
  const idle: (() => void)[] = [];
  vi.stubGlobal('requestIdleCallback', (run: () => void) => idle.push(run));
  vi.stubGlobal('cancelIdleCallback', vi.fn());
  // Unmounted here, while the idle stubs still exist (afterEach removes them before cleanup).
  const { unmount } = render(<Panel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Sites' }));
  const row = await screen.findByRole('button', { name: /Fixture login/ });
  expect(idle).toHaveLength(1);
  expect(mocks.editorFactory).not.toHaveBeenCalled();
  expect(mocks.healthFactory).not.toHaveBeenCalled();

  await act(async () => { idle[0](); });
  expect(mocks.editorFactory).toHaveBeenCalledOnce();
  fireEvent.click(row);
  expect(await screen.findByText('Editor entry-1 in sites')).toBeInTheDocument();

  // Record every DOM change: no frame may show neither the vault list nor the health view.
  const blankFrames: string[] = [];
  const observer = new MutationObserver(() => {
    const text = document.body.textContent ?? '';
    if (!text.includes('Fixture login') && !text.includes('Open health fixture')) blankFrames.push(text);
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  fireEvent.click(screen.getByRole('button', { name: 'Health view' }));
  expect(screen.getByRole('button', { name: /Fixture login/ })).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Open health fixture' })).toBeInTheDocument();
  observer.disconnect();
  expect(blankFrames).toEqual([]);
  expect(mocks.healthFactory).toHaveBeenCalledOnce();
  expect(mocks.editorFactory).toHaveBeenCalledOnce();
  unmount();
});

test('opens a health finding in the existing Vault editor and containing group', async () => {
  render(<Panel />);
  await screen.findByRole('button', { name: 'Sites' });

  fireEvent.click(screen.getByRole('button', { name: 'Health view' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open health fixture' }));

  await waitFor(() => expect(screen.getByText('Editor entry-1 in sites')).toBeTruthy());
  expect(screen.getByRole('button', { name: 'Vault view' }).getAttribute('aria-pressed')).toBe('true');
  expect(mocks.sendToSW.mock.calls.filter(([request]) => request.type === 'getTree')).toHaveLength(2);
});

test('Save waits for refreshed database status and permits retry when changes remain', async () => {
  const status = Promise.withResolvers<void>();
  mocks.refresh.mockReturnValueOnce(status.promise);
  const view = render(<Panel />);
  const save = await screen.findByRole('button', { name: 'Saved' });
  expect(save).toBeDisabled();
  mocks.dirty = true;
  view.rerender(<Panel />);
  expect(save).toBeEnabled();
  mocks.sendToSW.mockRejectedValueOnce(new Error('Save interrupted'));
  fireEvent.click(save);
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
  expect(save).toBeDisabled();
  await act(async () => { status.resolve(); });
  expect(save).toBeEnabled();
  expect(save).toHaveTextContent('Save failed');
  fireEvent.click(save);
  mocks.dirty = false;
  view.rerender(<Panel />);
  await waitFor(() => expect(save).toHaveTextContent('Saved'));
  expect(save).toBeDisabled();
});

test('shows the last successful save time in the Saved button tooltip', async () => {
  mocks.dirty = true;
  const toLocaleString = vi.spyOn(Date.prototype, 'toLocaleString').mockReturnValue('local date and time');
  render(<Panel />);

  const saveButton = await screen.findByRole('button', { name: 'Save *' });
  expect(saveButton.getAttribute('title')).toBeNull();
  fireEvent.click(saveButton);

  await waitFor(() => expect(saveButton.getAttribute('title')).toBe('Last saved: local date and time'));
  toLocaleString.mockRestore();
});

test('a save that cannot reach the cloud file says it is only on this device, for 6 seconds', async () => {
  mocks.dirty = true;
  mocks.sendToSW.mockImplementation((request: { type: string }) => {
    if (request.type === 'getTree') return Promise.resolve({ ok: true, tree });
    if (request.type === 'save') return Promise.resolve({ ok: true, syncProblem: 'remoteMissing' });
    return Promise.resolve({ ok: true });
  });
  render(<Panel />);
  const saveButton = await screen.findByRole('button', { name: 'Save *' });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(saveButton); });
    expect(saveButton.textContent).toContain('Saved on this device only');
    expect(saveButton.getAttribute('title')).toBe(SYNC_PROBLEM_TEXT.remoteMissing);
    act(() => { vi.advanceTimersByTime(5_999); });
    expect(saveButton.textContent).toContain('Saved on this device only');
    act(() => { vi.advanceTimersByTime(1); });
    expect(saveButton.textContent).not.toContain('on this device');
    expect(saveButton.getAttribute('title')).toMatch(/^Last saved: /);
  } finally { vi.useRealTimers(); }
});
