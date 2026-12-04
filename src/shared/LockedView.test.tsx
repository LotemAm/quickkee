import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { LockedView } from './LockedView';

const mocks = vi.hoisted(() => ({ factory: vi.fn() }));
vi.mock('./UnlockScreen', () => {
  mocks.factory();
  return {
    UnlockScreen: ({ onUnlocked }: { onUnlocked: (notice?: string) => void }) =>
      <button onClick={() => onUnlocked('welcome back')}>Mock unlock</button>,
  };
});

test('shows the neutral status shell until the unlock screen loads, then the unlock screen with its props', async () => {
  const onUnlocked = vi.fn();
  render(<LockedView onUnlocked={onUnlocked} />);
  expect(screen.getByTestId('status-pending')).toBeInTheDocument();

  fireEvent.click(await screen.findByRole('button', { name: 'Mock unlock' }));
  expect(screen.queryByTestId('status-pending')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(onUnlocked).toHaveBeenCalledExactlyOnceWith('welcome back');
  expect(mocks.factory).toHaveBeenCalledOnce();
});

test('renders the already loaded unlock screen in its first frame', () => {
  render(<LockedView onUnlocked={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Mock unlock' })).toBeInTheDocument();
  expect(screen.queryByTestId('status-pending')).not.toBeInTheDocument();
});
