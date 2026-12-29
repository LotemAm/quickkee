import type { EntryView, EntrySummary, TreeNode, EntryHistory, HistoryField } from './entry';
import type { PwGenOpts } from './pwgen';
import type { RemoteFile } from '../background/sources/cloudProvider';
import type { DbSource } from './dbSource';
import type { TotpConfig, TotpCode } from '../background/totp';
import type { TotpImportAssignment } from './totpImport';
import type { PasswordHealthReport } from './passwordHealth';
import type { QuickUnlockSource, QuickUnlockStatus } from './quickUnlock';
import type { GroupOption } from './groups';
import type { SyncProblem } from './syncProblem';

export interface CredentialPromptEntry {
  id: string;
  title: string;
  username: string;
}

export interface CredentialPromptMetadata {
  captureId: string;
  site: string;
  username: string;
  kind: 'login' | 'password-change';
  suggestedAction: 'save' | 'update' | 'choose';
  entries: CredentialPromptEntry[];
  rootGroupId: string;
  groups: GroupOption[];
  retry?: boolean;
}

export interface CredentialPromptCommit {
  captureId: string;
  entryId?: string;
  saveAsNew?: boolean;
  title?: string;
  groupId?: string;
}

export type StorageDestination =
  | { kind: 'local' }
  | { kind: 'cloud'; provider: 'dropbox' | 'gdrive'; fileName: string };

export type Request =
  | { type: 'unlock'; password: string | null; keyFile: number[] | null }
  | { type: 'createDatabase'; destination: StorageDestination; password: string; keyDestination?: StorageDestination }
  | { type: 'lock' }
  | { type: 'vaultActivity' }
  | { type: 'getStatus' }
  | { type: 'getEntriesForUrl'; url: string }
  | { type: 'getEntrySummariesForUrl'; url: string }
  | { type: 'getCardEntrySummariesForUrl'; url: string }
  | { type: 'getEntry'; entryId: string }
  | { type: 'getEntryNotes'; entryId: string }
  | { type: 'getEntryHistoryCount'; entryId: string }
  | { type: 'getEntryHistory'; entryId: string }
  | { type: 'getEntryHistoryVersion'; entryId: string; revision: string; index: number; compareIndex?: number }
  | { type: 'restoreEntryHistory'; entryId: string; revision: string; index: number }
  | { type: 'getTotpConfig'; entryId: string }
  | { type: 'getTotpCode'; entryId: string }
  | { type: 'previewTotp'; config: TotpConfig }
  | { type: 'importTotp'; assignments: TotpImportAssignment[] }
  | { type: 'getTree' }
  | { type: 'getPasswordHealthReport' }
  | { type: 'createEntry'; groupId: string; fields: Record<string, string>; totp?: TotpConfig; expires?: number | null }
  | { type: 'updateEntry'; entryId: string; fields: Record<string, string>; expires?: number | null; removeKeys?: string[]; totp?: TotpConfig | null; groupId?: string; editId?: string }
  | { type: 'updateGroup'; groupId: string; fields: Record<string, string> }
  | { type: 'createGroup'; parentId: string; name: string }
  | { type: 'deleteGroup'; groupId: string }
  | { type: 'deleteEntry'; entryId: string }
  | { type: 'addAttachment'; entryId: string; name: string; data: string; editId?: string }
  | { type: 'removeAttachment'; entryId: string; name: string; editId?: string }
  | { type: 'getAttachment'; entryId: string; name: string }
  | { type: 'save' }
  | { type: 'generatePassword'; opts?: PwGenOpts }
  | { type: 'fillRequest'; entryId: string; tabId: number }
  | { type: 'fillTotpRequest'; entryId: string }
  | { type: 'connectCloud'; provider: 'dropbox' | 'gdrive' }
  | { type: 'getCloudConnectionStatus' }
  | { type: 'listRemoteFiles'; provider: 'dropbox' | 'gdrive' }
  | { type: 'listRemoteKeyFiles'; provider: 'dropbox' | 'gdrive' }
  | { type: 'readRemoteFile'; provider: 'dropbox' | 'gdrive'; fileId: string }
  | { type: 'openRemote'; provider: 'dropbox' | 'gdrive'; fileId: string; fileName: string; password: string | null; keyFile: number[] | null }
  | { type: 'getSyncStatus' }
  | { type: 'disconnectCloud'; provider: 'dropbox' | 'gdrive'; removeQuickUnlock?: boolean }
  | { type: 'getQuickUnlockStatus' }
  | {
      type: 'enrollQuickUnlock';
      source: QuickUnlockSource;
      password: string | null;
      keyFile: number[] | null;
      credentialId: string;
      prfInput: string;
      prfOutput: number[];
      replaceExisting: boolean;
    }
  | { type: 'quickUnlock'; credentialId: string; prfOutput: number[] }
  | { type: 'disableQuickUnlock' }
  | { type: 'scheduleClipboardClear'; textHash: string; seconds: number }
  | { type: 'cancelClipboardClear' }
  | { type: 'stageCredentialUsername'; username: string }
  | { type: 'stageCredentialCapture'; username: string; password: string; kind: 'login' | 'password-change' }
  | { type: 'getPendingCredentialPrompt' }
  | ({ type: 'commitCredentialCapture' } & CredentialPromptCommit)
  | { type: 'dismissCredentialCapture'; captureId: string };

// Intentional: `{}` (not `Record<string, never>`) is required so bare `Ok` is excluded from
// `'prop' in r` narrowing on the `Response` union below; an index-signature type would keep
// it in the narrowed union.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type Ok<T = {}> = { ok: true } & T;
export type Err = { ok: false; error: string };

// Request-keyed response map: each Request['type'] maps to the exact success
// payload shape the router returns for it (see plans/010 for the source table).
type OkFor = {
  unlock: Ok;
  createDatabase: Ok;
  lock: Ok;
  vaultActivity: Ok;
  updateEntry: Ok;
  updateGroup: Ok;
  deleteGroup: Ok;
  deleteEntry: Ok;
  addAttachment: Ok;
  removeAttachment: Ok;
  getAttachment: Ok<{ data: string }>;
  connectCloud: Ok;
  getCloudConnectionStatus: Ok<{ connected: Record<'dropbox' | 'gdrive', boolean> }>;
  disconnectCloud: Ok;
  getQuickUnlockStatus: Ok<QuickUnlockStatus>;
  enrollQuickUnlock: Ok;
  quickUnlock: Ok<{ merged?: boolean }>;
  disableQuickUnlock: Ok;
  fillRequest: Ok;
  fillTotpRequest: Ok;
  getTotpConfig: Ok<{ config: TotpConfig | null }>;
  getTotpCode: Ok<TotpCode>;
  previewTotp: Ok<TotpCode>;
  importTotp: Ok;
  scheduleClipboardClear: Ok;
  cancelClipboardClear: Ok;
  stageCredentialUsername: Ok<{ staged: boolean }>;
  stageCredentialCapture: Ok<{ staged: boolean }>;
  getPendingCredentialPrompt: Ok<{ prompt: CredentialPromptMetadata | null }>;
  commitCredentialCapture: Ok;
  dismissCredentialCapture: Ok;
  getStatus: Ok<{ locked: boolean; dbName?: string; dirty: boolean }>;
  getEntriesForUrl: Ok<{ entries: EntryView[] }>;
  getEntrySummariesForUrl: Ok<{ summaries: EntrySummary[] }>;
  getCardEntrySummariesForUrl: Ok<{ summaries: EntrySummary[] }>;
  getEntry: Ok<{ entry: EntryView | null }>;
  getEntryNotes: Ok<{ notes: string }>;
  getEntryHistoryCount: Ok<{ count: number }>;
  getEntryHistory: Ok<{ history: EntryHistory }>;
  getEntryHistoryVersion: Ok<{ rows: HistoryField[] }>;
  restoreEntryHistory: Ok;
  getTree: Ok<{ tree: TreeNode }>;
  getPasswordHealthReport: Ok<{ report: PasswordHealthReport }>;
  createEntry: Ok<{ entryId: string }>;
  createGroup: Ok<{ groupId: string }>;
  save: Ok<{ merged?: boolean; syncProblem?: SyncProblem }>;
  openRemote: Ok<{ merged?: boolean }>;
  generatePassword: Ok<{ password: string }>;
  listRemoteFiles: Ok<{ files: RemoteFile[] }>;
  listRemoteKeyFiles: Ok<{ files: RemoteFile[] }>;
  readRemoteFile: Ok<{ bytes: number[] }>;
  getSyncStatus: Ok<{ source: DbSource['kind'] | null; provider?: 'dropbox' | 'gdrive'; pendingUpload: boolean; online: boolean; lastSyncedAt?: number;
    /** The cloud copy needs attention: `true` = sign in again; otherwise why retrying cannot upload. */
    needsReconnect?: boolean | SyncProblem }>;
};
// Compile-time exhaustiveness: every Request type must appear in OkFor.
type _AssertExhaustive = Request['type'] extends keyof OkFor ? true : never;
const _assertExhaustive: _AssertExhaustive = true;
void _assertExhaustive;

export type ResponseFor<T extends Request['type']> = OkFor[T] | Err;
export type Response = ResponseFor<Request['type']>; // keep the old name for the router

export function sendToSW<R extends Request>(req: R): Promise<ResponseFor<R['type']>> {
  return chrome.runtime.sendMessage(req) as Promise<ResponseFor<R['type']>>;
}
