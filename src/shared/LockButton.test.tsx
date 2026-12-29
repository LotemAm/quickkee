import { act, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { LockButton } from './LockButton';
import { sendToSW, type Request } from './messages';

vi.mock('./messages', () => ({ sendToSW: vi.fn() }));

const sent = () => vi.mocked(sendToSW).mock.calls.map(([req]) => req.type);
const saveFails = async () => ({ ok: false, error: 'saveFailed' });

function start(dirty = true, save: () => Promise<unknown> = async () => ({ ok: true })) {
  vi.mocked(sendToSW).mockReset().mockImplementation(async (req: Request) =>
    (req.type === 'save' ? await save() : { ok: true }) as never);
  const refresh = vi.fn(async () => {});
  const { unmount } = render(<LockButton dirty={dirty} refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Lock database' }));
  return { refresh, unmount };
}

function choose(name: string) {
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name }));
}

test('locks immediately when clean', async () => {
  const { refresh } = start(false);
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(sent()).toEqual(['lock']);
});

test('canceling the save prompt leaves unsaved changes open', () => {
  start();
  expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(/discard/);
  choose('Cancel');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(sent()).toEqual([]);
});

test.each([
  ['Discard & lock', ['lock']],
  ['Save & lock', ['save', 'lock']],
] as const)('%s requires an explicit choice', async (action, expected) => {
  const { refresh } = start();
  expect(sent()).toEqual([]);
  await act(async () => choose(action));
  expect(sent()).toEqual(expected);
  expect(refresh).toHaveBeenCalledOnce();
});

test.each(['Cancel', 'Discard & lock'])('a failed save warns before discarding, then respects %s', async action => {
  start(true, saveFails);
  await act(async () => choose('Save & lock'));
  expect(sent()).toEqual(['save']);
  expect(screen.getByRole('alertdialog', { name: 'Save failed' })).toHaveAccessibleDescription(/discard/);
  await act(async () => choose(action));
  expect(sent()).toEqual(action === 'Cancel' ? ['save'] : ['save', 'lock']);
});

test('keeps the vault open when the save request rejects', async () => {
  start(true, () => Promise.reject(new Error('service worker unavailable')));
  await act(async () => choose('Save & lock'));
  choose('Cancel');
  expect(sent()).toEqual(['save']);
});

test('a delayed save cannot lock a replacement session', async () => {
  let finish!: () => void;
  const { unmount } = start(true, () => new Promise(resolve => { finish = () => resolve({ ok: true }); }));
  choose('Save & lock');
  unmount();
  await act(async () => finish());
  expect(sent()).toEqual(['save']);
});
