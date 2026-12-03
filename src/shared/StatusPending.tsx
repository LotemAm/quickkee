import { ShieldCheck } from 'lucide-react';

/** Shown until the worker reports whether the vault is locked. Does no I/O. */
export function StatusPending() {
  return (
    <div className="p-4" aria-busy="true" data-testid="status-pending">
      <div className="card">
        <div className="app-title justify-center text-base">
          <ShieldCheck size={20} className="app-logo" /> QuickKee
        </div>
      </div>
    </div>
  );
}
