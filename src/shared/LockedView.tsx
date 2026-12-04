import { useEffect } from 'react';
import { lazyComponent, LazyLoadAlert } from './lazyComponent';
import { StatusPending } from './StatusPending';

const UnlockScreen = lazyComponent(() => import('./UnlockScreen'), 'UnlockScreen');

/**
 * Call at page load, in parallel with the status request, so the unlock chunk is usually ready by the
 * time the worker reports a locked vault.
 */
export function preloadLockedView() {
  void UnlockScreen.preload();
}

/**
 * The unlock screen, loaded on demand. Until its chunk is ready this keeps showing the same neutral status
 * shell the page shows while the status is unknown, so a locked open never shows a blank or extra frame.
 */
export function LockedView({ onUnlocked }: { onUnlocked: (notice?: string) => void }) {
  const Unlock = UnlockScreen.useComponent();
  // Covers pages that did not preload, and retries a failed preload.
  useEffect(() => { if (!Unlock) void UnlockScreen.preload(); }, [Unlock]);
  return <>
    <LazyLoadAlert />
    {Unlock ? <Unlock onUnlocked={onUnlocked} /> : <StatusPending />}
  </>;
}
