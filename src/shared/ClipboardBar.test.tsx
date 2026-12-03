import { act, render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ClipboardBar } from './ClipboardBar';
import type { ClipboardTimerState } from './useClipboardTimer';

const NOW = 1_000_000;
function timer(label: string, elapsedMs = 0, durationMs = 10_000, id = 1): ClipboardTimerState {
  return { id, label, startedAt: Date.now() - elapsedMs, durationMs };
}
function fillWidth(container: HTMLElement) {
  return (container.querySelector('[data-testid="clipboard-bar-fill"]') as HTMLElement).style.width;
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

test('shows "{label} copied" text', () => {
  render(<ClipboardBar state={timer('Password', 3_000)} onCancel={vi.fn()} />);
  expect(screen.getByText('Password copied')).toBeInTheDocument();
});

test('fill div width reflects remaining time', () => {
  const { container } = render(<ClipboardBar state={timer('Password', 4_000)} onCancel={vi.fn()} />);
  expect(fillWidth(container)).toBe('60%');
});

test('fill counts down locally from 100% to about 50% at half the duration', () => {
  const { container } = render(<ClipboardBar state={timer('Password')} onCancel={vi.fn()} />);
  expect(fillWidth(container)).toBe('100%');
  act(() => { vi.advanceTimersByTime(5_000); });
  expect(parseFloat(fillWidth(container))).toBeCloseTo(50, 0);
});

test('a new copy (new state) restarts the fill at 100%', () => {
  const { container, rerender } = render(<ClipboardBar state={timer('Password')} onCancel={vi.fn()} />);
  act(() => { vi.advanceTimersByTime(5_000); });
  rerender(<ClipboardBar state={timer('Username', 0, 10_000, 2)} onCancel={vi.fn()} />);
  expect(fillWidth(container)).toBe('100%');
  expect(screen.getByText('Username copied')).toBeInTheDocument();
});

test('cancel button calls onCancel', () => {
  const onCancel = vi.fn();
  render(<ClipboardBar state={timer('Password', 5_000)} onCancel={onCancel} />);
  fireEvent.click(screen.getByRole('button', { name: /cancel clipboard clear/i }));
  expect(onCancel).toHaveBeenCalledOnce();
});

test('shows custom field label', () => {
  render(<ClipboardBar state={timer('API Key', 7_000)} onCancel={vi.fn()} />);
  expect(screen.getByText('API Key copied')).toBeInTheDocument();
});
