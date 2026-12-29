import { useEffect, useState } from 'react';
import { ArrowLeft, ChevronDown, Copy, Eye, EyeOff, History, RotateCcw } from 'lucide-react';
import type { EntryHistory, HistoryField } from '../../shared/entry';
import { sendToSW } from '../../shared/messages';
import { useSessionLifetime } from '../../shared/useSessionLifetime';
import { useConfirmation } from '../../shared/ConfirmationDialog';

type Version = EntryHistory['versions'][number];
type CopyValue = (value: string, label: string) => void;
type Props = {
  entryId: string;
  pending: boolean;
  copy: CopyValue;
  onRestore: (revision: string, index: number) => Promise<void>;
};

function timestamp(version: Version) {
  return version.modified === null ? 'Unknown date' : new Date(version.modified).toLocaleString();
}

function FieldValue({ value, label, secret, copy }: {
  value: string | null; label: string; secret: boolean; copy: CopyValue;
}) {
  const [revealed, setRevealed] = useState(false);
  if (!value) return <span className="text-[var(--text-muted)] italic">{value === null ? 'Not set' : 'Empty'}</span>;
  return <div className="flex min-w-0 items-start gap-1">
    <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] select-text" dir="auto">
      {secret && !revealed ? '••••••••' : value}
    </span>
    {secret && <button className="icon-btn" aria-label={`${revealed ? 'Hide' : 'Show'} ${label}`}
      onClick={() => setRevealed(show => !show)}>
      {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
    </button>}
    <button className="icon-btn" aria-label={`Copy ${label}`} onClick={() => copy(value, label)}>
      <Copy size={14} />
    </button>
  </div>;
}

function VersionPreview({ entryId, pending, copy, onRestore, history, version, initialCompare, back, refresh }: Props & {
  history: EntryHistory; version: Version; initialCompare: boolean; back: () => void; refresh: () => void;
}) {
  const [compare, setCompare] = useState(initialCompare);
  const [compareIndex, setCompareIndex] = useState<number>();
  const [rows, setRows] = useState<HistoryField[]>();
  const [error, setError] = useState('');
  const captureLifetime = useSessionLifetime();
  const { ask, dialog } = useConfirmation();
  const { revision } = history;
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const result = await sendToSW({ type: 'getEntryHistoryVersion', entryId, revision, index: version.index, compareIndex });
        if (cancelled) return;
        if (!result.ok) throw new Error(result.error);
        setRows(result.rows);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load this version.');
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [entryId, revision, version.index, compareIndex]);

  async function restore() {
    const alive = captureLifetime();
    if (pending || !alive()) return;
    try { await onRestore(revision, version.index); }
    catch (e) { if (alive()) setError(e instanceof Error ? e.message : 'Could not restore this version.'); }
  }

  const visible = rows?.filter(row => compare ? row.changed : row.previous !== null);
  const target = compareIndex === undefined ? 'Current' : `Version ${compareIndex + 1}`;
  return <div className="space-y-3 p-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <button className="btn-xs" onClick={back}><ArrowLeft size={14} /> All versions</button>
      <div className="segmented" role="group" aria-label="History display">
        <button className="segmented-item" aria-pressed={!compare} onClick={() => setCompare(false)}>View</button>
        <button className="segmented-item" aria-pressed={compare} onClick={() => setCompare(true)}>Compare</button>
      </div>
    </div>
    <div className="font-semibold">{timestamp(version)}</div>
    {compare && <label className="block text-xs">Compare with
      <select className="input mt-1 w-full" value={compareIndex ?? ''} onChange={ev => {
        setRows(undefined);
        setCompareIndex(ev.target.value === '' ? undefined : Number(ev.target.value));
      }}>
        <option value="">Current version</option>
        {history.versions.filter(item => item.index !== version.index).map(item =>
          <option key={item.index} value={item.index}>Version {item.index + 1} · {timestamp(item)}</option>)}
      </select>
    </label>}
    {error ? <div role="alert" className="alert-error">{error} <button className="btn-xs" onClick={refresh}>Refresh history</button></div>
      : !visible ? <p role="status">Loading version…</p> : <>
        <div key={`${compare}-${target}`} className="divide-y divide-[var(--border)]">
          {visible.map((row, index) => <div key={index} className="py-2 [overflow-wrap:anywhere]">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-1 font-semibold">
              {row.label}
              {compare && <span className="text-xs text-[var(--primary-text)]">
                {row.previous === null && row.current !== null ? 'Added' : row.current === null && row.previous !== null ? 'Removed' : 'Changed'}
              </span>}
            </div>
            {compare && <div className="text-xs text-[var(--text-muted)]">Selected</div>}
            <FieldValue value={row.previous} label={`historical ${row.label}`} secret={row.secret} copy={copy} />
            {compare && <>
              <div className="mt-1 text-xs text-[var(--text-muted)]">{target}</div>
              <FieldValue value={row.current} label={`${target} ${row.label}`} secret={row.secret} copy={copy} />
            </>}
          </div>)}
          {!visible.length && <p>No differences.</p>}
        </div>
        {pending && <p className="text-xs text-[var(--text-muted)]">Apply or discard pending edits before restoring.</p>}
        <button className="btn-xs disabled:opacity-50" disabled={pending} onClick={() => ask({
          title: 'Restore this version?', icon: RotateCcw, confirmLabel: 'Restore',
          description: <>The version from {timestamp(version)} will replace the current fields, authenticator and attachments.
            The group stays the same. Save the vault to keep this change.</>,
          onConfirm: restore,
        })}>
          <RotateCcw size={14} /> Restore this version
        </button>
        {dialog}
      </>}
  </div>;
}

export function EntryHistoryPanel(props: Props) {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState<number>();
  const [history, setHistory] = useState<EntryHistory>();
  const [preview, setPreview] = useState<{ version: Version; compare: boolean }>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const { entryId } = props;
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        if (!open) {
          const result = await sendToSW({ type: 'getEntryHistoryCount', entryId });
          if (!cancelled && result.ok) setCount(result.count);
          return;
        }
        const result = await sendToSW({ type: 'getEntryHistory', entryId });
        if (cancelled) return;
        if (!result.ok) throw new Error(result.error);
        setHistory(result.history);
        setCount(result.history.versions.length);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load history.');
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [entryId, attempt, open]);

  function refresh() {
    setPreview(undefined);
    setHistory(undefined);
    setError('');
    setAttempt(value => value + 1);
  }

  return <section data-entry-history className="mb-3 overflow-hidden rounded-lg border border-[var(--border)]">
    <button className="flex w-full items-center gap-2 bg-[var(--bg)] px-3 py-2.5 text-sm font-semibold hover:bg-[var(--btn-bg)]"
      aria-expanded={open} onClick={() => { setOpen(!open); setPreview(undefined); setError(''); setHistory(undefined); }}>
      <History size={15} aria-hidden="true" />
      {count === undefined ? 'History' : `History (${count})`}
      <ChevronDown size={15} className={`ml-auto transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} />
    </button>
    {open && <div className="border-t border-[var(--border)]">
      {error ? <p role="alert" className="alert-error">{error} <button className="btn-xs" onClick={refresh}>Retry</button></p>
        : !history ? <p className="p-3 text-sm" role="status">Loading history…</p>
        : preview ? <VersionPreview {...props} history={history} version={preview.version} initialCompare={preview.compare}
          back={() => setPreview(undefined)} refresh={refresh} />
        : history.versions.length === 0 ? <p className="p-3 text-sm text-[var(--text-muted)]">No previous versions.</p>
        : <ol className="divide-y divide-[var(--border)]">
          {history.versions.map(version => <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5" key={version.index}>
            <div className="min-w-0 flex-1 basis-36">
              <div className="text-sm font-medium">{timestamp(version)}</div>
              <div className="text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">
                {version.changes.length ? version.changes.join(', ') + ' changed' : 'No field changes'}
              </div>
            </div>
            <div className="flex gap-1">
              <button className="btn-xs" onClick={() => setPreview({ version, compare: false })}>View</button>
              <button className="btn-xs" onClick={() => setPreview({ version, compare: true })}>Compare</button>
            </div>
          </li>)}
        </ol>}
    </div>}
  </section>;
}
