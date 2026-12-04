import { tx } from './idb';

export interface CacheRecord {
  bytes: ArrayBuffer;       // KeePass ciphertext (encrypted at rest)
  basedOnRev: string;       // remote rev these bytes descend from
  lastSyncedAt: number;
  pendingUpload: boolean;   // local edits not yet pushed to remote
}

export type SyncMeta = Omit<CacheRecord, 'bytes'>;

/**
 * Two records per vault, so that reading or updating sync facts never copies the bytes:
 * `key` holds `{ v: 2, bytes }` and `META_PREFIX + key` holds the SyncMeta. A metadata record
 * is authoritative. Older installs have a whole CacheRecord under `key` until the next putCache.
 */
const META_PREFIX = 'meta\u0000'; // cannot collide with a `provider:fileId` key

type StoredBlob = { v: 2; bytes: ArrayBuffer } | (CacheRecord & { v?: undefined });

/** Picks the metadata fields; a new-shape blob has none to offer. */
function toMeta(source: SyncMeta | StoredBlob | undefined): SyncMeta | null {
  if (!source || !('basedOnRev' in source)) return null;
  const { basedOnRev, lastSyncedAt, pendingUpload } = source;
  return { basedOnRev, lastSyncedAt, pendingUpload };
}

export function cacheKey(provider: string, fileId: string): string {
  return `${provider}:${fileId}`;
}

export async function getCache(key: string): Promise<CacheRecord | null> {
  let stored: SyncMeta | undefined;
  // One transaction, so the pair is consistent.
  const blob = await tx<StoredBlob | undefined>('cache', 'readonly', s => {
    const request = s.get(META_PREFIX + key);
    request.addEventListener('success', () => { stored = request.result as SyncMeta | undefined; });
    return s.get(key);
  });
  const meta = toMeta(stored ?? blob);
  return blob && meta ? { bytes: blob.bytes, ...meta } : null;
}

export async function getCacheMeta(key: string): Promise<SyncMeta | null> {
  const meta = await tx<SyncMeta | undefined>('cache', 'readonly', s => s.get(META_PREFIX + key));
  return meta ?? migrateLegacyMeta(key);
}

/**
 * Check, read and write in ONE readwrite transaction: status reads are not queued behind saves,
 * and a save committing in between must not be overwritten by the older legacy fields.
 */
async function migrateLegacyMeta(key: string): Promise<SyncMeta | null> {
  let meta: SyncMeta | null = null;
  await tx('cache', 'readwrite', s => {
    const current = s.get(META_PREFIX + key);
    const blob = s.get(key);
    blob.addEventListener('success', () => {
      if (current.result) { meta = current.result as SyncMeta; return; }
      meta = toMeta(blob.result as StoredBlob | undefined);
      if (meta) s.put(meta, META_PREFIX + key);
    });
    return current;
  });
  return meta;
}

/** Writes bytes and metadata atomically. */
export async function putCache(key: string, rec: CacheRecord): Promise<void> {
  await tx('cache', 'readwrite', s => {
    s.put({ v: 2, bytes: rec.bytes } satisfies StoredBlob, key);
    return s.put(toMeta(rec), META_PREFIX + key);
  });
}

/** Only for bytes that are already stored. */
export async function putCacheMeta(key: string, meta: SyncMeta): Promise<void> {
  await tx('cache', 'readwrite', s => s.put(toMeta(meta), META_PREFIX + key));
}

export async function deleteCache(key: string): Promise<void> {
  await tx('cache', 'readwrite', s => {
    s.delete(key);
    return s.delete(META_PREFIX + key);
  });
}
