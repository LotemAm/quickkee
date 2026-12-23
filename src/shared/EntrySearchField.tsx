import { useRef } from 'react';
import { Search, X } from 'lucide-react';

export function EntrySearchField({ value, onChange, placeholder, label = 'Search all entries', className }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label?: string;
  className: string;
}) {
  const input = useRef<HTMLInputElement>(null);

  return (
    <div className={`relative ${className}`}>
      <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
      <input ref={input} className={value ? 'input px-9' : 'input pl-9'} placeholder={placeholder}
        aria-label={label} value={value} onChange={e => onChange(e.target.value)} />
      {value && (
        <button type="button" className="icon-btn absolute right-1 top-1/2 -translate-y-1/2"
          aria-label="Clear search" title="Clear search"
          onClick={() => {
            onChange('');
            input.current?.focus();
          }}>
          <X size={15} />
        </button>
      )}
    </div>
  );
}
