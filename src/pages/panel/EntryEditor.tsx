import { useEffect, useRef, useState } from 'react';
import { Copy, Check, Eye, EyeOff, X, Plus, Trash2, RefreshCw, SlidersHorizontal, Paperclip, Download, ChevronDown, QrCode, Loader2, KeyRound, CreditCard } from 'lucide-react';
import { ItemName, useConfirmation } from '../../shared/ConfirmationDialog';
import { sendToSW } from '../../shared/messages';
import { useSessionLifetime } from '../../shared/useSessionLifetime';
import { CARD_FLAG_KEY, CARDHOLDER_NAME_KEY, STANDARD_ENTRY_KEYS, type EntryView, type AttachmentMeta } from '../../shared/entry';
import type { PwGenOpts } from '../../shared/pwgen';
import { useClipboardTimer } from '../../shared/useClipboardTimer';
import { ClipboardBar } from '../../shared/ClipboardBar';
import { PasswordRulesPanel } from '../../shared/PasswordRulesPanel';
import { arrayBufferToBase64, formatBytes } from '../../shared/bytes';
import { downloadAttachment, downloadBlob } from '../../shared/attachments';
import { TotpSetup } from '../../shared/TotpSetup';
import { toOtpUri, type TotpConfig } from '../../background/totp';
import { IconTooltipButton } from '../../shared/IconTooltipButton';
import { scanVisibleTabForTotp } from '../popup/scanVisibleTabForTotp';
import type { GroupOption } from '../../shared/groups';
import { UsernameField } from '../../shared/UsernameField';
import { useNameGenOptions } from '../../shared/namegenSettings';
import { cardExpiryFromMonthInput, endOfCardMonth, toDateTimeInput, toMonthInput } from '../../shared/expiry';
import { EntryHistoryPanel } from './EntryHistoryPanel';

const BLANK_ENTRY: EntryView = {
  id: '', title: '', username: '', url: '', password: '',
  fields: [], expired: false, created: null, expires: null, isCard: false,
  hasTotp: false, totpPeriod: null, attachments: [],
};

type CustomField = { key: string; value: string };
type AppliedEntry = {
  fields: Record<string, string>;
  originalKeys: string[];
  notes: string;
  expires: number | null;
  totp: TotpConfig | null;
};

// Compare the same values we submit, ignoring empty rows, reserved names and field order.
function entryFields(entry: EntryView, isCard: boolean, cardholderName: string, custom: CustomField[]): Record<string, string> {
  const extra = custom.map(({ key, value }) => [key.trim(), value])
    .filter(([key]) => key && key !== CARDHOLDER_NAME_KEY && !STANDARD_ENTRY_KEYS.has(key));
  const name = cardholderName.trim();
  return {
    Title: entry.title, UserName: entry.username, URL: entry.url, Password: entry.password,
    [CARD_FLAG_KEY]: isCard ? '1' : '',
    ...Object.fromEntries(extra),
    ...(name ? { [CARDHOLDER_NAME_KEY]: name } : {}),
  };
}

function sameTotp(a: TotpConfig | null, b: TotpConfig | null) {
  return a === b || (a !== null && b !== null && toOtpUri(a) === toOtpUri(b));
}

// A file replaces the stored attachment by name, even if its size is unchanged.
// A null value removes it. Keep the file itself only until Apply succeeds.
type AttachmentEdits = Map<string, File | null>;

function editedAttachments(original: AttachmentMeta[], edits: AttachmentEdits) {
  const result = original.filter(a => !edits.has(a.name));
  for (const file of edits.values()) {
    if (file) result.push({ name: file.name, size: file.size });
  }
  return result;
}

interface EntryEditorProps {
  entryId: string | null;
  groupId?: string;
  groups: GroupOption[];
  clearSecs: number;
  pwgen: PwGenOpts;
  onChanged: (groupId?: string) => void;
  onCreated?: (entryId: string, groupId?: string) => void;
  onDeleted: () => void;
  onClose: () => void;
}

export function EntryEditor(props: EntryEditorProps) {
  // A selection owns every field, reveal state and async continuation below it.
  const key = props.entryId === null ? `create:${props.groupId ?? ''}` : `entry:${props.entryId}`;
  const [restoreCount, setRestoreCount] = useState(0);
  return <SelectedEntryEditor key={`${key}:${restoreCount}`} {...props} onRestored={() => setRestoreCount(n => n + 1)} />;
}

function SelectedEntryEditor({ entryId, groupId, groups, clearSecs, pwgen, onChanged, onCreated, onDeleted, onClose, onRestored }: EntryEditorProps & { onRestored: () => void }) {
  const captureLifetime = useSessionLifetime();
  const namegen = useNameGenOptions();
  const [e, setE] = useState<EntryView | null>(entryId === null ? BLANK_ENTRY : null);
  const [loadError, setLoadError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [showPass, setShowPass] = useState(false);
  const [showCardNumber, setShowCardNumber] = useState(false);
  const [expires, setExpires] = useState<number | null>(null);
  const [applied, setApplied] = useState<AppliedEntry | null>(null);
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [notes, setNotes] = useState('');
  const [custom, setCustom] = useState<CustomField[]>([]);
  const { ask, dialog } = useConfirmation();
  const [deleteError, setDeleteError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [opts, setOpts] = useState<PwGenOpts>(pwgen);
  const [showRules, setShowRules] = useState(false);
  const [isCard, setIsCard] = useState(false);
  const [cardholderName, setCardholderName] = useState('');
  const [attachmentEdits, setAttachmentEdits] = useState<AttachmentEdits>(() => new Map());
  const [attachError, setAttachError] = useState('');
  const [initialTotp, setInitialTotp] = useState<TotpConfig | null>(null);
  const [totp, setTotp] = useState<TotpConfig | null>(null);
  const [totpError, setTotpError] = useState('');
  const [scanningTotp, setScanningTotp] = useState(false);
  const [scanTotpError, setScanTotpError] = useState('');
  const [group, setGroup] = useState({ applied: groupId ?? '', selected: groupId ?? '' });
  const selectedGroupId = group.selected;
  const scanVersionRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addAttachmentRef = useRef<HTMLButtonElement>(null);
  const addFieldRef = useRef<HTMLButtonElement>(null);
  const noClass = !opts.lower && !opts.upper && !opts.digits && !opts.symbols;
  const { copy, state: clipState, cancel } = useClipboardTimer(clearSecs);
  useEffect(() => {
    const id = groupId ?? '';
    // A tree refresh confirming a move must not overwrite a newer group selection.
    setGroup(current => current.applied === id ? current : { applied: id, selected: id });
  }, [groupId]);
  useEffect(() => {
    if (entryId === null) return;
    const isAlive = captureLifetime();
    let cancelled = false;
    setLoadError('');
    void (async () => {
      try {
        const [entryResult, totpResult, notesResult] = await Promise.all([
          sendToSW({ type: 'getEntry', entryId }),
          sendToSW({ type: 'getTotpConfig', entryId }),
          sendToSW({ type: 'getEntryNotes', entryId }),
        ]);
        if (!isAlive() || cancelled) return;
        if (!entryResult.ok) throw new Error(entryResult.error);
        if (!totpResult.ok) throw new Error(totpResult.error);
        if (!notesResult.ok) throw new Error(notesResult.error);
        if (typeof notesResult.notes !== 'string') throw new Error('Could not load Notes.');
        const loaded = entryResult.entry;
        if (!loaded || loaded.id !== entryId
          || [loaded.title, loaded.username, loaded.password, loaded.url].some(value => typeof value !== 'string')
          || !Array.isArray(loaded.fields) || !Array.isArray(loaded.attachments)) {
          throw new Error('Could not load the selected entry.');
        }
        if (totpResult.config === undefined) throw new Error('Could not load the authenticator configuration.');
        // Validate before mounting TotpSetup, which serializes the configuration.
        if (totpResult.config !== null) toOtpUri(totpResult.config);
        const fields = loaded.fields.filter(f => f.key !== CARDHOLDER_NAME_KEY && f.key !== 'Notes')
          .map(f => ({ key: f.key, value: f.value }));
        const name = loaded.fields.find(f => f.key === CARDHOLDER_NAME_KEY)?.value ?? '';
        // Textareas display CRLF/CR as LF. Omit unchanged Notes to preserve the stored line endings.
        const displayedNotes = notesResult.notes.replace(/\r\n?/g, '\n');
        setApplied({
          fields: entryFields(loaded, loaded.isCard, name, fields),
          originalKeys: loaded.fields.map(f => f.key).filter(key => key !== 'Notes'),
          notes: displayedNotes, expires: loaded.expires, totp: totpResult.config,
        });
        setNotes(displayedNotes);
        setExpires(loaded.expires);
        setIsCard(loaded.isCard);
        setCardholderName(name);
        setCustom(fields);
        setInitialTotp(totpResult.config);
        setTotp(totpResult.config);
        setE(loaded);
      } catch (error) {
        if (isAlive() && !cancelled) {
          setLoadError(error instanceof Error && error.message ? error.message : 'Could not load the selected entry.');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [entryId, loadAttempt, captureLifetime]);
  useEffect(() => {
    const isAlive = captureLifetime();
    const onKey = (ev: KeyboardEvent) => {
      if (!isAlive() || !e || restoring || !ev.ctrlKey || document.querySelector('dialog[open]')) return;
      const active = document.activeElement;
      if (active?.closest('[data-entry-history]')) return;
      const inputFocused = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
      if (ev.key === 'c' && !inputFocused && !window.getSelection()?.toString()) {
        ev.preventDefault();
        copy(e.password, 'Password');
      } else if (ev.key === 'b' && !inputFocused) {
        ev.preventDefault();
        copy(e.username, 'Username');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [e, copy, captureLifetime, restoring]);

  const header = (
    <header inert={restoring} className="flex shrink-0 items-center justify-between gap-2 px-4 py-2" style={{ borderBottom: '1px solid var(--border)' }}>
      <span className="section-title mb-0">{entryId === null ? 'New entry' : 'Entry details'}</span>
      <div className="flex shrink-0 items-center gap-2">
        <div className="segmented" role="group" aria-label="Entry type">
          <button type="button" className="segmented-item" aria-pressed={!isCard} disabled={!e}
            onClick={() => setIsCard(false)}>
            <KeyRound size={14} aria-hidden="true" /> Login
          </button>
          <button type="button" className="segmented-item" aria-pressed={isCard} disabled={!e}
            onClick={() => setIsCard(true)}>
            <CreditCard size={14} aria-hidden="true" /> Credit card
          </button>
        </div>
        <button className="icon-btn" aria-label="Close details" title="Close details" onClick={onClose}>
          <X size={15} />
        </button>
      </div>
    </header>
  );

  if (!e) return (<>
    {header}
    <div className="overflow-auto flex-1 p-4">
      {loadError ? <>
        <p className="alert-error mb-3" role="alert">{loadError}</p>
        <button className="btn-xs" onClick={() => setLoadAttempt(attempt => attempt + 1)}>Retry</button>
      </> : <p role="status">Loading entry…</p>}
    </div>
  </>);
  const field = (label: string, key: 'title' | 'username' | 'url' | 'password') => {
    if (key === 'username' && !isCard) return (
      <div className="mb-3"><UsernameField variant="panel" value={e.username} generator={namegen}
        onChange={username => setE(current => current ? { ...current, username } : current)}
        onCopy={() => copy(e.username, 'Username')} canGenerate={() => captureLifetime()()} /></div>
    );
    const secret = key === 'password';
    // Card Number (username, when isCard) gets the same mask/reveal UX as Password/CVV, but
    // uses its own reveal state so toggling one never reveals the other.
    const masked = secret || (isCard && key === 'username');
    const showThis = secret ? showPass : showCardNumber;
    const setShowThis = secret ? setShowPass : setShowCardNumber;
    return (
    <div className="mb-3">
      <label className="section-title block">{label}</label>
      <div className="flex gap-2 items-center">
        <input className="input flex-1" type={masked && !showThis ? 'password' : 'text'} value={e[key]} onChange={ev => setE({ ...e, [key]: ev.target.value })} />
        {masked && (
          <button className="icon-btn" aria-label={showThis ? `Hide ${label}` : `Show ${label}`} title={showThis ? `Hide ${label}` : `Show ${label}`} onClick={() => setShowThis(s => !s)}>
            {showThis ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        )}
        {key === 'password' && (
          <button className="icon-btn" aria-label="Generate password" title="Generate password"
            disabled={noClass}
            onClick={generatePassword}>
            <RefreshCw size={14} />
          </button>
        )}
        {secret && !isCard && (
          <button className="icon-btn" aria-label="Password rules" title="Password rules (this session)"
            onClick={() => setShowRules(s => !s)}>
            <SlidersHorizontal size={14} />
          </button>
        )}
        <button className="icon-btn"
          aria-label={`Copy ${label}`}
          title={key === 'password' ? `Copy ${label} (Ctrl+C)` : key === 'username' ? `Copy ${label} (Ctrl+B)` : `Copy ${label}`}
          onClick={() => copy(e[key], label)}>
          <Copy size={15} />
        </button>
      </div>
      {secret && !isCard && showRules && (
        <div className="mt-2"><PasswordRulesPanel opts={opts} onChange={setOpts} /></div>
      )}
    </div>);
  };
  async function generatePassword() {
    const isAlive = captureLifetime();
    if (!isAlive()) return;
    try {
      const result = await sendToSW({ type: 'generatePassword', opts });
      if (!isAlive()) return;
      if (result.ok) {
        setE(current => current ? { ...current, password: result.password } : current);
        setShowPass(true);
      } else setSaveError(result.error);
    } catch { if (isAlive()) setSaveError('Could not generate password.'); }
  }
  async function scanPageQr() {
    const isAlive = captureLifetime();
    if (!isAlive() || scanningTotp) return;
    const scanVersion = ++scanVersionRef.current;
    setScanningTotp(true);
    setScanTotpError('');
    try {
      const result = await scanVisibleTabForTotp();
      if (!isAlive() || scanVersion !== scanVersionRef.current) return;
      const applyScannedKey = () => {
        setInitialTotp(result.config);
        setTotp(result.config);
        setTotpError('');
      };
      if (totp && !sameTotp(totp, result.config)) {
        ask({
          title: 'Replace authenticator code?', icon: QrCode, confirmLabel: 'Replace',
          description: 'The scanned key will replace the current authenticator key for this entry.',
          onConfirm: applyScannedKey,
        });
      } else applyScannedKey();
    } catch (error) {
      if (isAlive() && scanVersion === scanVersionRef.current) {
        setScanTotpError(error instanceof Error ? error.message : 'Could not scan the visible page. Try again.');
      }
    } finally {
      if (isAlive() && scanVersion === scanVersionRef.current) setScanningTotp(false);
    }
  }

  const draftFields = entryFields(e, isCard, cardholderName, custom);
  // Leave an unedited expiry alone so opening a card saved elsewhere does not create a change.
  const draftExpires = isCard && expires !== null && expires !== applied?.expires ? endOfCardMonth(expires) : expires;
  const toExpiryInput = isCard ? toMonthInput : toDateTimeInput;
  const notesChanged = notes !== (applied?.notes ?? '');
  const attachments = editedAttachments(e.attachments, attachmentEdits);
  const fieldsChanged = applied && (notesChanged || selectedGroupId !== group.applied || draftExpires !== applied.expires
    || !sameTotp(totp, applied.totp)
    || Object.keys(draftFields).length !== Object.keys(applied.fields).length
    || Object.entries(draftFields).some(([key, value]) => applied.fields[key] !== value));
  const saveDisabled = !!totpError || applying || (entryId !== null && !fieldsChanged && !attachmentEdits.size);
  const pending = !!fieldsChanged || !!attachmentEdits.size || !!totpError || applying || scanningTotp || restoring;

  async function restore(revision: string, index: number) {
    const isAlive = captureLifetime();
    if (!entryId || pending || !isAlive()) return;
    setRestoring(true);
    try {
      const result = await sendToSW({ type: 'restoreEntryHistory', entryId, revision, index });
      if (!isAlive()) return;
      if (!result.ok) throw new Error(result.error);
      onRestored();
      onChanged();
    } finally { if (isAlive()) setRestoring(false); }
  }

  async function save() {
    const isAlive = captureLifetime();
    if (saveDisabled || !isAlive() || !e || (entryId !== null && e.id !== entryId)) return;
    setSaveError('');
    if (!selectedGroupId) { setSaveError('Select a group.'); return; }
    const fields = notesChanged ? { ...draftFields, Notes: notes } : draftFields;
    if (entryId === null) {
      try {
        const r = await sendToSW({ type: 'createEntry', groupId: selectedGroupId, fields, expires: draftExpires, ...(totp ? { totp } : {}) });
        if (!isAlive()) return;
        if (r.ok) onCreated?.(r.entryId, selectedGroupId);
        else setSaveError(r.error);
      } catch { if (isAlive()) setSaveError('Could not create entry.'); }
      return;
    }
    if (!applied) return;
    const accepted: AttachmentEdits = new Map();
    const batch = attachmentEdits.size + Number(!!fieldsChanged) > 1 ? { editId: crypto.randomUUID() } : {};
    let appliedGroupId: string | undefined;
    setApplying(true);
    try {
      for (const [name, file] of attachmentEdits) {
        const bytes = file && await file.arrayBuffer();
        if (!isAlive()) return;
        const result = await sendToSW(bytes
          ? { type: 'addAttachment', entryId, name, data: arrayBufferToBase64(bytes), ...batch }
          : { type: 'removeAttachment', entryId, name, ...batch });
        if (!isAlive()) return;
        if (!result.ok) { setSaveError(result.error); return; }
        accepted.set(name, file);
      }
      if (!fieldsChanged) return;
      const removeKeys = applied.originalKeys.filter(key => !Object.hasOwn(draftFields, key));
      const result = await sendToSW({ type: 'updateEntry', entryId: e.id, fields, expires: draftExpires, removeKeys, totp, groupId: selectedGroupId, ...batch });
      if (!isAlive()) return;
      if (!result.ok) { setSaveError(result.error); return; }
      // Only the submitted values were accepted. Edits made during the request stay pending.
      setApplied({ fields: draftFields, originalKeys: Object.keys(draftFields), notes, expires: draftExpires, totp });
      setGroup(current => ({ ...current, applied: selectedGroupId }));
      appliedGroupId = selectedGroupId;
    } catch { if (isAlive()) setSaveError('Could not update entry.'); return; }
    finally {
      if (isAlive()) {
        setApplying(false);
        // Each attachment is a separate write. Don't replay successful writes on retry.
        if (accepted.size) {
          setE(current => current && { ...current, attachments: editedAttachments(current.attachments, accepted) });
          setAttachmentEdits(new Map([...attachmentEdits].filter(([name]) => !accepted.has(name))));
        }
        if (accepted.size || appliedGroupId) {
          setHistoryRefresh(n => n + 1);
          onChanged(appliedGroupId);
        }
      }
    }
  }
  async function del() {
    const isAlive = captureLifetime();
    if (!isAlive() || !e || entryId === null || e.id !== entryId) return;
    try {
      const r = await sendToSW({ type: 'deleteEntry', entryId: e.id });
      if (!isAlive()) return;
      if (r.ok) onDeleted();
      else setDeleteError(r.error);
    } catch { if (isAlive()) setDeleteError('Could not delete entry.'); }
  }
  function onFilePicked(ev: React.ChangeEvent<HTMLInputElement>) {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || applying || entryId === null) return;
    const attach = () => {
      setAttachError('');
      setAttachmentEdits(current => new Map(current).set(file.name, file));
    };
    if (!attachments.some(a => a.name === file.name)) return attach();
    ask({
      title: 'Replace attachment?', confirmLabel: 'Replace', icon: Paperclip,
      description: <>The selected file will replace <ItemName>{file.name}</ItemName> in this entry.</>,
      onConfirm: attach,
    });
  }
  function removeAttachment(name: string) {
    if (!e || applying || entryId === null) return;
    ask({
      title: 'Remove attachment?', confirmLabel: 'Remove',
      description: <>This will remove <ItemName>{name}</ItemName> from this entry.</>,
      onConfirm: () => {
        setAttachError('');
        const edits = new Map(attachmentEdits);
        if (e.attachments.some(a => a.name === name)) edits.set(name, null);
        else edits.delete(name);
        setAttachmentEdits(edits);
        addAttachmentRef.current?.focus();
      },
    });
  }
  async function download(name: string) {
    const isAlive = captureLifetime();
    if (!isAlive() || !e || entryId === null || e.id !== entryId) return;
    try {
      const file = attachmentEdits.get(name);
      if (file) return downloadBlob(name, file);
      const error = await downloadAttachment(e.id, name);
      if (isAlive() && error) setAttachError(error);
    } catch { if (isAlive()) setAttachError('Could not download attachment.'); }
  }
  return (<>
  {header}
  {dialog}
  <div className="overflow-auto flex-1" inert={restoring}>
    {clipState && <ClipboardBar state={clipState} onCancel={cancel} />}
    <div className="p-4">
      <div className="card">
        {field('Title', 'title')}
        {field(isCard ? 'Card Number' : 'Username', 'username')}
        {field(isCard ? 'CVV' : 'Password', 'password')}
        {isCard && (
          <div className="mb-3">
            <label className="section-title block" htmlFor="cardholder-name">Cardholder Name</label>
            <input id="cardholder-name" className="input w-full" aria-label="Cardholder Name" value={cardholderName}
              onChange={ev => setCardholderName(ev.target.value)} />
          </div>
        )}
        {!isCard && field('URL', 'url')}
        <TotpSetup compact initialConfig={initialTotp} issuer={e.title} account={e.username} resetKey={entryId}
          inputAction={(
            <IconTooltipButton label={scanningTotp ? 'Scanning visible page' : 'Scan page QR'}
              tooltipTitle="Scan page QR" tooltipDescription="Scan the visible tab locally."
              disabled={scanningTotp} onClick={() => { void scanPageQr(); }}>
              {scanningTotp ? <Loader2 size={15} className="animate-spin" /> : <QrCode size={15} />}
            </IconTooltipButton>
          )}
          onChange={(config, error) => { setTotp(config); setTotpError(error ?? ''); }}
          showPreview onCopy={copy} />
        {scanTotpError && <p className="alert-error mb-3" role="alert">{scanTotpError}</p>}
        <div className="section-title block">Additional fields</div>
        {custom.map((f, i) => (
          <div key={i} className="flex gap-2 items-center mb-2">
            <input className="input" style={{ flex: '0 0 35%' }} placeholder="Name" value={f.key}
              onChange={ev => setCustom(c => c.map((x, j) => j === i ? { ...x, key: ev.target.value } : x))} />
            <input className="input flex-1" placeholder="Value" value={f.value}
              onChange={ev => setCustom(c => c.map((x, j) => j === i ? { ...x, value: ev.target.value } : x))} />
            <button className="icon-btn" aria-label={`Copy ${f.key}`} title={`Copy ${f.key}`} onClick={() => copy(f.value, f.key || 'Field')}>
              <Copy size={15} />
            </button>
            <button className="icon-btn" aria-label="Remove field" title="Remove field" onClick={() => ask({
              title: 'Remove field?', confirmLabel: 'Remove',
              description: <>This will remove {f.key.trim() ? <ItemName>{f.key.trim()}</ItemName> : 'this unnamed field'} and its value from the entry.</>,
              onConfirm: () => {
                setCustom(fields => fields.filter(field => field !== f));
                addFieldRef.current?.focus();
              },
            })}>
              <Trash2 size={15} />
            </button>
          </div>))}
        <button ref={addFieldRef} className="btn-xs mb-3" aria-label="Add field" title="Add field"
          onClick={() => setCustom(c => [...c, { key: '', value: '' }])}>
          <Plus size={14} /> Add field
        </button>

        <details key={entryId ?? 'new'} className="group mb-3 overflow-hidden rounded-lg border"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm font-semibold transition-colors hover:bg-[var(--btn-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ring)] [&::-webkit-details-marker]:hidden">
            <span>More</span>
            <span className="ml-auto flex items-center gap-2">
              {attachments.length > 0 && (
                <span className="text-xs font-normal" style={{ color: 'var(--text-muted)' }}>
                  {attachments.length} {attachments.length === 1 ? 'attachment' : 'attachments'}
                </span>
              )}
              <ChevronDown size={15} className="transition-transform group-open:rotate-180 motion-reduce:transition-none"
                style={{ color: 'var(--text-muted)' }} />
            </span>
          </summary>
          <div className="space-y-4 border-t px-3 py-3" style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
            <div>
              <div className="flex items-center justify-between gap-2">
                <label className="section-title block" htmlFor="entry-notes">Notes</label>
                <button className="icon-btn" aria-label="Copy Notes" title="Copy Notes"
                  disabled={notes === ''} onClick={() => copy(notes, 'Notes')}>
                  <Copy size={15} />
                </button>
              </div>
              <textarea id="entry-notes" className="input w-full resize-y" rows={5} value={notes}
                onChange={event => setNotes(event.target.value)} />
            </div>

            <div>
              <label className="section-title block" htmlFor="entry-group">Group</label>
              <select id="entry-group" className="input w-full" value={selectedGroupId}
                onChange={event => setGroup({ ...group, selected: event.target.value })}>
                {groups.map(group => (
                  <option key={group.groupId} value={group.groupId}>
                    {'\u00A0\u00A0'.repeat(group.depth) + group.name}
                  </option>
                ))}
              </select>
            </div>

            <section aria-labelledby="attachments-heading">
              <div id="attachments-heading" className="section-title block">Attachments</div>
              {attachments.map(a => (
                <div key={a.name} className="flex gap-2 items-center mb-2">
                  <Paperclip size={14} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                  <span className="flex-1 truncate text-sm">{a.name}</span>
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{formatBytes(a.size)}</span>
                  <button className="icon-btn" aria-label={`Download ${a.name}`} title="Download"
                    onClick={() => download(a.name)}>
                    <Download size={15} />
                  </button>
                  <button className="icon-btn" aria-label={`Remove ${a.name}`} title="Remove" disabled={applying} onClick={() => removeAttachment(a.name)}>
                    <Trash2 size={15} />
                  </button>
                </div>))}
              <input ref={fileInputRef} type="file" className="hidden" onChange={onFilePicked} />
              <button ref={addAttachmentRef} className="btn-xs" aria-label="Add attachment"
                title={entryId === null ? 'Save the entry first' : 'Add attachment'}
                disabled={entryId === null || applying} onClick={() => fileInputRef.current?.click()}>
                <Plus size={14} /> Add attachment
              </button>
              {attachError && <p className="alert-error mt-2" role="alert">{attachError}</p>}
            </section>
          </div>
        </details>

        <div className="mb-3">
          <label className="section-title block" htmlFor="entry-expiry">{isCard ? 'Card Expiry' : 'Expiry date'}</label>
          <div className="flex gap-2 items-center">
            {/* The browser orders month and year for the user's locale. */}
            <input key={isCard ? 'month' : 'datetime'} id="entry-expiry" className="input flex-1"
              type={isCard ? 'month' : 'datetime-local'}
              value={expires != null ? toExpiryInput(expires) : ''}
              onChange={ev => {
                const v = ev.target.value;
                // Restoring the displayed value also restores the exact time stored in KeePass.
                if (applied?.expires != null && v === toExpiryInput(applied.expires)) setExpires(applied.expires);
                else setExpires(v ? (isCard ? cardExpiryFromMonthInput(v) : new Date(v).getTime()) : null);
              }} />
            {expires != null && (
              <button className="icon-btn" aria-label="Clear expiry" title="Clear expiry" onClick={() => ask({
                title: 'Clear expiry date?', confirmLabel: 'Clear',
                description: 'This will remove the expiry date from this entry.',
                onConfirm: () => setExpires(null),
              })}>
                <X size={15} />
              </button>)}
          </div>
        </div>

        <div className="mb-3">
          <div className="section-title block">Created</div>
          <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
            {e.created != null ? new Date(e.created).toLocaleString() : '—'}
          </span>
        </div>

        {entryId !== null && <EntryHistoryPanel key={historyRefresh} entryId={entryId} copy={copy}
          pending={pending} onRestore={restore} />}

        {deleteError && <p className="alert-error mb-3" role="alert">{deleteError}</p>}
        {saveError && <p className="alert-error mb-3" role="alert">{saveError}</p>}

        <div className="flex items-center gap-2">
          <button className="btn-primary mt-1" disabled={saveDisabled} onClick={save}>
            <Check size={15} /> {entryId === null ? 'Create' : 'Apply changes'}
          </button>
          {entryId !== null && (
            <button className="btn-xs mt-1" aria-label="Delete entry" title="Delete entry"
              style={{ color: 'var(--danger-text)', background: 'var(--danger-tint)' }}
              onClick={() => ask({
                title: 'Delete entry?', confirmLabel: 'Delete',
                description: <>This will delete {e.title.trim() ? <ItemName>{e.title}</ItemName> : 'this untitled entry'} and its attachments.</>,
                onConfirm: del,
              })}>
              <Trash2 size={15} /> Delete
            </button>
          )}
        </div>
      </div>
    </div>
  </div>
  </>);
}
