import { act, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { LazyLoadAlert, lazyComponent, type LazyComponent } from './lazyComponent';

function Hello({ name }: { name: string }) {
  return <p>hello {name}</p>;
}

function Host({ view }: { view: LazyComponent<{ name: string }> }) {
  const Loaded = view.useComponent();
  return Loaded ? <Loaded name="vault" /> : <p>current view</p>;
}

afterEach(() => { vi.useRealTimers(); });

test('keeps the current view until the chunk loads, then renders the component with its props', async () => {
  let resolve!: (module: { Hello: typeof Hello }) => void;
  const view = lazyComponent(() => new Promise<{ Hello: typeof Hello }>(r => { resolve = r; }), 'Hello');
  render(<Host view={view} />);
  expect(screen.getByText('current view')).toBeInTheDocument();

  const ready = view.preload();
  await act(async () => { resolve({ Hello }); expect(await ready).toBe(true); });
  expect(screen.getByText('hello vault')).toBeInTheDocument();
  expect(screen.queryByText('current view')).not.toBeInTheDocument();
});

test('renders a component preloaded earlier in its first frame', async () => {
  const view = lazyComponent(async () => ({ Hello }), 'Hello');
  expect(await view.preload()).toBe(true);

  render(<Host view={view} />);
  expect(screen.getByText('hello vault')).toBeInTheDocument();
});

test('preload() fetches once while in flight and after success', async () => {
  const load = vi.fn(async () => ({ Hello }));
  const view = lazyComponent(load, 'Hello');

  const first = view.preload();
  expect(view.preload()).toBe(first);
  await first;
  await view.preload();
  expect(load).toHaveBeenCalledOnce();
});

test('a failed load resolves false, shows the alert, and a later preload() retries', async () => {
  const load = vi.fn<() => Promise<{ Hello: typeof Hello }>>()
    .mockRejectedValueOnce(new Error('chunk gone'))
    .mockResolvedValueOnce({ Hello });
  const view = lazyComponent(load, 'Hello');
  render(<><LazyLoadAlert /><Host view={view} /></>);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  await act(async () => { expect(await view.preload()).toBe(false); });
  expect(screen.getByRole('alert')).toHaveTextContent('This view could not be loaded. Close and reopen QuickKee.');
  expect(screen.getByText('current view')).toBeInTheDocument();

  await act(async () => { expect(await view.preload()).toBe(true); });
  expect(load).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByText('hello vault')).toBeInTheDocument();
});

test('preloadWhenIdle() waits for idle time and can be cancelled', () => {
  vi.useFakeTimers();
  const load = vi.fn(async () => ({ Hello }));
  const view = lazyComponent(load, 'Hello');

  const cancel = view.preloadWhenIdle();
  expect(load).not.toHaveBeenCalled();
  cancel();
  vi.advanceTimersByTime(1000);
  expect(load).not.toHaveBeenCalled();

  view.preloadWhenIdle();
  vi.advanceTimersByTime(1000);
  expect(load).toHaveBeenCalledOnce();
});
