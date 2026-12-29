import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Trash2, type LucideIcon } from 'lucide-react';

type Confirmation = {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  icon?: LucideIcon;
  discard?: { label: string; onClick: () => void };
};

export function ItemName({ children }: { children: string }) {
  return <bdi className="font-semibold" style={{ color: 'var(--text)' }}>“{children}”</bdi>;
}

const dangerStyle = { color: 'var(--danger-text)', background: 'var(--danger-tint)' };

function ConfirmationDialog({ title, description, confirmLabel, onConfirm, icon: Icon = Trash2, discard, dismiss }:
  Confirmation & { dismiss: () => void }) {
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    // The first focusable button is always Cancel, including for keyboard activation.
    dialog.showModal();
    return () => dialog.close();
  }, []);

  function choose(action: () => void) {
    ref.current?.close();
    dismiss();
    action();
  }

  return (
    <dialog ref={ref} role="alertdialog" aria-modal="true" aria-labelledby={id} aria-describedby={`${id}-description`}
      onCancel={dismiss} className="card m-auto! w-[calc(100%-2rem)] max-w-sm max-h-[calc(100dvh-1rem)] p-4 backdrop:bg-black/48"
      style={{ color: 'var(--text)' }}>
      <div className="flex items-start gap-3">
        <span className="rounded-lg p-2" style={discard
          ? { color: 'var(--btn-text)', background: 'var(--btn-bg)' } : dangerStyle}>
          <Icon size={18} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 id={id} className="text-base font-semibold">{title}</h2>
          <p id={`${id}-description`} className="mt-1 text-sm wrap-anywhere" style={{ color: 'var(--text-muted)' }}>
            {description}
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2 pt-3 max-[23rem]:[&>button]:px-2 max-[21rem]:flex-col"
        style={{ borderTop: '1px solid var(--border)' }}>
        <button type="button" className="btn" onClick={dismiss}>Cancel</button>
        {discard && <button type="button" className="btn" style={dangerStyle}
          onClick={() => choose(discard.onClick)}>{discard.label}</button>}
        <button type="button" className={discard ? 'btn-primary' : 'btn'} style={discard ? undefined : dangerStyle}
          onClick={() => choose(onConfirm)}>{confirmLabel}</button>
      </div>
    </dialog>
  );
}

// Scope the pending action to its owner. Switching entries or locking drops it on unmount.
export function useConfirmation() {
  const [pending, setPending] = useState<Confirmation | null>(null);
  return {
    ask: (request: Confirmation) => setPending(current => current ?? request),
    dialog: pending && <ConfirmationDialog {...pending} dismiss={() => setPending(null)} />,
  };
}
