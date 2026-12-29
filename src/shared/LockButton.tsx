import { useState } from 'react';
import { Lock, Save, TriangleAlert } from 'lucide-react';
import { useConfirmation } from './ConfirmationDialog';
import { sendToSW } from './messages';
import { useSessionLifetime } from './useSessionLifetime';

export function LockButton({ dirty, refresh }: { dirty: boolean; refresh: () => Promise<void> }) {
  const { ask, dialog } = useConfirmation();
  const captureLifetime = useSessionLifetime();
  const [busy, setBusy] = useState(false);

  async function lock(saveFirst = false) {
    const alive = captureLifetime();
    if (!alive() || busy) return;
    setBusy(true);
    try {
      if (saveFirst) {
        const saved = await sendToSW({ type: 'save' }).then(result => result.ok, () => false);
        if (!alive()) return;
        if (!saved) {
          ask({
            title: 'Save failed', icon: TriangleAlert, confirmLabel: 'Discard & lock',
            description: 'Locking now will discard your unsaved changes. Cancel to keep the vault open and try saving again.',
            onConfirm: () => lock(),
          });
          return;
        }
      }
      await sendToSW({ type: 'lock' });
      if (alive()) await refresh();
    } finally { if (alive()) setBusy(false); }
  }

  function requestLock() {
    if (!dirty) return lock();
    ask({
      title: 'Save before locking?', icon: Save,
      description: 'Locking without saving will discard your changes.',
      confirmLabel: 'Save & lock', onConfirm: () => lock(true),
      discard: { label: 'Discard & lock', onClick: () => lock() },
    });
  }

  return <>
    <button className="icon-btn" aria-label="Lock database" title="Lock database" disabled={busy} onClick={requestLock}>
      <Lock size={16} />
    </button>
    {dialog}
  </>;
}
