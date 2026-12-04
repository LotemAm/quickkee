import { useSyncExternalStore, type ComponentType } from 'react';

type Listener = () => void;

function createStore() {
  const listeners = new Set<Listener>();
  return {
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify() { for (const listener of listeners) listener(); },
  };
}

// Views whose latest load failed. A chunk usually fails because the extension was updated while this
// page was open, so its old hashed file no longer exists.
const failed = new Set<object>();
const failedStore = createStore();
const anyFailed = () => failed.size > 0;
function setFailed(view: object, value: boolean) {
  if (failed.has(view) === value) return;
  if (value) failed.add(view); else failed.delete(view);
  failedStore.notify();
}

export interface LazyComponent<P> {
  /**
   * Starts the chunk fetch, or reuses the one in flight. Resolves true once the component can render,
   * false if the fetch failed (a later call retries). Never rejects, so it is safe to fire and forget.
   */
  preload(): Promise<boolean>;
  /** Preloads once the page is idle; returns a cancel function for effect cleanup. */
  preloadWhenIdle(): () => void;
  /** The loaded component, or undefined until its chunk is loaded. Re-renders the caller when it loads. */
  useComponent(): ComponentType<P> | undefined;
}

/**
 * A named export loaded with a dynamic `import()`, without `React.lazy`/`<Suspense>`: Suspense shows a
 * fallback for a boundary mounted by a transition and throttles the reveal after a fallback by ~300 ms.
 * Here nothing suspends. Callers keep the current view on screen until `useComponent()` returns the
 * component, and user actions `await preload()` before setting the state that shows it, so the switch
 * happens in one frame.
 */
export function lazyComponent<P extends object, K extends string>(
  load: () => Promise<Record<K, ComponentType<P>>>, name: K,
): LazyComponent<P> {
  const store = createStore();
  const view = {};
  let component: ComponentType<P> | undefined;
  let pending: Promise<boolean> | undefined;
  const getSnapshot = () => component;

  function preload() {
    return pending ??= load().then(module => {
      component = module[name];
      setFailed(view, false);
      store.notify();
      return true;
    }, () => {
      pending = undefined;
      setFailed(view, true);
      return false;
    });
  }

  return {
    preload,
    preloadWhenIdle() {
      const run = () => { void preload(); };
      if (typeof requestIdleCallback === 'function') {
        const id = requestIdleCallback(run);
        return () => cancelIdleCallback(id);
      }
      const id = setTimeout(run, 200);
      return () => clearTimeout(id);
    },
    useComponent() {
      return useSyncExternalStore(store.subscribe, getSnapshot);
    },
  };
}

/** One-line alert while any lazy view of this page failed to load; renders nothing otherwise. */
export function LazyLoadAlert() {
  const show = useSyncExternalStore(failedStore.subscribe, anyFailed);
  if (!show) return null;
  return <p role="alert" className="alert-error m-3">This view could not be loaded. Close and reopen QuickKee.</p>;
}
