import { renderHook, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import { clipboardProgress, useClipboardTimer } from './useClipboardTimer';
import { sendToSW } from './messages';

vi.mock('./clipboard', () => ({ copyWithClear: vi.fn() }));
vi.mock('./messages', () => ({ sendToSW: vi.fn().mockResolvedValue({ ok: true }) }));

const writeTextMock = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  vi.stubGlobal('navigator', {
    clipboard: { writeText: writeTextMock, readText: vi.fn().mockResolvedValue('') },
  });
  vi.useFakeTimers();
  writeTextMock.mockClear();
  vi.mocked(sendToSW).mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('starts with null state', () => {
  const { result } = renderHook(() => useClipboardTimer(30));
  expect(result.current.state).toBeNull();
});

test('sets state with the start time and duration immediately on copy', () => {
  const { result } = renderHook(() => useClipboardTimer(30));
  act(() => { result.current.copy('secret', 'Password'); });
  expect(result.current.state).toMatchObject({ label: 'Password', startedAt: Date.now(), durationMs: 30_000 });
  expect(clipboardProgress(result.current.state!, Date.now())).toBe(1);
});

test('state stays fixed while counting down', () => {
  const { result } = renderHook(() => useClipboardTimer(10));
  act(() => { result.current.copy('secret', 'Password'); });
  const started = result.current.state;
  act(() => { vi.advanceTimersByTime(5000); });
  expect(result.current.state).toBe(started);
  expect(clipboardProgress(result.current.state!, Date.now())).toBeCloseTo(0.5, 5);
});

test('state becomes null after full duration', () => {
  const { result } = renderHook(() => useClipboardTimer(10));
  act(() => { result.current.copy('secret', 'Password'); });
  act(() => { vi.advanceTimersByTime(9_999); });
  expect(result.current.state).not.toBeNull();
  act(() => { vi.advanceTimersByTime(1); });
  expect(result.current.state).toBeNull();
});

test('countdown does not re-render the owner while running', () => {
  let renders = 0;
  const { result } = renderHook(() => { renders++; return useClipboardTimer(30); });
  act(() => { result.current.copy('secret', 'Password'); });
  const afterCopy = renders;
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(renders).toBe(afterCopy);
  act(() => { vi.advanceTimersByTime(20_100); });
  expect(result.current.state).toBeNull();
  expect(renders).toBe(afterCopy + 1);
});

test('clipboardProgress is clamped to [0, 1]', () => {
  const state = { id: 1, label: 'Password', startedAt: 1_000, durationMs: 10_000 };
  expect(clipboardProgress(state, 1_000)).toBe(1);
  expect(clipboardProgress(state, 500)).toBe(1);
  expect(clipboardProgress(state, 6_000)).toBe(0.5);
  expect(clipboardProgress(state, 11_000)).toBe(0);
  expect(clipboardProgress(state, 50_000)).toBe(0);
});

test('does not show bar when clearSecs is 0', () => {
  const { result } = renderHook(() => useClipboardTimer(0));
  act(() => { result.current.copy('secret', 'Password'); });
  expect(result.current.state).toBeNull();
});

test('re-copy restarts with a new id, label and full duration', () => {
  const { result } = renderHook(() => useClipboardTimer(30));
  act(() => { result.current.copy('pass', 'Password'); });
  const first = result.current.state!;
  act(() => { vi.advanceTimersByTime(15_000); });
  act(() => { result.current.copy('user', 'Username'); });
  const second = result.current.state!;
  expect(second).toMatchObject({ label: 'Username', startedAt: Date.now(), durationMs: 30_000 });
  expect(second.id).not.toBe(first.id);
  expect(clipboardProgress(second, Date.now())).toBe(1);
  // The first copy's expiry no longer applies.
  act(() => { vi.advanceTimersByTime(15_000); });
  expect(result.current.state).toBe(second);
  act(() => { vi.advanceTimersByTime(15_000); });
  expect(result.current.state).toBeNull();
});

test('cancel sets state to null', () => {
  const { result } = renderHook(() => useClipboardTimer(30));
  act(() => { result.current.copy('pass', 'Password'); });
  act(() => { result.current.cancel(); });
  expect(result.current.state).toBeNull();
});

test('cancel writes empty string to clipboard', () => {
  const { result } = renderHook(() => useClipboardTimer(30));
  act(() => { result.current.copy('pass', 'Password'); });
  act(() => { result.current.cancel(); });
  expect(writeTextMock).toHaveBeenCalledWith('');
});

test('cancel also cancels the background clear', () => {
  const { result } = renderHook(() => useClipboardTimer(30));
  act(() => { result.current.copy('pass', 'Password'); });
  act(() => { result.current.cancel(); });
  expect(sendToSW).toHaveBeenCalledWith({ type: 'cancelClipboardClear' });
});
