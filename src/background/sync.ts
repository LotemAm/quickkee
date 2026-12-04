import { isInvalidKey, type Vault } from './vault';
import { isAuthRequiredError, type CloudProvider } from './sources/cloudProvider';
import { CloudPermanentError } from './sources/cloudErrors';
import type { SyncProblem } from '../shared/syncProblem';
import type { CloudFileSource } from '../shared/dbSource';
import { cacheKey, getCache, getCacheMeta, putCache, putCacheMeta } from './cache';
import { queueCloud } from './syncQueue';

export interface SyncDeps {
  vault: Vault;
  provider: CloudProvider;
  online: () => boolean;
  /** Saves/retries require the active source; opens guard the preceding source instead. */
  isCurrent?: () => boolean;
  /** Synchronously adopt and bind caller state. Return the adopted session; no async callbacks. */
  commitOpen?: (adopt: () => number) => number;
  /** Carries this open's own lifecycle token to its caller without changing OpenOutcome. */
  onOpened?: (session: number) => void;
}

export interface OpenOutcome { basedOnRev: string; merged: boolean; offline: boolean; problem?: SyncProblem }
export interface SaveOutcome {
  basedOnRev: string;
  merged: boolean;
  pendingUpload: boolean;
  /** Set only when the provider needs the user to sign in again. */
  authRequired?: true;
  /** Set when retrying cannot upload the pending edits. */
  problem?: SyncProblem;
}

// Worker memory only: after a restart the first attempt detects the problem again.
const problems = new Map<string, SyncProblem>();
export function getSyncProblem(key: string): SyncProblem | undefined { return problems.get(key); }
function setProblem(key: string, problem: SyncProblem): void { problems.set(key, problem); }
function clearProblem(key: string): void { problems.delete(key); }

/** InvalidKey means a re-keyed remote only when it comes from remote bytes, never from a local open. */
function classify(e: unknown): SyncProblem | null {
  return e instanceof CloudPermanentError ? e.problem : isInvalidKey(e) ? 'remoteUndecryptable' : null;
}

interface Operation {
  readonly session: number;
  readonly provider: CloudProvider;
  readonly providerId: CloudFileSource['provider'];
  readonly fileId: string;
  readonly key: string;
  readonly src: CloudFileSource;
  readonly deps: SyncDeps;
}
interface Snapshot {
  readonly bytes: ArrayBuffer;
  readonly baseRev: string;
  /** Only a newly serialized live snapshot can acknowledge live mutations. */
  readonly mutationVersion?: number;
  /** These exact bytes are already cached: later writes for them only touch metadata. */
  persisted?: boolean;
}

function operation(src: CloudFileSource, deps: SyncDeps): Operation {
  return { session: deps.vault.lifecycleGeneration, provider: deps.provider, providerId: src.provider,
    fileId: src.fileId, key: cacheKey(src.provider, src.fileId), src, deps };
}

function isCurrent(op: Operation): boolean {
  // Equality also allows a cold retry to keep encrypted pending bytes while locked.
  return op.deps.vault.lifecycleGeneration === op.session
    && op.src.fileId === op.fileId && op.src.provider === op.providerId
    && (op.deps.isCurrent?.() ?? true);
}
function guard(op: Operation): void {
  if (!isCurrent(op)) throw new Error('staleSession');
}

async function writeCache(op: Operation, snapshot: Snapshot, basedOnRev: string, pendingUpload: boolean): Promise<void> {
  guard(op);
  const meta = { basedOnRev, lastSyncedAt: Date.now(), pendingUpload };
  if (snapshot.persisted) await putCacheMeta(op.key, meta);
  else {
    await putCache(op.key, { bytes: snapshot.bytes, ...meta });
    snapshot.persisted = true;
  }
  guard(op);
  if (snapshot.mutationVersion !== undefined)
    op.deps.vault.acknowledgeCached(op.session, snapshot.mutationVersion);
}

async function serialize(op: Operation, baseRev: string): Promise<Snapshot> {
  guard(op);
  const mutationVersion = op.deps.vault.mutationVersion;
  const bytes = await op.deps.vault.serialize();
  guard(op);
  return { bytes, baseRev, mutationVersion };
}

/** Prepare privately on the live Vault queue; only the final synchronous commit publishes it. */
export function openCloud(
  src: CloudFileSource, deps: SyncDeps, password: string | null, keyFile: ArrayBuffer | null,
): Promise<OpenOutcome> {
  const requested = operation(src, deps);
  const mutationVersion = deps.vault.mutationVersion;
  const guardOpen = () => {
    guard(requested);
    if (deps.vault.mutationVersion !== mutationVersion) throw new Error('staleSession');
  };
  return queueCloud(deps.vault, async () => {
    guardOpen();
    clearProblem(requested.key);
    const cache = await getCache(requested.key);
    guardOpen();
    let remoteRev: string;
    let offline = false;
    let problem: SyncProblem | null = null;
    try {
      remoteRev = await requested.provider.getRevision(requested.fileId);
    } catch (e) {
      guardOpen();
      problem = classify(e);
      // Without a cache there is nothing to open; a permanent failure says why.
      if (!cache) throw problem ? e : new Error('offlineNoCache');
      remoteRev = cache.basedOnRev;
      if (problem) setProblem(requested.key, problem);
      else offline = true;
    }
    guardOpen();
    let bytes = cache?.bytes;
    let rev = remoteRev;
    let remoteBytes: ArrayBuffer | undefined;
    if (!cache || remoteRev !== cache.basedOnRev) {
      const remote = await requested.provider.download(requested.fileId);
      guardOpen();
      rev = remote.rev;
      if (cache?.pendingUpload) remoteBytes = remote.bytes;
      else bytes = remote.bytes;
    }
    guardOpen();
    const prepared = await deps.vault.prepareOpen(bytes!, password, keyFile);
    try {
      guardOpen();
      if (remoteBytes) {
        await prepared.mergeRemote(remoteBytes, () => isCurrent(requested) && deps.vault.mutationVersion === mutationVersion);
        guardOpen();
        const merged = await prepared.serialize();
        guardOpen();
        await writeCache(requested, { bytes: merged, baseRev: rev }, rev, true);
        guardOpen();
        prepared.markCached();
      } else if (!cache || remoteRev !== cache.basedOnRev) {
        await writeCache(requested, { bytes: bytes!, baseRev: rev }, rev, false);
      }
      guardOpen();
      const adopt = () => {
        guardOpen();
        const session = deps.vault.adoptPrepared(prepared);
        src.basedOnRev = rev;
        return session;
      };
      // Non-router callers adopt directly. Router callers bind source, timer and status here.
      const session = deps.commitOpen ? deps.commitOpen(adopt) : adopt();
      deps.onOpened?.(session);
      return { basedOnRev: rev, merged: !!remoteBytes, offline, ...(problem ? { problem } : {}) };
    } finally { prepared.discard(); }
  });
}

/** Save serialization and both cache commits belong to one queued operation. */
export function saveCloud(src: CloudFileSource, deps: SyncDeps): Promise<SaveOutcome> {
  const requested = operation(src, deps);
  return queueCloud(deps.vault, async () => {
    guard(requested);
    const snapshot = await serialize(requested, src.basedOnRev);
    await writeCache(requested, snapshot, snapshot.baseRev, true);
    if (!deps.online()) return { basedOnRev: snapshot.baseRev, merged: false, pendingUpload: true };
    return pushOrMerge(requested, snapshot);
  });
}

/** Read pending bytes only after earlier operations finish, paired with their cached revision. */
export function retryPending(src: CloudFileSource, deps: SyncDeps): Promise<SaveOutcome | null> {
  const requested = operation(src, deps);
  return queueCloud(deps.vault, async () => {
    guard(requested);
    // Retrying cannot fix a known problem: stay off the network until a save or a new open.
    const problem = problems.get(requested.key);
    if (problem) return { basedOnRev: src.basedOnRev, merged: false, pendingUpload: true, problem };
    const meta = await getCacheMeta(requested.key);
    guard(requested);
    if (!meta?.pendingUpload) return null;
    if (!deps.online()) return { basedOnRev: meta.basedOnRev, merged: false, pendingUpload: true };
    // Only an upload needs the bytes.
    const cache = await getCache(requested.key);
    guard(requested);
    if (!cache) return null;
    return pushOrMerge(requested, { bytes: cache.bytes, baseRev: cache.basedOnRev, persisted: true });
  });
}

/** Internal only: never enqueue behind the operation already owning this Vault. */
async function pushOrMerge(op: Operation, snapshot: Snapshot): Promise<SaveOutcome> {
  guard(op);
  try {
    const remoteRev = await op.provider.getRevision(op.fileId);
    guard(op);
    if (remoteRev === snapshot.baseRev) {
      const res = await op.provider.upload(op.fileId, snapshot.bytes, snapshot.baseRev);
      guard(op);
      if (res.ok) {
        await writeCache(op, snapshot, res.rev, false);
        guard(op);
        op.src.basedOnRev = res.rev;
        clearProblem(op.key);
        return { basedOnRev: res.rev, merged: false, pendingUpload: false };
      }
    }
    const remote = await op.provider.download(op.fileId);
    guard(op);
    // A cold locked retry cannot merge: keep its pending ciphertext unchanged on failure.
    await op.deps.vault.mergeRemote(remote.bytes, () => isCurrent(op));
    guard(op);
    const merged = await serialize(op, remote.rev);
    guard(op);
    const res = await op.provider.upload(op.fileId, merged.bytes, merged.baseRev);
    guard(op);
    const rev = res.ok ? res.rev : merged.baseRev;
    await writeCache(op, merged, rev, !res.ok);
    guard(op);
    op.src.basedOnRev = rev;
    clearProblem(op.key);
    return { basedOnRev: rev, merged: true, pendingUpload: !res.ok };
  } catch (e) {
    // Cancellation must reject, even when the provider rejects after a lock/source change.
    guard(op);
    const problem = classify(e);
    if (problem) {
      setProblem(op.key, problem);
      return { basedOnRev: snapshot.baseRev, merged: false, pendingUpload: true, problem };
    }
    return { basedOnRev: snapshot.baseRev, merged: false, pendingUpload: true,
      ...(isAuthRequiredError(e) ? { authRequired: true as const } : {}) };
  }
}
