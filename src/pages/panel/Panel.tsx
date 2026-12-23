import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Save, Loader2, FolderClosed, FolderOpen, FileText, CreditCard, X, Lock,
  ChevronRight, ChevronDown, Plus, Pencil, Trash2, Check, Search, Paperclip, KeyRound,
  Database, ShieldCheck } from 'lucide-react';
import { useStatus } from '../../shared/useStatus';
import { useSessionLifetime } from '../../shared/useSessionLifetime';
import { useVaultActivity } from '../../shared/useVaultActivity';
import { LockedView } from '../../shared/LockedView';
import { StatusPending } from '../../shared/StatusPending';
import { sendToSW } from '../../shared/messages';
import { SYNC_PROBLEM_TEXT, type SyncProblem } from '../../shared/syncProblem';
import { lockVault } from '../../shared/lockVault';
import { loadSettings } from '../../shared/settings';
import { applyTheme } from '../../shared/theme';
import { consumeOpenEntry, watchOpenEntry } from '../../shared/openEntry';
import { maskCardNumber } from '../../shared/cardMask';
import { buildSearchIndex, searchEntries, LIST_PAGE_SIZE } from '../../shared/entrySearch';
import type { TreeNode } from '../../shared/entry';
import { mergeTotpImportChunks, type TotpImportAssignment, type TotpImportResult } from '../../shared/totpImport';
import { googleAuthenticatorImporter } from '../../background/totpImport';
import { DEFAULT_PWGEN, type PwGenOpts } from '../../shared/pwgen';
import { lazyComponent, LazyLoadAlert } from '../../shared/lazyComponent';
import { PanelActionsMenu } from './PanelActionsMenu';
import { decodeQrImage } from '../../shared/decodeQrImage';
import { flattenGroups } from '../../shared/groups';

const EntryEditorView = lazyComponent(() => import('./EntryEditor'), 'EntryEditor');
const PasswordHealthCenterView = lazyComponent(() => import('./PasswordHealthCenter'), 'PasswordHealthCenter');
const TotpImportDialogView = lazyComponent(() => import('./TotpImportDialog'), 'TotpImportDialog');
const preloadEntryEditor = () => { void EntryEditorView.preload(); };
const preloadHealth = () => { void PasswordHealthCenterView.preload(); };
/** Runs `show` once the editor can render, so the current view stays until it renders in the same frame. */
function openEditor(show: () => void) {
  void EntryEditorView.preload().then(ok => { if (ok) show(); });
}

function findGroup(node: TreeNode, id: string): TreeNode | null {
  if (node.groupId === id) return node;
  for (const c of node.children) { const f = findGroup(c, id); if (f) return f; }
  return null;
}

function findEntryGroup(node: TreeNode, entryId: string, ancestors: string[] = []): { groupId: string; ancestors: string[] } | null {
  if (node.entries.some(e => e.id === entryId)) return { groupId: node.groupId, ancestors };
  for (const c of node.children) {
    const found = findEntryGroup(c, entryId, [...ancestors, node.groupId]);
    if (found) return found;
  }
  return null;
}

type FlatEntry = TreeNode['entries'][number];

function EntryGroupPath({ path }: { path?: string[] }) {
  if (!path) return null;
  return (
    <span className="mt-0.5 flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }} title={path.join(' / ')}>
      <FolderClosed size={12} className="mx-px shrink-0" aria-hidden="true" />
      {/* Clip whole ancestors from the left. Only the containing folder may be cut mid-name. */}
      <span className="truncate text-left" dir="rtl">
        <bdi dir="ltr">
          {path.map((name, i) => (
            <span key={i}>
              {i > 0 && ' / '}
              <bdi className={i === path.length - 1 ? 'font-medium' : 'inline-block'}>{name}</bdi>
            </span>
          ))}
        </bdi>
      </span>
    </span>
  );
}

export function EntryIndicators({ hasTotp, hasAttachments, expired }:
  Pick<FlatEntry, 'hasTotp' | 'hasAttachments' | 'expired'>) {
  if (!hasTotp && !hasAttachments && !expired) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1.5">
      {hasTotp && <span role="img" aria-label="Has authenticator code" title="Has authenticator code">
        <KeyRound size={12} style={{ color: 'var(--text-muted)' }} />
      </span>}
      {hasAttachments && <span role="img" aria-label="Has attachments" title="Has attachments">
        <Paperclip size={12} style={{ color: 'var(--text-muted)' }} />
      </span>}
      {expired && <span className="badge-danger badge">expired</span>}
    </span>
  );
}

interface GroupOps {
  sel: string | null;
  expanded: Set<string>;
  editing: string | null;
  onPick: (id: string) => void;
  onToggle: (id: string) => void;
  onAdd: (parentId: string) => void;
  onRename: (id: string, name: string) => void;
  onStartEdit: (id: string) => void;
  onCancelEdit: () => void;
  onDelete: (node: TreeNode) => void;
}

function GroupTree({ node, ops, depth = 0 }: { node: TreeNode; ops: GroupOps; depth?: number }) {
  const active = ops.sel === node.groupId;
  const hasChildren = node.children.length > 0;
  const open = ops.expanded.has(node.groupId);
  const isEditing = ops.editing === node.groupId;
  const isRoot = depth === 0;
  const [draft, setDraft] = useState(node.name);
  useEffect(() => { if (isEditing) setDraft(node.name); }, [isEditing, node.name]);

  return (
    <div>
      <div className="group flex items-center rounded-md pr-1 transition-colors"
        style={{
          paddingLeft: `calc(4px + ${depth} * min(12px, 2vw))`,
          fontWeight: active ? 600 : 500,
          color: active ? 'var(--btn-text)' : 'var(--text)',
          background: active ? 'var(--primary-tint)' : 'transparent',
        }}
        onMouseEnter={ev => { if (!active) ev.currentTarget.style.background = 'var(--btn-bg)'; }}
        onMouseLeave={ev => { if (!active) ev.currentTarget.style.background = 'transparent'; }}>
        <button className="shrink-0 p-0.5" aria-label={open ? 'Collapse' : 'Expand'}
          style={{ visibility: hasChildren ? 'visible' : 'hidden' }}
          onClick={() => ops.onToggle(node.groupId)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        {isEditing ? (
          // eslint-disable-next-line jsx-a11y/no-autofocus -- intentional: focus the rename input when entering edit mode
          <input autoFocus value={draft} className="input-sm flex-1 min-w-0 mr-1"
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') ops.onRename(node.groupId, draft.trim());
              else if (e.key === 'Escape') ops.onCancelEdit();
            }} />
        ) : (
          <button onClick={() => ops.onPick(node.groupId)} aria-pressed={active} title={node.name}
            className="flex items-center gap-1.5 flex-1 min-w-0 text-left text-sm py-1">
            {active ? <FolderOpen size={14} className="shrink-0" /> : <FolderClosed size={14} className="shrink-0" />}
            <span className="truncate">{node.name}</span>
          </button>
        )}
        {isEditing ? (
          <>
            <button className="icon-btn-xs" aria-label="Save name" title="Save name"
              onClick={() => ops.onRename(node.groupId, draft.trim())}><Check size={13} /></button>
            <button className="icon-btn-xs" aria-label="Cancel" title="Cancel"
              onClick={ops.onCancelEdit}><X size={13} /></button>
          </>
        ) : (
          <span className="flex items-center w-0 overflow-hidden group-hover:w-auto group-has-focus-visible:w-auto group-has-focus-visible:overflow-visible">
            <button className="icon-btn-xs" aria-label="Add subgroup" title="Add subgroup"
              onClick={() => ops.onAdd(node.groupId)}><Plus size={13} /></button>
            <button className="icon-btn-xs" aria-label="Rename group" title="Rename group"
              onClick={() => ops.onStartEdit(node.groupId)}><Pencil size={13} /></button>
            {!isRoot && (
              <button className="icon-btn-xs" aria-label="Delete group" title="Delete group"
                onClick={() => ops.onDelete(node)}><Trash2 size={13} /></button>)}
          </span>
        )}
      </div>
      {open && node.children.map(c => <GroupTree key={c.groupId} node={c} ops={ops} depth={depth + 1} />)}
    </div>
  );
}

export function Panel() {
  const { locked, known, dirty, refresh, sessionKey } = useStatus();
  useVaultActivity(!locked);
  const [unlockNotice, setUnlockNotice] = useState('');
  useEffect(() => { void loadSettings().then(s => applyTheme(s.theme)); }, []);
  if (!known) return (
    <div className="min-h-screen flex flex-col justify-center" style={{ background: 'var(--bg)' }}>
      <StatusPending />
    </div>);
  if (locked) return (
    <div className="min-h-screen flex flex-col justify-center" style={{ background: 'var(--bg)' }}>
      <LockedView onUnlocked={notice => {
        setUnlockNotice(notice ?? '');
        void refresh();
      }} />
    </div>);
  return <UnlockedPanel key={sessionKey} dirty={dirty} refresh={refresh} unlockNotice={unlockNotice} />;
}

function UnlockedPanel({ dirty, refresh, unlockNotice }: {
  dirty: boolean; refresh: () => Promise<void>; unlockNotice: string;
}) {
  const captureLifetime = useSessionLifetime();
  const [tree, setTree] = useState<TreeNode | null>(null);
  const [selGroup, setSelGroup] = useState<string | null>(null);
  const [selEntry, setSelEntry] = useState<string | null>(null);
  const [creatingEntry, setCreatingEntry] = useState(false);
  const [clearSecs, setClearSecs] = useState(30); const [saved, setSaved] = useState('');
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [saveProblem, setSaveProblem] = useState<SyncProblem | null>(null);
  const [saving, setSaving] = useState(false);
  const [pwgen, setPwgen] = useState<PwGenOpts>(DEFAULT_PWGEN);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searchGroupId, setSearchGroupId] = useState<string | null>(null);
  const [pendingOpenEntry, setPendingOpenEntry] = useState<string | null>(null);
  const [totpImport, setTotpImport] = useState<TotpImportResult | null>(null);
  const [totpImportError, setTotpImportError] = useState('');
  const [readingTotpQr, setReadingTotpQr] = useState(false);
  const [savingTotpImport, setSavingTotpImport] = useState(false);
  const [view, setView] = useState<'vault' | 'health'>('vault');
  const totpFileInput = useRef<HTMLInputElement>(null);
  const EntryEditor = EntryEditorView.useComponent();
  const PasswordHealthCenter = PasswordHealthCenterView.useComponent();
  const TotpImportDialog = TotpImportDialogView.useComponent();
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (savedTimer.current !== null) clearTimeout(savedTimer.current); }, []);
  useEffect(() => {
    const isAlive = captureLifetime();
    void loadSettings().then(s => { if (isAlive()) { setClearSecs(s.clipboardClearSeconds); setPwgen(s.pwgen); } });
  }, [captureLifetime]);
  const reload = useCallback(async (): Promise<TreeNode | null> => {
    const isAlive = captureLifetime();
    if (!isAlive()) return null;
    const r = await sendToSW({ type: 'getTree' });
    if (!isAlive() || !r.ok) return null;
    setTree(r.tree);
    setSelGroup(g => g && findGroup(r.tree, g) ? g : r.tree.groupId);
    setSearchGroupId(g => g && findGroup(r.tree, g) ? g : null);
    setExpanded(e => e.size ? e : new Set([r.tree.groupId]));
    return r.tree;
  }, [captureLifetime]);

  const toggle = (id: string) => setExpanded(e => {
    const n = new Set(e); if (n.has(id)) n.delete(id); else n.add(id); return n;
  });
  async function addGroup(parentId: string) {
    const isAlive = captureLifetime();
    const r = await sendToSW({ type: 'createGroup', parentId, name: 'New Group' });
    if (!isAlive()) return;
    setExpanded(e => new Set(e).add(parentId));
    await reload();
    if (!isAlive()) return;
    void refresh();
    if (r.ok) { setSelGroup(r.groupId); setSelEntry(null); setCreatingEntry(false); setEditing(r.groupId); }
  }
  async function renameGroup(id: string, name: string) {
    const isAlive = captureLifetime();
    if (name) await sendToSW({ type: 'updateGroup', groupId: id, fields: { Name: name } });
    if (!isAlive()) return;
    setEditing(null); await reload();
    if (isAlive()) void refresh();
  }
  async function deleteGroup(node: TreeNode) {
    const isAlive = captureLifetime();
    const label = node.children.length || node.entries.length
      ? `Delete "${node.name}" and everything inside it?`
      : `Delete "${node.name}"?`;
    if (!confirm(label)) return;
    await sendToSW({ type: 'deleteGroup', groupId: node.groupId });
    if (!isAlive()) return;
    setSelEntry(null);
    setCreatingEntry(false);
    await reload();
    if (isAlive()) void refresh();
  }
  useEffect(() => { void reload(); }, [reload]);
  // Most panel sessions open an entry: warm the editor once the vault list is on screen.
  const treeLoaded = tree !== null;
  useEffect(() => treeLoaded ? EntryEditorView.preloadWhenIdle() : undefined, [treeLoaded]);
  useEffect(() => {
    const isAlive = captureLifetime();
    consumeOpenEntry().then(id => { if (isAlive() && id) setPendingOpenEntry(id); });
    return watchOpenEntry(id => setPendingOpenEntry(id));
  }, [captureLifetime]);
  useEffect(() => {
    if (!pendingOpenEntry || !tree) return;
    preloadEntryEditor();
    const found = findEntryGroup(tree, pendingOpenEntry);
    if (found) {
      setSelGroup(found.groupId);
      setExpanded(e => new Set([...e, ...found.ancestors]));
      setView('vault');
      setSelEntry(pendingOpenEntry);
    }
    setCreatingEntry(false);
    setPendingOpenEntry(null);
  }, [pendingOpenEntry, tree]);
  async function save() {
    const isAlive = captureLifetime();
    setSaving(true);
    const r = await sendToSW({ type: 'save' }).catch(() => ({ ok: false as const }));
    if (!isAlive()) return;
    // Wait for the vault's current dirty state before allowing another save.
    await refresh();
    if (!isAlive()) return;
    const problem = r.ok ? r.syncProblem ?? null : null;
    setSaved(!r.ok ? 'Save failed' : problem ? 'Saved on this device only' : 'Saved');
    setSaveProblem(problem);
    if (r.ok) setLastSavedAt(new Date());
    setSaving(false);
    if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => { setSaved(''); setSaveProblem(null); }, problem ? 6000 : 2000);
  }

  async function openHealthEntry(entryId: string): Promise<boolean> {
    const isAlive = captureLifetime();
    const [latestTree] = await Promise.all([reload(), EntryEditorView.preload()]);
    if (!isAlive() || !latestTree) return false;
    const found = findEntryGroup(latestTree, entryId);
    if (!found) return false;
    setView('vault');
    setSelGroup(found.groupId);
    setExpanded(current => new Set([...current, ...found.ancestors]));
    setSelEntry(entryId);
    setCreatingEntry(false);
    return true;
  }

  function beginTotpImport() {
    setTotpImportError('');
    setView('vault');
    if (!tree) {
      setTotpImportError('Vault entries are still loading. Try again in a moment.');
      return;
    }
    totpFileInput.current?.click();
  }

  async function readTotpExport(files: FileList | null) {
    const isAlive = captureLifetime();
    if (!files?.length) return;
    setReadingTotpQr(true);
    setTotpImportError('');
    // The review dialog's chunk loads while the QR images are decoded.
    const dialogReady = TotpImportDialogView.preload();
    try {
      const chunks = [];
      for (const file of Array.from(files)) {
        const decoded = await decodeQrImage(file);
        if (!isAlive()) return;
        chunks.push(googleAuthenticatorImporter.parse(decoded));
      }
      const merged = mergeTotpImportChunks(chunks);
      if (!await dialogReady || !isAlive()) return;
      setTotpImport(merged);
    } catch (error) {
      if (isAlive()) setTotpImportError(error instanceof Error ? error.message : 'Could not import authenticator QR code');
    } finally {
      if (isAlive()) {
        setReadingTotpQr(false);
        if (totpFileInput.current) totpFileInput.current.value = '';
      }
    }
  }

  async function saveTotpAssignments(assignments: TotpImportAssignment[]) {
    const isAlive = captureLifetime();
    setSavingTotpImport(true);
    setTotpImportError('');
    try {
      const result = await sendToSW({ type: 'importTotp', assignments });
      if (!isAlive()) return;
      if (result.ok) {
        setTotpImport(null);
        await reload();
        if (isAlive()) void refresh();
      } else setTotpImportError(result.error);
    } catch {
      if (isAlive()) setTotpImportError('Could not import authenticator keys');
    } finally {
      if (isAlive()) setSavingTotpImport(false);
    }
  }

  const searchIndex = useMemo(() => (tree ? buildSearchIndex(tree) : null), [tree]);
  const normalizedQuery = query.trim().toLowerCase();
  const deferredQuery = useDeferredValue(normalizedQuery);
  // Defer filtering large vaults, but restore folder browsing immediately on clear.
  const q = normalizedQuery ? deferredQuery : '';
  const searching = q.length > 0;
  const matches = useMemo(() => (searchIndex && searching ? searchEntries(searchIndex, q, searchGroupId) : null),
    [searchIndex, searching, q, searchGroupId]);
  const activeGroupId = searching ? searchGroupId : selGroup;
  const group = tree && activeGroupId ? findGroup(tree, activeGroupId) : null;
  const listAll = matches ?? (group ? group.entries : []);
  // "Show more" is scoped to what is listed, so a new query or group resets it without an effect.
  const scope = `${activeGroupId ?? ''}\u0000${q}`;
  const [pageState, setPageState] = useState({ scope: '', limit: LIST_PAGE_SIZE });
  const limit = pageState.scope === scope ? pageState.limit : LIST_PAGE_SIZE;
  const shown = listAll.slice(0, limit);
  const editorGroupId = selEntry
    ? searchIndex?.groupByEntry.get(selEntry)?.groupId
    : searchGroupId ?? selGroup ?? undefined;
  const groupOptions = useMemo(() => tree ? flattenGroups(tree) : [], [tree]);

  return (
    <div className="flex flex-col h-screen" style={{ background: 'var(--bg)' }}>
      <header className="app-header max-[26rem]:px-2 max-[26rem]:gap-1">
        <span className="app-title">
          <img src={chrome.runtime.getURL('icon-32.png')} alt="" className="app-logo" width={18} height={18} />
          <span className="max-[26rem]:sr-only">QuickKee</span>
        </span>
        <nav className="segmented max-[22rem]:[&>button]:px-2" aria-label="Panel view">
          <button className="segmented-item" aria-label="Vault view" aria-pressed={view === 'vault'}
            onClick={() => setView('vault')}><Database size={13} /> Vault</button>
          <button className="segmented-item" aria-label="Health view" aria-pressed={view === 'health'}
            onPointerEnter={preloadHealth} onFocus={preloadHealth}
            onClick={() => void PasswordHealthCenterView.preload().then(ok => { if (ok) setView('health'); })}>
            <ShieldCheck size={13} /> Health</button>
        </nav>
        <div className="flex items-center gap-1">
          <input ref={totpFileInput} className="hidden" type="file" accept="image/*" multiple
            aria-label="Google Authenticator QR images"
            onChange={event => void readTotpExport(event.target.files)} />
          <button className="btn-primary btn-xs" disabled={!dirty || saving} onClick={save}
            title={saveProblem ? SYNC_PROBLEM_TEXT[saveProblem]
              : lastSavedAt ? `Last saved: ${lastSavedAt.toLocaleString()}` : undefined}>
            {saving
              ? <><Loader2 size={13} className="animate-spin" /> Saving</>
              : <><Save size={13} /> {dirty ? 'Save *' : 'Saved'}{saved && ` · ${saved}`}</>}
          </button>
          <button className="icon-btn" aria-label="Lock database" title="Lock database" onClick={() => {
            const isAlive = captureLifetime();
            void lockVault(dirty).then(() => { if (isAlive()) void refresh(); });
          }}>
            <Lock size={16} />
          </button>
          <PanelActionsMenu importBusy={readingTotpQr} onImportTotp={beginTotpImport} />
        </div>
      </header>

      <LazyLoadAlert />
      {unlockNotice && <p role="status" className="mx-3 mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>{unlockNotice}</p>}

      {totpImportError && !totpImport && (
        <div className="alert-error mx-3 mt-2 flex items-center justify-between gap-2" role="alert">
          <span>{totpImportError}</span>
          <button className="icon-btn-xs" aria-label="Dismiss import error" onClick={() => setTotpImportError('')}><X size={13} /></button>
        </div>
      )}

      {view === 'health' && PasswordHealthCenter ? (
        <PasswordHealthCenter onOpenEntry={openHealthEntry} />
      ) : (<>
      <div className="flex flex-1 min-h-0">
        {/* Left: groups only */}
        <div className="w-56 max-w-[44%] shrink-0 overflow-auto py-2" style={{ borderRight: '1px solid var(--border)' }}>
          {tree && <GroupTree node={tree} ops={{
            sel: activeGroupId, expanded, editing,
            onPick: id => {
              if (normalizedQuery) setSearchGroupId(current => current === id ? null : id);
              setSelGroup(id);
              setSelEntry(null);
              setCreatingEntry(false);
            },
            onToggle: toggle,
            onAdd: addGroup,
            onRename: renameGroup,
            onStartEdit: setEditing,
            onCancelEdit: () => setEditing(null),
            onDelete: deleteGroup,
          }} />}
        </div>

        {/* Right: entries of selected group, or search results */}
        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="shrink-0 p-2 flex items-center gap-2" style={{ borderBottom: '1px solid var(--border)' }}>
            <div className="relative flex-1 min-w-0">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
              <input className="input pl-9" placeholder="Search all entries…" value={query}
                aria-label={searching && group ? `Search in ${group.name}` : 'Search all entries'}
                onChange={e => {
                  setQuery(e.target.value);
                  if (!e.target.value.trim()) setSearchGroupId(null);
                }} />
            </div>
            <button className="icon-btn" aria-label="Add entry" title={selGroup ? 'Add entry' : 'Select a group first'}
              disabled={!selGroup} onPointerEnter={preloadEntryEditor} onFocus={preloadEntryEditor}
              onClick={() => openEditor(() => { setCreatingEntry(true); setSelEntry(null); })}>
              <Plus size={16} />
            </button>
          </div>
          {searching && group && (
            <button className="mx-2 mt-2 flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium hover:underline"
              style={{ background: 'var(--primary-tint)', color: 'var(--btn-text)' }}
              aria-label={`Remove group filter: ${group.name}`} title="Search all groups"
              onClick={() => setSearchGroupId(null)}>
              <FolderOpen size={13} className="shrink-0" />
              <span className="truncate">In {group.name}</span>
              <X size={13} className="ml-auto shrink-0" />
            </button>
          )}
          <div className="flex-1 overflow-auto py-2">
            {shown.length > 0
              ? shown.map(e => (
                <button key={e.id} onClick={() => openEditor(() => { setSelEntry(e.id); setCreatingEntry(false); })}
                  className="flex flex-col w-full text-left text-sm rounded-md py-1.5 px-3 transition-colors"
                  style={{
                    color: 'var(--text)',
                    background: selEntry === e.id ? 'var(--primary-tint)' : 'transparent',
                  }}
                  onMouseEnter={ev => { if (selEntry !== e.id) ev.currentTarget.style.background = 'var(--btn-bg)'; }}
                  onMouseLeave={ev => { if (selEntry !== e.id) ev.currentTarget.style.background = 'transparent'; }}>
                  <span className="flex items-center gap-2">
                    {e.isCard
                      ? <CreditCard size={14} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                      : <FileText size={14} className="shrink-0" style={{ color: 'var(--text-muted)' }} />}
                    <span className="flex flex-col min-w-0">
                      <span className="truncate">{e.title}</span>
                      {e.username && <span className="truncate text-xs" style={{ color: 'var(--text-muted)' }}>{e.isCard ? maskCardNumber(e.username) : e.username}</span>}
                    </span>
                    <EntryIndicators hasTotp={e.hasTotp} hasAttachments={e.hasAttachments} expired={e.expired} />
                  </span>
                  {searching && <EntryGroupPath path={searchIndex?.groupByEntry.get(e.id)?.path} />}
                </button>))
              : <div className="empty-state mt-12">
                  {searching ? 'No entries match your search.' : group ? 'This group has no entries.' : 'Select a group.'}
                </div>}
            {listAll.length > limit && (
              <button className="btn-secondary mx-3 my-2"
                onClick={() => setPageState({ scope, limit: limit + LIST_PAGE_SIZE })}>
                Show more ({listAll.length - limit} hidden)
              </button>)}
          </div>
        </div>
      </div>

      {/* Bottom: entry details / edit / create */}
      {(selEntry || creatingEntry) && EntryEditor && (
        <div className="flex flex-col shrink-0" style={{ height: '45vh', borderTop: '1px solid var(--border)', background: 'var(--bg)' }}>
          <EntryEditor entryId={creatingEntry ? null : selEntry} groupId={editorGroupId}
            groups={groupOptions}
            clearSecs={clearSecs} pwgen={pwgen}
            onClose={() => { setSelEntry(null); setCreatingEntry(false); }}
            onChanged={destinationGroupId => {
              const isAlive = captureLifetime();
              if (!isAlive()) return;
              if (destinationGroupId) setSelGroup(destinationGroupId);
              refresh();
              void reload().then(latestTree => {
                if (!isAlive() || !latestTree || !selEntry) return;
                const found = findEntryGroup(latestTree, selEntry);
                if (found) setExpanded(current => new Set([...current, ...found.ancestors]));
              });
            }}
            onCreated={(id, destinationGroupId) => {
              if (!captureLifetime()()) return;
              setCreatingEntry(false); setSelEntry(id);
              if (destinationGroupId) setSelGroup(destinationGroupId);
              refresh(); void reload();
            }}
            onDeleted={() => { if (captureLifetime()()) { setSelEntry(null); void refresh(); void reload(); } }} />
        </div>)}
      </>)}
      {totpImport && TotpImportDialog && tree && (
        <TotpImportDialog result={totpImport} tree={tree} defaultGroupId={selGroup ?? tree.groupId}
          busy={savingTotpImport} error={totpImportError}
          onCancel={() => { setTotpImport(null); setTotpImportError(''); }}
          onConfirm={assignments => void saveTotpAssignments(assignments)} />
      )}
    </div>);
}
